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

describe('pack 4-6 catalog shape', () => {
  it('registers exactly 30 rules across 6 packs', () => {
    const rules = allRules();
    expect(rules.length).toBe(30);
    const packs = new Set(rules.map((r) => r.meta.pack));
    expect(packs.size).toBe(6);
  });

  it('resolves the nextjs/uploadthing namespaces to their owning packs', () => {
    expect(packOfRuleId('nextjs/client-secret-leak')).toBe('vercel');
    expect(packOfRuleId('uploadthing/missing-size-or-mime-limit')).toBe('webhooks');
    expect(packOfRuleId('db/per-request-client')).toBe('db');
    expect(packOfRuleId('nonsense/rule')).toBeUndefined();
  });
});
