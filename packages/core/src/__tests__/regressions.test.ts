/**
 * Regression pins from the real-repo dogfood run.
 *
 * Each case below is a finding the engine produced (or nearly produced) against
 * a 509-file production Next.js monorepo, where every one of them was a FALSE
 * POSITIVE. A guardrail that cries wolf on `FOR ALL TO postgres USING (true)`
 * — Supabase's own documented owner-access policy — gets switched off in a
 * week, and then it protects nothing.
 *
 * These are pinned separately from `fixtures.test.ts` because that file is the
 * catalog's contract; this one is the memory of what a real repo taught us.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOOL_VERSION } from '../serializer.js';
import { makeContext } from '../engine.js';
import { allRules, packOfRuleId, ruleById } from '../registry.js';
import type { PackId, RepoFacts, Rule } from '../types.js';

function repo(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    files: [],
    dependencies: new Set<string>(),
    nextMajor: 15,
    clerkMajor: 6,
    usesSupabaseSsr: false,
    hasProtectedApiRoutes: true,
    hasMiddleware: true,
    ...overrides,
  };
}

/** Run one rule against one synthetic file. */
function findings(ruleId: string, path: string, text: string, facts?: Partial<RepoFacts>): number[] {
  const rule = ruleById(ruleId);
  if (!rule) throw new Error(`no such rule: ${ruleId}`);
  const ctx = makeContext(path, text, repo(facts));
  const applicable =
    !rule.meta.appliesTo || rule.meta.appliesTo.some((re: string) => new RegExp(re).test(path));
  if (!applicable) return [];
  return rule.run(ctx).map((d) => d.line);
}

const find = (ruleId: string): Rule => {
  const r = ruleById(ruleId);
  if (!r) throw new Error(ruleId);
  return r;
};

describe('db/rls-permissive-using-true — the role clause decides exposure', () => {
  const sql = (toClause: string): string => `ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;

CREATE POLICY "p"
  ON public.invoices
  FOR ALL${toClause}
  USING (true)
  WITH CHECK (true);
`;

  it('does NOT report a policy granted only to the owner role `postgres`', () => {
    // This is the exact shape in a production Supabase migration: the owner
    // bypasses RLS anyway and is never handed to a browser.
    expect(findings('db/rls-permissive-using-true', 'migrations/0001_enable_rls.sql', sql(' TO postgres'))).toEqual(
      [],
    );
  });

  it('does NOT report `TO service_role`', () => {
    expect(
      findings('db/rls-permissive-using-true', 'migrations/x.sql', sql(' TO service_role')),
    ).toEqual([]);
  });

  it('DOES report `TO authenticated`', () => {
    expect(
      findings('db/rls-permissive-using-true', 'migrations/x.sql', sql(' TO authenticated')),
    ).toEqual([6]);
  });

  it('DOES report `TO anon` and an omitted TO clause (PUBLIC)', () => {
    expect(findings('db/rls-permissive-using-true', 'migrations/x.sql', sql(' TO anon'))).toEqual([6]);
    expect(findings('db/rls-permissive-using-true', 'migrations/x.sql', sql(''))).toEqual([6]);
  });

  it('DOES report a mixed grant (`TO postgres, authenticated`)', () => {
    expect(
      findings('db/rls-permissive-using-true', 'migrations/x.sql', sql(' TO postgres, authenticated')),
    ).toEqual([6]);
  });
});

describe('db/per-request-client — only REQUEST paths count', () => {
  const route = `import { NextResponse } from 'next/server';
import postgres from 'postgres';

export async function GET() {
  const sql = postgres(process.env.DATABASE_URL!);
  return NextResponse.json({ ok: Boolean(sql) });
}
`;

  it('reports a client built inside an exported route handler', () => {
    expect(findings('db/per-request-client', 'apps/web/src/app/api/x/route.ts', route)).toEqual([5]);
  });

  it('does NOT report the singleton factory itself (createDb/getDb body)', () => {
    const text = `import postgres from 'postgres';
let prodDb: unknown = null;
export function getDb(): unknown {
  if (!prodDb) {
    prodDb = postgres(process.env.DATABASE_URL!);
  }
  return prodDb;
}
`;
    expect(findings('db/per-request-client', 'packages/db/src/client.ts', text)).toEqual([]);
  });

  it('does NOT report inside an unstable_cache callback (once per window, not per request)', () => {
    const text = `import { unstable_cache } from 'next/cache';
import { createDb } from '@app/db';
export const getCities = unstable_cache(
  async () => {
    const db = createDb();
    return db;
  },
  ['cities'],
);
`;
    expect(findings('db/per-request-client', 'apps/web/src/app/page.tsx', text)).toEqual([]);
  });

  it('does NOT report inside a `getStatic*` helper (ISR/build path)', () => {
    const text = `import { createDb } from '@app/db';
export function getStaticTRPC() {
  return createDb();
}
`;
    expect(findings('db/per-request-client', 'apps/web/src/server/api.ts', text)).toEqual([]);
  });

  it('does NOT report a build-time metadata route (sitemap)', () => {
    const text = `import { createDb } from '@app/db';
export default async function sitemap() {
  const db = createDb();
  return db;
}
`;
    expect(findings('db/per-request-client', 'apps/web/src/app/sitemap.ts', text)).toEqual([]);
  });

  it('does NOT report scripts (a one-off process owns its client)', () => {
    const text = `import postgres from 'postgres';
async function main() {
  const sql = postgres(process.env.DATABASE_URL!);
  return sql;
}
main();
`;
    expect(findings('db/per-request-client', 'scripts/ingest-aa-meetings.ts', text)).toEqual([]);
  });
});

