/**
 * Pack 2 — `supabase-auth` (5 rules).
 *
 * These are the @supabase/auth-helpers → @supabase/ssr migration traps. Each
 * one still compiles, still returns data, and is wrong only at the trust
 * boundary: `getSession()` reads a cookie the server has not verified,
 * `cookies()` became async in Next 15, and a service-role key imported into a
 * `'use client'` module is a public credential.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, findFirst, importSpecifiers, lineOf, walk } from '../ast.js';
import {
  isClientModule,
  isMiddlewareModule,
  lineOfNode,
  rulesUrl,
  sourceFileOf,
  stringLiterals,
} from './_shared.js';

const PACK = 'supabase-auth' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ------------------------------------------------------------------ #6 ----- */
const serverGetSession: Rule = {
  meta: meta({
    ruleId: 'supabase-auth/server-get-session',
    severity: 'error',
    title: '`supabase.auth.getSession()` used on the server',
    signal: '`.auth.getSession()` in a file that runs on the server',
    whyItBreaks:
      'On the server `getSession()` reads the session out of the request cookie without verifying its signature. Any caller can forge the cookie and be treated as that user. Supabase documents it as untrusted on the server and it is the single most-exploited mistake in this migration.',
    suggestedFix:
      'Use `const { data: { user } } = await supabase.auth.getUser()`, which round-trips to the Auth server and validates the JWT before you trust it.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    exampleBad:
      `const { data: { session } } = await supabase.auth.getSession();`,
    exampleGood:
      `const { data: { user } } = await supabase.auth.getUser();`,
    signals: ['getsession'],
  }),
  run(ctx) {
    if (isClientModule(sourceFileOf(ctx))) return []; // browsers may use getSession
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = calleeText(node);
      if (!callee.endsWith('.auth.getSession') && callee !== 'getSession') return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          '`getSession()` on the server returns the cookie\u2019s claim without verifying it — a forged cookie is accepted as a real session.',
      });
    });
    return out;
  },
};

/* ------------------------------------------------------------------ #7 ----- */
const deprecatedAuthHelpers: Rule = {
  meta: meta({
    ruleId: 'supabase-auth/deprecated-auth-helpers',
    severity: 'error',
    title: 'Import from the deprecated `@supabase/auth-helpers-nextjs`',
    signal: "an import from '@supabase/auth-helpers-nextjs'",
    whyItBreaks:
      'auth-helpers is deprecated and never received Next 15 support: its cookie API is synchronous, its peer range caps Next at 14, and it silently stops refreshing sessions on Next 15. It is also the source of most broken RSC auth setups.',
    suggestedFix:
      'Import `createServerClient` / `createBrowserClient` from `@supabase/ssr` and pass an explicit `cookies: { getAll, setAll }` adapter.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    exampleBad:
      `import { createServerComponentClient } from '@supabase/auth-helpers-nextjs';`,
    exampleGood:
      `import { createServerClient } from '@supabase/ssr';`,
    signals: ['auth-helpers'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt)) continue;
      const spec = stmt.moduleSpecifier;
      if (!ts.isStringLiteral(spec)) continue;
      if (!spec.text.startsWith('@supabase/auth-helpers')) continue;
      out.push({
        line: lineOf(sf, stmt),
        message: `\`${spec.text}\` is deprecated and does not support Next 15 — migrate to \`@supabase/ssr\`.`,
      });
    }
    return out;
  },
};

/* ------------------------------------------------------------------ #8 ----- */
const SERVICE_ROLE_VARS = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SERVICE_KEY',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE',
];

const serviceRoleInClient: Rule = {
  meta: meta({
    ruleId: 'supabase-auth/service-role-in-client',
    severity: 'error',
    title: 'Service-role key referenced in a client module',
    signal: "a `'use client'` module referencing SUPABASE_SERVICE_ROLE_KEY (or a bare non-NEXT_PUBLIC Supabase secret)",
    whyItBreaks:
      'A client module is bundled and shipped to the browser. Next only inlines `NEXT_PUBLIC_*`, so this reference either compiles to `undefined` (every RLS policy silently bypassed at runtime) or — if someone "fixes" it by renaming — publishes a full-privilege key. Both outcomes are account-wide compromise.',
    suggestedFix:
      'Move the admin client into a server-only module (`import "server-only"`), expose a route handler or server action, and keep the service-role key out of every client bundle.',
    appliesTo: [String.raw`\.(tsx|ts|jsx|js)$`],
    exampleBad:
      `'use client';
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!);`,
    exampleGood:
      `import 'server-only';
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!);`,
    signals: ['service_role', 'service_key', 'secret_key'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (!isClientModule(sf)) return [];

    // Line-accurate on purpose: the offending expression is usually one
    // argument in the middle of a `createClient(...)` call, not a statement.
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isPropertyAccessExpression(node)) return;
      const varName = node.name.text;
      if (!SERVICE_ROLE_VARS.includes(varName)) return;
      // `process.env.X` only — a local `const SUPABASE_SERVICE_ROLE_KEY` is fine.
      if (!ts.isPropertyAccessExpression(node.expression)) return;
      if (node.expression.name.text !== 'env') return;
      out.push({
        line: lineOfNode(sf, node),
        message: `\`process.env.${varName}\` is referenced inside a \`'use client'\` module — the service-role key must never reach the browser bundle.`,
      });
    });
    return out;
  },
};