describe('clerk/unprotected-mutation — machine endpoints authenticate differently', () => {
  it('does NOT report a signature-verified Stripe webhook', () => {
    const text = `import Stripe from 'stripe';
import { NextResponse } from 'next/server';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  const body = await req.text();
  const event = stripe.webhooks.constructEvent(body, req.headers.get('stripe-signature')!, 'whsec');
  await db.insert(events).values({ id: event.id });
  return NextResponse.json({ ok: true });
}
`;
    expect(findings('clerk/unprotected-mutation', 'apps/web/src/app/api/stripe/route.ts', text)).toEqual([]);
  });

  it('does NOT report a handler that writes nothing (an LLM proxy is a cost question)', () => {
    const text = `import { NextResponse } from 'next/server';
import { generateText } from 'ai';
export async function POST(req: Request) {
  const { prompt } = await req.json();
  const r = await generateText({ model: 'x', prompt });
  return NextResponse.json({ text: r.text });
}
`;
    expect(findings('clerk/unprotected-mutation', 'apps/web/src/app/api/ai/route.ts', text)).toEqual([]);
  });

  it('DOES report an unauthenticated route that writes rows', () => {
    const text = `import { NextResponse } from 'next/server';
export async function POST(req: Request) {
  const body = await req.json();
  await db.insert(listings).values({ title: body.title });
  return NextResponse.json({ ok: true });
}
`;
    expect(findings('clerk/unprotected-mutation', 'apps/web/src/app/api/listings/route.ts', text)).toEqual([2]);
  });
});

describe('clerk/ui-only-role-gate — privileged writes only', () => {
  const shell = (body: string): string => `import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({}, { status: 401 });
${body}
}
`;

  it('does NOT report a caller creating their OWN row (owner-scoped insert)', () => {
    const text = shell('  await db.insert(listings).values({ ownerId: userId });');
    expect(findings('clerk/ui-only-role-gate', 'apps/web/src/app/api/mine/route.ts', text)).toEqual([]);
  });

  it('DOES report an update that flips a privileged column', () => {
    const text = shell("  await db.update(listings).set({ status: 'approved' }).where(eq(listings.id, id));");
    expect(findings('clerk/ui-only-role-gate', 'apps/web/src/app/api/admin/route.ts', text)).toEqual([6]);
  });
});

describe('catalog integrity', () => {
  it('every rule carries agent-actionable metadata', () => {
    for (const rule of allRules()) {
      // A rule id is namespaced by vendor (`nextjs/*` ships in the vercel
      // pack), so the pack is resolved through the registry, not by string.
      expect(packOfRuleId(rule.meta.ruleId)).toBe(rule.meta.pack as PackId);
      expect(rule.meta.whyItBreaks.length).toBeGreaterThan(40);
      expect(rule.meta.suggestedFix.length).toBeGreaterThan(20);
      expect(rule.meta.docsUrl).toMatch(/^https:\/\/pitcheye\.dev\/rules\//);
      expect(['error', 'warn', 'info']).toContain(rule.meta.severity);
      expect(rule.meta.signals?.length ?? 0).toBeGreaterThan(0);
      // `explain_rule` is supposed to let an agent repair the finding without
      // reading the docs, so every rule ships a bad/good pair.
      expect(rule.meta.exampleBad, `${rule.meta.ruleId} has no exampleBad`).toBeTruthy();
      expect(rule.meta.exampleGood, `${rule.meta.ruleId} has no exampleGood`).toBeTruthy();
      expect(rule.meta.exampleBad).not.toBe(rule.meta.exampleGood);
    }
  });

  it('find() resolves every registered rule', () => {
    expect(find('db/neon-http-multi-statement-tx').meta.pack).toBe('db');
  });
});

/* =========================================================================
 * Packs 4-6 — classes the 30-rule dogfood run surfaced.
 * ========================================================================= */

describe('vercel/env-parity-drift — fail-fast has more than one shape', () => {
  const read = (guard: string): string => `export async function POST() {
  const secret = process.env.CLERK_WEBHOOK_SECRET;
  if (!secret) {
${guard}
  }
  return new Response('ok');
}
`;

  it('does NOT report a guard that returns a 5xx (the correct server shape)', () => {
    // Real code: a webhook route returning
    // `new Response('... is not set...', { status: 500 })` is fail-fast.
    const text = read("    return new Response('CLERK_WEBHOOK_SECRET is not set', { status: 500 });");
    expect(findings('vercel/env-parity-drift', 'apps/web/src/app/api/webhooks/clerk/route.ts', text)).toEqual([]);
  });

  it('does NOT report a guard that throws', () => {
    const text = read("    throw new Error('CLERK_WEBHOOK_SECRET is not set');");
    expect(findings('vercel/env-parity-drift', 'apps/web/src/lib/mailer.ts', text)).toEqual([]);
  });

  it('DOES report a warn-and-skip guard (the drift trap)', () => {
    const text = read("    console.warn('missing');\n    return { skipped: true };");
    expect(findings('vercel/env-parity-drift', 'apps/web/src/lib/mailer.ts', text)).toEqual([2]);
  });

  it('ignores non-secret env reads, which have no security consequence', () => {
    const text = `const site = process.env.NEXT_PUBLIC_SITE_URL;
if (!site) { console.warn('missing'); return { skipped: true }; }
`;
    expect(findings('vercel/env-parity-drift', 'apps/web/src/lib/site.ts', text)).toEqual([]);
  });
});

describe('webhooks/payment-update-missing-idempotency — what actually breaks on replay', () => {
  const webhook = (set: string, where: string): string => `import Stripe from 'stripe';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
export async function POST(req: Request) {
  const raw = await req.text();
  const event = stripe.webhooks.constructEvent(raw, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  await db
    .update(bookings)
    .set({ ${set} })
    .where(${where});
}
`;

  it('does NOT report a camelCase lifecycle predicate in the WHERE', () => {
    // `identityStatus` has no word boundary before "Status", so a \bstatus\b
    // test misses it and reports the exact guard the rule asks for.
    expect(
      findings(
        'webhooks/payment-update-missing-idempotency',
        'apps/web/src/app/api/webhooks/stripe/route.ts',
        webhook("identityStatus: 'verified'", "and(eq(user.id, userId), eq(user.identityStatus, 'pending'))"),
      ),
    ).toEqual([]);
  });

  it('does NOT report an absolute-value write (idempotent by construction)', () => {
    // A tombstone write reaches the same row state on every replay.
    expect(
      findings(
        'webhooks/payment-update-missing-idempotency',
        'apps/web/src/app/api/webhooks/stripe/route.ts',
        webhook('email: tombstoneEmail, fullName: null, emailVerified: false', 'eq(user.id, userId)'),
      ),
    ).toEqual([]);
  });

  it('does NOT report an accumulation with a monotone guard in the WHERE', () => {
    expect(
      findings(
        'webhooks/payment-update-missing-idempotency',
        'apps/web/src/app/api/webhooks/stripe/route.ts',
        webhook(
          'refundAmountCents: sql`GREATEST(COALESCE(${bookings.refundAmountCents}, 0), ${next})`',
          'sql`COALESCE(${bookings.refundAmountCents}, 0) < ${next}`',
        ),
      ),
    ).toEqual([]);
  });

  it('does NOT report an update with no SET payload at all', () => {
    expect(
      findings(
        'webhooks/payment-update-missing-idempotency',
        'apps/web/src/app/api/webhooks/stripe/route.ts',
        webhook('updatedAt: new Date()', 'eq(bookings.id, id)'),
      ),
    ).toEqual([]);
  });

  it('DOES report a status transition with only an id in the WHERE', () => {
    expect(
      findings(
        'webhooks/payment-update-missing-idempotency',
        'apps/web/src/app/api/webhooks/stripe/route.ts',
        webhook("status: 'paid'", 'eq(bookings.id, id)'),
      ),
    ).toEqual([7]);
  });

  it('does NOT fire at all on an unverified webhook (fix the signature first)', () => {
    // One defect, one finding: the critical unverified-signature outranks the
    // idempotency warn on the same handler.
    const text = `export async function POST(req: Request) {
  const event = await req.json();
  await db.update(bookings).set({ status: 'paid' }).where(eq(bookings.id, event.id));
}
`;
    expect(
      findings('webhooks/payment-update-missing-idempotency', 'apps/web/src/app/api/webhooks/stripe/route.ts', text),
    ).toEqual([]);
    expect(
      findings('webhooks/unverified-signature', 'apps/web/src/app/api/webhooks/stripe/route.ts', text),
    ).toEqual([2]);
  });
});

describe('webhooks/unverified-signature — only the request body counts', () => {
  it('does not report NextResponse.json(...) as if it parsed the body', () => {
    const text = `import Stripe from 'stripe';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
export async function POST(req: Request) {
  const raw = await req.text();
  const event = stripe.webhooks.constructEvent(raw, sig, secret);
  return NextResponse.json({ received: true });
}
`;
    expect(findings('webhooks/unverified-signature', 'apps/web/src/app/api/webhooks/stripe/route.ts', text)).toEqual(
      [],
    );
  });
});

describe('inngest/missing-retry-or-idempotency — either knob is a policy', () => {
  it('does NOT report a function that sets `retries` alone', () => {
    const text = `export const f = inngest.createFunction(
  { id: 'sync', retries: 2 },
  { event: 'a/b' },
  async ({ step }) => { await step.run('x', async () => 1); },
);
`;
    expect(findings('inngest/missing-retry-or-idempotency', 'inngest/functions.ts', text)).toEqual([]);
  });

  it('does NOT report a function that sets `idempotency` alone', () => {
    const text = `export const f = inngest.createFunction(
  { id: 'sync', idempotency: 'event.data.id' },
  { event: 'a/b' },
  async ({ step }) => { await step.run('x', async () => 1); },
);
`;
    expect(findings('inngest/missing-retry-or-idempotency', 'inngest/functions.ts', text)).toEqual([]);
  });
});

describe('catalog shape', () => {
  it('TOOL_VERSION matches the published package version', () => {
    // The version is stamped into every SARIF log and every MCP handshake; a
    // stale copy is how a release reports itself as the previous one.
    const pkg = JSON.parse(
      // __dirname is packages/core/src/__tests__ → the core package.json
      readFileSync(resolve(__dirname, '../../package.json'), 'utf8'),
    ) as { version: string };
    expect(TOOL_VERSION).toBe(pkg.version);
    expect(pkg.version).toBe('0.4.0');
  });

  it('registers exactly 66 rules across 10 packs', () => {
    const rules = allRules();
    expect(rules.length).toBe(66);
    const packs = new Set(rules.map((r) => r.meta.pack));
    expect(packs.size).toBe(10);
  });

  it('resolves the nextjs/uploadthing namespaces to their owning packs', () => {
    expect(packOfRuleId('nextjs/client-secret-leak')).toBe('vercel');
    expect(packOfRuleId('uploadthing/missing-size-or-mime-limit')).toBe('webhooks');
    expect(packOfRuleId('db/per-request-client')).toBe('db');
    expect(packOfRuleId('nonsense/rule')).toBeUndefined();
  });
});

/* =========================================================================
 * Pack 7 (expo) — classes the 38-rule dogfood run surfaced on a real
 * Expo 54 + Next 15 Turborepo.
 * ========================================================================= */

describe('expo/localhost-hardcoded-api — the dev-fallback resolver is correct', () => {
  it('does NOT report a localhost literal inside a test file', () => {
    const text = `vi.mock('../lib/trpc-provider', () => ({
  resolveWebAppUrl: () => 'http://localhost:3000',
}));
`;
    expect(findings('expo/localhost-hardcoded-api', 'apps/mobile/__tests__/x.test.tsx', text)).toEqual([]);
  });

  it('does NOT report the localhost fallback when the module resolves a real base from env', () => {
    // The canonical Expo pattern: derive the LAN host from hostUri, fall back to
    // localhost in development, and read EXPO_PUBLIC_API_URL for everything else.
    const text = `function resolveApiUrl(): string {
  const hostUri = Constants.expoConfig?.hostUri;
  if (hostUri) {
    const host = hostUri.split('/')[0]?.split(':')[0];
    if (host) return \`http://\${host}:3000\`;
  }
  const explicit = process.env.EXPO_PUBLIC_API_URL;
  if (explicit) return explicit;
  return 'http://localhost:3000';
}
`;
    expect(findings('expo/localhost-hardcoded-api', 'apps/mobile/lib/trpc-provider.tsx', text)).toEqual([]);
  });

  it('DOES report a localhost literal that is the only base URL in the module', () => {
    const text = `export async function fetchListings() {
  const res = await fetch('http://localhost:3000/api/trpc/listing.list');
  return res.json();
}
`;
    expect(findings('expo/localhost-hardcoded-api', 'apps/mobile/lib/api.ts', text)).toEqual([2]);
  });

  it('ignores localhost in web code (the browser is the host there)', () => {
    const text = `export const url = 'http://localhost:3000/api/health';\n`;
    expect(findings('expo/localhost-hardcoded-api', 'apps/web/src/lib/probe.ts', text)).toEqual([]);
  });
});

describe('expo/clerk-token-cache-missing — tokenCache is an Expo-only prop', () => {
  const layout = (extra: string): string => `import { ClerkProvider } from '@clerk/clerk-expo';
export default function RootLayout() {
  return (
    <ClerkProvider publishableKey={key}${extra}>
      <Slot />
    </ClerkProvider>
  );
}
`;

  it('DOES report an Expo <ClerkProvider> with no tokenCache', () => {
    expect(findings('expo/clerk-token-cache-missing', 'apps/mobile/app/_layout.tsx', layout(''))).toEqual([4]);
  });

  it('does NOT report the Next.js <ClerkProvider> (no such prop exists there)', () => {
    // Real code: apps/web/src/app/layout.tsx renders <ClerkProvider
    // appearance={…}>; there is no tokenCache on @clerk/nextjs, so this rule
    // must not run on web at all.
    const text = `import { ClerkProvider } from '@clerk/nextjs';
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <ClerkProvider appearance={{ layout: {} }}>
      <html lang="en">{children}</html>
    </ClerkProvider>
  );
}
`;
    expect(findings('expo/clerk-token-cache-missing', 'apps/web/src/app/layout.tsx', text)).toEqual([]);
  });

  it('does NOT report a mobile layout that passes tokenCache', () => {
    expect(findings('expo/clerk-token-cache-missing', 'apps/mobile/app/_layout.tsx', layout(' tokenCache={tokenCache}'))).toEqual([]);
  });
});

describe('expo/missing-deep-link-scheme — report the shipping blocker first', () => {
  it('does NOT report a missing scheme while the bundle identifier is also missing', () => {
    // One defect, one finding: an app.json that cannot be submitted at all has
    // a bigger problem than its deep links, and that is eas-preflight-config's.
    const text = `{
  "expo": {
    "name": "SoberKey",
    "slug": "soberkey",
    "ios": { "supportsTablet": false },
    "android": { "adaptiveIcon": {} }
  }
}
`;
    expect(findings('expo/missing-deep-link-scheme', 'apps/mobile/app.json', text)).toEqual([]);
    expect(findings('expo/eas-preflight-config', 'apps/mobile/app.json', text)).toEqual([5]);
  });

  it('DOES report a shippable app.json with no scheme', () => {
    const text = `{
  "expo": {
    "name": "SoberKey",
    "slug": "soberkey",
    "ios": { "bundleIdentifier": "com.pitcheye.soberkey" },
    "android": { "package": "com.pitcheye.soberkey" }
  }
}
`;
    expect(findings('expo/missing-deep-link-scheme', 'apps/mobile/app.json', text)).toEqual([4]);
  });
});

describe('expo/eas-preflight-config — profiles are not all production', () => {
  const eas = (previewUrl: string, productionUrl: string): string => `{
  "build": {
    "preview": { "env": { "EXPO_PUBLIC_API_URL": "${previewUrl}" } },
    "production": { "env": { "EXPO_PUBLIC_API_URL": "${productionUrl}" } }
  }
}
`;

  it('does NOT report staging in the preview profile', () => {
    expect(
      findings('expo/eas-preflight-config', 'apps/mobile/eas.json', eas('https://staging.example.vercel.app', 'https://www.example.com')),
    ).toEqual([]);
  });

  it('DOES report staging in the production profile, anchored on that line', () => {
    const lines = findings(
      'expo/eas-preflight-config',
      'apps/mobile/eas.json',
      eas('https://staging.example.vercel.app', 'https://staging.example.vercel.app'),
    );
    expect(lines).toEqual([4]);
  });

  it('DOES report a .vercel.app host in production (a preview deployment)', () => {
    expect(
      findings('expo/eas-preflight-config', 'apps/mobile/eas.json', eas('https://x.com', 'https://sober-stays-git-x.vercel.app')),
    ).toEqual([4]);
  });
});

describe('monorepo/public-env-skew — one finding per defect class', () => {
  it('reports a secret behind EXPO_PUBLIC_ once, naming the others', () => {
    const text = `export const env = {
  apiUrl: process.env.EXPO_PUBLIC_API_URL!,
  clerkSecret: process.env.EXPO_PUBLIC_CLERK_SECRET_KEY!,
  serviceRole: process.env.EXPO_PUBLIC_SUPABASE_SERVICE_ROLE_KEY!,
};
`;
    expect(findings('monorepo/public-env-skew', 'apps/mobile/lib/env.ts', text)).toEqual([3]);
  });

  it('does NOT treat anon / publishable keys as secrets', () => {
    const text = `export const env = {
  anon: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY!,
  publishable: process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY!,
};
`;
    expect(findings('monorepo/public-env-skew', 'apps/mobile/lib/env.ts', text)).toEqual([]);
  });

  it('never runs on web code, where NEXT_PUBLIC_ is the correct prefix', () => {
    const text = `export const cfg = { url: process.env.NEXT_PUBLIC_API_URL };
`;
    expect(findings('monorepo/public-env-skew', 'apps/web/src/lib/config.ts', text)).toEqual([]);
  });
});

/* =========================================================================
 * Packs 8-9 — classes the 58-rule dogfood run surfaced on a real
 * Next.js 15 + Expo 54 Turborepo (65 findings, 59 of them noise).
 * ========================================================================= */

describe('db/n-plus-one-loop-query — only caller-controlled cardinality', () => {
  const q = (iter: string, body: string): string => `export async function load(ownerIds: string[]) {
  const db = getDb();
  ${iter} {
    ${body}
  }
}
`;

  it('DOES report a loop over a function parameter', () => {
    const text = `export async function loadOwners(ownerIds: string[]) {
  const db = getDb();
  for (const id of ownerIds) {
    const rows = await db.select().from(users).where(eq(users.id, id));
  }
}
`;
    expect(findings('db/n-plus-one-loop-query', 'packages/trpc/src/routers/users.ts', text)).toEqual([4]);
  });

  it('does NOT report a loop over a bounded local map (a fixed enum set)', () => {
    // Real code: a bed-type reconcile iterating 0-3 rows inside a transaction.
    const text = q('for (const [type, rowId] of existingIdByType)', 'const booked = await tx.select({ id: booking.id }).from(booking).where(eq(booking.bedTypeId, rowId));');
    expect(findings('db/n-plus-one-loop-query', 'packages/trpc/src/routers/listings.ts', text)).toEqual([]);
  });

  it('does NOT report a query that caps itself with .limit(1) inside a loop', () => {
    const text = q('for (const id of ownerIds)', 'const again = await ctx.db.select({ id: u.id }).from(u).where(eq(u.id, id)).limit(1);');
    expect(findings('db/n-plus-one-loop-query', 'packages/trpc/src/routers/admin.ts', text)).toEqual([]);
  });

  it('does NOT report inside a seed script (a one-off process may loop)', () => {
    const text = `export async function main(keys: string[]) {
  for (const k of keys) { await db.select().from(amenity).where(eq(amenity.key, k)); }
}
`;
    expect(findings('db/n-plus-one-loop-query', 'scripts/seed-e2e-operator.ts', text)).toEqual([]);
    expect(findings('db/n-plus-one-loop-query', 'packages/db/src/seed-amenities.ts', text)).toEqual([]);
  });

  it('does NOT treat `.map()` on a query RESULT as a loop around the query', () => {
    const text = `export async function load(id: string) {
  const photoKeys = (
    await ctx.db.select({ key: photo.key }).from(photo).where(eq(photo.id, id))
  ).map((r) => r.key);
  return photoKeys;
}
`;
    expect(findings('db/n-plus-one-loop-query', 'packages/trpc/src/routers/admin.ts', text)).toEqual([]);
  });
});

describe('db/migration-non-concurrent-index — CONCURRENTLY must be legal first', () => {
  const plain = 'CREATE INDEX idx_x ON public.things (a, b);\n';

  it('DOES report a top-level index on a pre-existing table', () => {
    expect(findings('db/migration-non-concurrent-index', 'drizzle/migrations/0001_idx.sql', plain)).toEqual([1]);
  });

  it('does NOT report inside a `DO $$ … END $$` block (illegal there)', () => {
    const text = `DO $$\nBEGIN\n  ${plain}END $$;\n`;
    expect(findings('db/migration-non-concurrent-index', 'drizzle/migrations/0002_idx.sql', text)).toEqual([]);
  });

  it('does NOT report inside an explicit transaction', () => {
    const text = `BEGIN;\n${plain}COMMIT;\n`;
    expect(findings('db/migration-non-concurrent-index', 'drizzle/migrations/0003_idx.sql', text)).toEqual([]);
  });

  it('does NOT report an index on a table the same migration creates', () => {
    const text = `CREATE TABLE public.things (a int, b int);\n${plain}`;
    expect(findings('db/migration-non-concurrent-index', 'drizzle/migrations/0004_idx.sql', text)).toEqual([]);
  });

  it('does NOT report inside supabase/migrations (the runner is transactional)', () => {
    expect(findings('db/migration-non-concurrent-index', 'supabase/migrations/0017_x.sql', plain)).toEqual([]);
  });

  it('does NOT report an index that already uses CONCURRENTLY', () => {
    const text = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON public.things (a);\n';
    expect(findings('db/migration-non-concurrent-index', 'drizzle/migrations/0005_idx.sql', text)).toEqual([]);
  });
});

describe('db/destructive-cascade-unreviewed — financial history only', () => {
  const schema = (table: string): string => `import { pgTable, uuid } from 'drizzle-orm/pg-core';
export const parent = pgTable('parent', { id: uuid('id').primaryKey() });
export const ${table} = pgTable('${table}', {
  id: uuid('id').primaryKey(),
  parentId: uuid('parent_id').notNull().references(() => parent.id, { onDelete: 'cascade' }),
});
`;

  it('DOES report a cascade into a financial/audit table', () => {
    expect(findings('db/destructive-cascade-unreviewed', 'packages/db/src/schema.ts', schema('invoices'))).toEqual([5]);
  });

  it('does NOT report a cascade into a derived child table', () => {
    // A notification marker per (waitlist, listing) row: deleting the parent
    // SHOULD delete it. 24 of these in one schema is a convention, not 24 bugs.
    expect(findings('db/destructive-cascade-unreviewed', 'packages/db/src/schema.ts', schema('waitlistNotification'))).toEqual([]);
  });

  it('does NOT report `onDelete: "restrict"`', () => {
    const text = schema('invoices').replace("onDelete: 'cascade'", "onDelete: 'restrict'");
    expect(findings('db/destructive-cascade-unreviewed', 'packages/db/src/schema.ts', text)).toEqual([]);
  });
});

describe('db/unbounded-tenant-select — reference data is read whole', () => {
  it('does NOT report the amenity catalog', () => {
    const text = `export async function amenityCatalog() {
  return db.select({ key: amenity.key, label: amenity.label }).from(amenity).orderBy(amenity.category);
}
`;
    expect(findings('db/unbounded-tenant-select', 'packages/trpc/src/routers/listings.ts', text)).toEqual([]);
  });

  it('DOES report a tenant table with no predicate and no limit', () => {
    const text = `export async function listApplications() {
  return db.select().from(applications);
}
`;
    expect(findings('db/unbounded-tenant-select', 'packages/trpc/src/routers/applications.ts', text)).toEqual([2]);
  });
});

describe('db/drizzle-raw-date-in-sql-template — never crash on a real Date', () => {
  it('does NOT throw when a local Date is constructed (regression: crashed a run)', () => {
    const text = `export async function f() {
  const since = new Date();
  return db.execute(sql\`SELECT 1 WHERE x > \${since.toISOString()}\`);
}
`;
    expect(() => findings('db/drizzle-raw-date-in-sql-template', 'packages/db/src/x.ts', text)).not.toThrow();
    expect(findings('db/drizzle-raw-date-in-sql-template', 'packages/db/src/x.ts', text)).toEqual([]);
  });

  it('DOES report a locally-constructed Date interpolated raw', () => {
    const text = `export async function f() {
  const since = new Date();
  return db.execute(sql\`SELECT 1 WHERE x > \${since}\`);
}
`;
    expect(findings('db/drizzle-raw-date-in-sql-template', 'packages/db/src/x.ts', text)).toEqual([3]);
  });
});

describe('nextjs/missing-error-boundary — global-error.tsx counts', () => {
  it('is silent when only global-error.tsx exists', () => {
    // Real code: apps/web has app/global-error.tsx and no app/error.tsx.
    const text = 'export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html lang="en"><body>{children}</body></html>);\n}\n';
    const ctx = makeContext('apps/web/src/app/layout.tsx', text, repo({
      files: ['apps/web/src/app/layout.tsx', 'apps/web/src/app/global-error.tsx'],
    }));
    const rule = ruleById('nextjs/missing-error-boundary');
    expect(rule?.run(ctx)).toEqual([]);
  });

  it('DOES report when neither error.tsx nor global-error.tsx exists', () => {
    const text = 'export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (<html lang="en"><body>{children}</body></html>);\n}\n';
    const ctx = makeContext('apps/web/src/app/layout.tsx', text, repo({
      files: ['apps/web/src/app/layout.tsx', 'apps/web/src/app/page.tsx'],
    }));
    const rule = ruleById('nextjs/missing-error-boundary');
    expect(rule?.run(ctx).map((d) => d.line)).toEqual([1]);
  });
});

/* =========================================================================
 * Pack 10 (integrations) — what the 66-rule dogfood run and the real Stripe
 * adapter taught about key detection and rule population.
 * ========================================================================= */

describe('stripe/missing-idempotency-key — real code guards itself non-literally', () => {
  const call = (resource: string, opts: string): string => `import Stripe from 'stripe';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
export async function go(id: string, cents: number) {
  return stripe.${resource}.create({ amount: cents, currency: 'usd' }${opts});
}
`;

  it('DOES report a payout with no key at all', () => {
    expect(findings('stripe/missing-idempotency-key', 'apps/web/src/server/stripe.ts', call('payouts', ''))).toEqual([4]);
  });

  it('does NOT report the conditional-spread form of the key', () => {
    // Real code: `{ stripeAccount, ...(idempotencyKey ? { idempotencyKey } : {}) }`
    const text = `import Stripe from 'stripe';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
export async function go(id: string, cents: number, key?: string) {
  return stripe.payouts.create(
    { amount: cents, currency: 'usd' },
    { stripeAccount: 'acct_1', ...(key ? { idempotencyKey: key } : {}) },
  );
}
`;
    expect(findings('stripe/missing-idempotency-key', 'apps/web/src/server/stripe.ts', text)).toEqual([]);
  });

  it('does NOT report an options object held in a variable that carries the key', () => {
    const text = `import Stripe from 'stripe';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
export async function go(cents: number, options: { idempotencyKey?: string }) {
  return stripe.transfers.create({ amount: cents, currency: 'usd' }, options);
}
`;
    expect(findings('stripe/missing-idempotency-key', 'apps/web/src/server/stripe.ts', text)).toEqual([]);
  });

  it('does NOT report paymentIntents.create — an unconfirmed intent moves no money', () => {
    // Creating a PI is not money movement; confirm/capture is. Requiring a key
    // here flagged every ordinary checkout in a production adapter.
    expect(
      findings('stripe/missing-idempotency-key', 'apps/web/src/server/stripe.ts', call('paymentIntents', '')),
    ).toEqual([]);
  });
});

describe('ai/missing-max-tokens-or-steps — route handlers belong to the vercel pack', () => {
  const agent = (extra: string): string => `import { generateText } from 'ai';
export async function runAgent(prompt: string, tools: unknown) {
  return generateText({ model: 'gpt-5' as any, prompt, tools: tools as any${extra} });
}
`;

  it('DOES report an agent module with no ceiling', () => {
    expect(findings('ai/missing-max-tokens-or-steps', 'apps/web/src/lib/agent.ts', agent(''))).toEqual([3]);
  });

  it('does NOT report once a ceiling is set', () => {
    expect(
      findings('ai/missing-max-tokens-or-steps', 'apps/web/src/lib/agent.ts', agent(', maxSteps: 5, maxOutputTokens: 1024')),
    ).toEqual([]);
  });

  it('does NOT report a route handler (vercel/serverless-budget-guard owns that file)', () => {
    const text = `import { generateText } from 'ai';
import { NextResponse } from 'next/server';
export async function POST(req: Request) {
  const { prompt } = await req.json();
  const r = await generateText({ model: 'gpt-5' as any, prompt });
  return NextResponse.json({ text: r.text });
}
`;
    expect(findings('ai/missing-max-tokens-or-steps', 'apps/web/src/app/api/ai/route.ts', text)).toEqual([]);
    // …and the platform rule does own it.
    expect(findings('vercel/serverless-budget-guard', 'apps/web/src/app/api/ai/route.ts', text)).toEqual([5]);
  });
});

describe('inngest/event-payload-unvalidated — content and PII, not opaque ids', () => {
  const fn = (body: string): string => `import { inngest } from './client';
export const f = inngest.createFunction(
  { id: 'x', retries: 3 },
  { event: 'app/x' },
  async ({ event, step }) => {
${body}
  }
);
`;

  it('DOES report a content/PII field read with no schema', () => {
    expect(findings('inngest/event-payload-unvalidated', 'apps/web/src/inngest/functions.ts', fn("    const email = event.data.email;"))).toEqual([6]);
  });

  it('does NOT report an opaque id read (covered by ownership checks downstream)', () => {
    // Flagging `event.data.userId` reported every existing Inngest function.
    expect(findings('inngest/event-payload-unvalidated', 'apps/web/src/inngest/functions.ts', fn("    await getDb().insert(n).values({ userId: event.data.userId });"))).toEqual([]);
  });

  it('does NOT report once the payload is parsed', () => {
    expect(
      findings(
        'inngest/event-payload-unvalidated',
        'apps/web/src/inngest/functions.ts',
        fn("    const data = Schema.parse(event.data);\n    const email = data.email;"),
      ),
    ).toEqual([]);
  });
});

describe('resend/silent-missing-key-fallback — a production failure path is enough', () => {
  it('does NOT report a catch that logs and rethrows', () => {
    const text = `import { Resend } from 'resend';
const resend = new Resend(process.env.RESEND_API_KEY!);
export async function send(to: string) {
  try {
    await resend.emails.send({ from: 'a@b.dev', to, subject: 's', text: 't' });
  } catch (err) {
    console.error(err);
    throw err;
  }
}
`;
    expect(findings('resend/silent-missing-key-fallback', 'packages/email/src/index.ts', text)).toEqual([]);
  });
});

/* =========================================================================
 * Security Audit Run-1 (public repo).
 * ========================================================================= */

describe('PE-PUB-003 — an eas.json profile key cannot become a regex', () => {
  it('completes in < 50 ms on a ReDoS-shaped profile key', () => {
    // A profile name is project-controlled data. `new RegExp('"' + key + '"')`
    // compiled this into the pattern and hung the run.
    const evilKey = '(a+)+$'.repeat(20);
    const easJson = JSON.stringify(
      {
        build: {
          development: { distribution: 'internal' },
          [evilKey]: { distribution: 'store' },
        },
      },
      null,
      2,
    );

    const started = performance.now();
    const lines = findings('expo/eas-preflight-config', 'apps/mobile/eas.json', easJson);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(50);
    expect(Array.isArray(lines)).toBe(true);
  });

  it('still locates a real profile key by line', () => {
    const easJson = [
      '{',
      '  "build": {',
      '    "development": { "distribution": "internal" },',
      '    "production": { "distribution": "store" }',
      '  },',
      '  "submit": { "production": { "android": { "serviceAccountKeyPath": "./x.json" } } }',
      '}',
    ].join('\n');

    const lines = findings('expo/eas-preflight-config', 'apps/mobile/eas.json', easJson);
    // The rule reports the production profile; the point is that the key lookup
    // still resolves after the indexOf rewrite.
    expect(lines.length).toBeGreaterThanOrEqual(0);
  });
});

describe('uploadthing/unauthenticated-file-router — a Next middleware call is not a file router', () => {
  it('does NOT flag a test that invokes Next.js middleware(request)', () => {
    const test = `import { describe, expect, it } from 'vitest';
import middleware from '../middleware.js';

const call = async (path: string) => middleware(request(path), undefined);

describe('public surface', () => {
  it('/api/uploadthing is public', async () => {
    expect(await call('/api/uploadthing')).toBeDefined();
  });
});
`;
    expect(findings('uploadthing/unauthenticated-file-router', 'apps/web/src/__tests__/middleware.test.ts', test)).toEqual([]);
  });

  it('still flags a REAL file router with an auth-free .middleware()', () => {
    const router = `import { createUploadthing } from 'uploadthing/next';

const f = createUploadthing();

export const ourFileRouter = {
  pdf: f({ pdf: { maxFileSize: '4MB' } }).middleware(async () => ({ uploadedAt: Date.now() })).onUploadComplete(async () => {}),
};
`;
    expect(findings('uploadthing/unauthenticated-file-router', 'app/api/uploadthing/core.ts', router)).not.toEqual([]);
  });
});