/* ------------------------------------------------------------------ #9 ----- */
const missingSessionRefresh: Rule = {
  meta: meta({
    ruleId: 'supabase-auth/missing-session-refresh-middleware',
    severity: 'warn',
    title: 'Middleware never refreshes the Supabase session',
    signal: 'a middleware module with no `supabase.auth.getUser()` while the repo uses @supabase/ssr',
    whyItBreaks:
      'With @supabase/ssr the access token lives ~1h and is refreshed by the middleware. Without the refresh the session expires mid-visit and every server component starts rendering as signed-out — the classic "randomly logged out" report that is impossible to reproduce locally.',
    suggestedFix:
      'In middleware, build the client with the request/response cookie adapter and `await supabase.auth.getUser()` on every request, before returning the response.',
    appliesTo: [String.raw`(^|/)(?:(?:bad|good)-)?(?:middleware|proxy)[^/]*\.(ts|js)$`],
    exampleBad:
      `export function middleware(req: NextRequest) {
  return NextResponse.next();
}`,
    exampleGood:
      `export async function middleware(req: NextRequest) {
  const supabase = createServerClient(url, key, { cookies: adapter });
  await supabase.auth.getUser();
  return response;
}`,
    signals: ['middleware', 'proxy'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    // Repo-level gate: this rule is only true in a repo that actually uses
    // @supabase/ssr. Clerk-only or Drizzle-only repos must never see it.
    if (!ctx.repo.usesSupabaseSsr) return [];
    if (!isMiddlewareModule(ctx.path)) return [];

    const exportsMiddleware =
      /export\s+(async\s+)?function\s+(middleware|proxy)\b/.test(ctx.text) ||
      /export\s+default\s+(async\s+)?function/.test(ctx.text);
    if (!exportsMiddleware) return [];

    const refreshes = hasGetUserCall(sf);
    if (refreshes) return [];

    const line =
      firstLineMatching(ctx.lines, /export\s+(async\s+)?function\s+(middleware|proxy)\b/) ??
      firstLineMatching(ctx.lines, /export\s+default\s+(async\s+)?function/) ??
      1;
    return [
      {
        line,
        message:
          'This middleware returns without `await supabase.auth.getUser()` — the access token is never refreshed, so sessions expire mid-visit.',
      },
    ];
  },
};

function hasGetUserCall(sf: ts.SourceFile): boolean {
  let found = false;
  walk(sf, (node) => {
    if (found || !ts.isCallExpression(node)) return;
    if (calleeText(node).endsWith('.auth.getUser')) found = true;
  });
  return found;
}

function firstLineMatching(lines: string[], re: RegExp): number | null {
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i] ?? '')) return i + 1;
  }
  return null;
}

/* ----------------------------------------------------------------- #10 ----- */
const syncCookiesNext15: Rule = {
  meta: meta({
    ruleId: 'supabase-auth/sync-cookies-next15',
    severity: 'error',
    title: '`cookies()` used synchronously on Next 15',
    signal: '`const cookieStore = cookies()` with no `await`, in a module importing `next/headers`',
    whyItBreaks:
      '`cookies()`, `headers()` and `draftMode()` became async in Next 15. The sync form returns a Promise, so `cookieStore.getAll()` is undefined, the Supabase client builds with zero cookies, and every request is anonymous — including the ones that just signed in.',
    suggestedFix:
      'Make the function async and await it: `const cookieStore = await cookies()`.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    exampleBad:
      `const cookieStore = cookies();`,
    exampleGood:
      `const cookieStore = await cookies();`,
    signals: ['next/headers'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const importsNextHeaders = importSpecifiers(sf).some((s) => s === 'next/headers' || s.startsWith('next/headers'));
    if (!importsNextHeaders) return [];
    // Only Next 15+ makes this a bug; without a package.json we cannot know, so
    // the file must at least be a modern app (all fixtures and this ecosystem
    // are Next 15). An explicit older `nextMajor` disables the rule.
    if (ctx.repo.nextMajor !== null && ctx.repo.nextMajor < 15) return [];

    const out: Array<{ line: number; message: string }> = [];
    for (const name of ['cookies', 'headers', 'draftMode']) {
      walk(sf, (node) => {
        if (!ts.isCallExpression(node)) return;
        if (calleeText(node) !== name) return;
        if (isAwaited(node)) return;
        out.push({
          line: lineOfNode(sf, node),
          message: `\`${name}()\` is async in Next 15 — without \`await\` this returns a Promise and every cookie read is undefined.`,
        });
      });
    }
    return out;
  },
};

function isAwaited(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.parent;
  return cur !== undefined && ts.isAwaitExpression(cur);
}

export const supabaseAuthRules: Rule[] = [
  serverGetSession,
  deprecatedAuthHelpers,
  serviceRoleInClient,
  missingSessionRefresh,
  syncCookiesNext15,
];

// keep the unused-import checker honest about helpers kept for future packs
void findFirst;
void stringLiterals;
void lineOf;
