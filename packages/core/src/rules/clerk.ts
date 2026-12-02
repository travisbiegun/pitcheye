/**
 * Pack 1 — `clerk` (5 rules).
 *
 * Every rule here exists because Clerk's defaults are permissive in a way that
 * fails quietly: an unprotected mutation returns 200, a role gate that lives in
 * a React component is invisible to the API, a dropped `<UserProfile.Page>`
 * prop renders nothing at all, and middleware that protects everything
 * swallows every webhook the app depends on. None of these throw — they show up
 * as data corruption or "signature verification failed" weeks later.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import {
  calleeText,
  firstLineContaining,
  jsxAttributeNames,
  jsxElements,
  lineOf,
  stringLiteralText,
  walk,
} from '../ast.js';
import {
  dataWriteCalls,
  exportedMutatingHandlers,
  hasAuthCall,
  hasRoleCheck,
  isMachineEndpoint,
  isTrpcRouter,
  privilegedWriteCalls,
  lineOfNode,
  rulesUrl,
  sourceFileOf,
} from './_shared.js';

const PACK = 'clerk' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ------------------------------------------------------------------ #1 ----- */
const unprotectedMutation: Rule = {
  meta: meta({
    ruleId: 'clerk/unprotected-mutation',
    severity: 'error',
    title: 'Mutating endpoint has no authentication',
    signal: 'exported POST/PUT/PATCH/DELETE, or a publicProcedure .mutation(), with no auth() call in the module',
    whyItBreaks:
      'The handler writes to the database for any anonymous request. There is no session, so ownership checks downstream silently compare against undefined and either throw a 500 or, worse, write a row with a null owner.',
    suggestedFix:
      'Call `const { userId } = await auth()` from `@clerk/nextjs/server` as the first statement of the handler and return 401 when it is missing (or convert the tRPC entry point to `protectedProcedure`).',
    aliases: ['public-mutation'],
    exampleBad:
      `export async function POST(req: Request) {
  await db.insert(listings).values(await req.json());
}`,
    exampleGood:
      `export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return new Response('Unauthorized', { status: 401 });
  await db.insert(listings).values({ ...body, ownerId: userId });
}`,
    signals: ['post', 'put', 'patch', 'delete', 'publicprocedure', 'mutation'],
    appliesTo: [String.raw`\.(ts|tsx)$`],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    // Any exported mutating handler, whatever its directory: an `app/api`
    // route, a pages route, and a server module exporting `POST` are all
    // reachable at that path. Gating on the folder convention was a
    // false-NEGATIVE waiting to happen.
    const handlers = exportedMutatingHandlers(sf);
    // Scoped to MUTATIONS: a handler that writes no data (an unauthenticated
    // LLM proxy, say) is a cost/abuse question, not an auth-the-data question,
    // and belongs to another pack. This rule owns rows changing hands.
    const mutatesData = dataWriteCalls(sf).length > 0;
    if (
      handlers.length > 0 &&
      mutatesData &&
      !hasAuthCall(sf) &&
      !isMachineEndpoint(ctx.path, ctx.text)
    ) {
      for (const h of handlers) {
        out.push({
          line: h.line,
          message: `\`${h.method}\` handler is reachable without authentication — this route has no \`auth()\` call anywhere.`,
        });
      }
    }

    // tRPC: a `publicProcedure` chain that ends in `.mutation(`.
    if (isTrpcRouter(ctx.path, ctx.text)) {
      const mutationLine = firstUnguardedProcedureMutationLine(sf);
      if (mutationLine !== null) {
        // Anchored at the first reference to `publicProcedure` — that is the
        // identifier that admitted the unauthenticated caller into this module
        // (usually the import), and it is the one line a fix has to change.
        const anchor = firstLineContaining(ctx.lines, 'publicProcedure') ?? mutationLine;
        out.push({
          line: anchor,
          message:
            'A `publicProcedure` chain ends in `.mutation()` — this write is callable by any client with no session.',
        });
      }
    }
    return out;
  },
};

/**
 * Line of the `.mutation()` that terminates a `publicProcedure` chain, or null.
 *
 * Follows the chain rather than testing a single node: `publicProcedure` is
 * usually on its own line, with `.input(...)` and `.mutation(...)` on the next
 * ones, so a same-line check would miss every real router.
 */
function firstUnguardedProcedureMutationLine(sf: ts.SourceFile): number | null {
  let hit: number | null = null;
  walk(sf, (node) => {
    if (hit !== null || !ts.isCallExpression(node)) return;
    const callee = calleeText(node);
    if (!callee.endsWith('.mutation') && callee !== 'mutation') return;
    // Walk the receiver chain back to its root.
    let expr: ts.Expression = node.expression;
    let rootedAtPublic = false;
    for (;;) {
      if (ts.isPropertyAccessExpression(expr)) {
        expr = expr.expression;
        continue;
      }
      if (ts.isCallExpression(expr)) {
        expr = expr.expression;
        continue;
      }
      if (ts.isIdentifier(expr)) rootedAtPublic = expr.text === 'publicProcedure';
      break;
    }
    if (rootedAtPublic) hit = lineOfNode(sf, node);
  });
  return hit;
}

/* ------------------------------------------------------------------ #2 ----- */
const uiOnlyRoleGate: Rule = {
  meta: meta({
    ruleId: 'clerk/ui-only-role-gate',
    severity: 'warn',
    title: 'Role is enforced in the UI, not on the server',
    signal: 'an API route that checks a session but never a role/permission, then writes to the database',
    whyItBreaks:
      'Any signed-in user can call the endpoint directly. Hiding the button in React removes the affordance, not the capability — `curl` with the same session cookie performs the privileged write.',
    suggestedFix:
      'Read the role from the session on the server (`const { sessionClaims } = await auth()`) and return 403 unless it matches, before the write. Set the role via Clerk public metadata, never from the request body.',
    appliesTo: [String.raw`\.(ts|tsx)$`],
    exampleBad:
      `const { userId } = await auth();
if (!userId) return unauthorized();
await db.update(listings).set({ status: 'approved' });`,
    exampleGood:
      `const { userId, sessionClaims } = await auth();
if (sessionClaims?.metadata?.role !== 'admin') return forbidden();
await db.update(listings).set({ status: 'approved' });`,
    signals: ['auth(', 'update(', 'upsert('],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    // Only meaningful where the caller IS authenticated: a fully unprotected
    // route is `clerk/unprotected-mutation`, and reporting it twice makes the
    // gate look noisier than it is.
    if (!hasAuthCall(sf)) return [];
    if (hasRoleCheck(sf, ctx)) return [];
    // Only files that actually expose a handler; otherwise every server module
    // that calls auth() and writes becomes a finding.
    if (exportedMutatingHandlers(sf).length === 0) return [];

    // Only PRIVILEGED writes. `insert(listings).values({ ownerId: userId })` is
    // a caller scoping their own row — correct with a userId check alone, and
    // flagging it is how this rule loses credibility.
    const writes = privilegedWriteCalls(sf);
    return writes.map((w) => ({
      line: lineOfNode(sf, w),
      message:
        'This privileged write is gated on being signed in but never on a role or permission — any authenticated user can perform it.',
    }));
  },
};

/* ------------------------------------------------------------------ #3 ----- */
const userProfilePageMissingProps: Rule = {
  meta: meta({
    ruleId: 'clerk/userprofile-page-missing-props',
    severity: 'error',
    title: '<UserProfile.Page> is missing a required prop',
    signal: '`<UserProfile.Page>` without `label`, `url` and `labelIcon`',
    whyItBreaks:
      'Clerk drops the section entirely when any of `label`, `url` or `labelIcon` is missing. It throws nothing and renders nothing, so the page the developer just wrote simply never appears in the user menu and there is no error to search for.',
    suggestedFix:
      'Pass all three props: `<UserProfile.Page label="Billing" url="billing" labelIcon={<span>$</span>}>`.',
    appliesTo: [String.raw`\.(tsx|jsx)$`],
    exampleBad:
      `<UserProfile.Page label="Billing" url="billing">…</UserProfile.Page>`,
    exampleGood:
      `<UserProfile.Page label="Billing" url="billing" labelIcon={<span>$</span>}>…</UserProfile.Page>`,
    signals: ['userprofile.page'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    for (const el of jsxElements(sf, 'UserProfile.Page')) {
      const attrs = jsxAttributeNames(el.attributes);
      const missing = ['label', 'url', 'labelIcon'].filter((a) => !attrs.includes(a));
      if (missing.length === 0) continue;
      out.push({
        line: lineOf(sf, el),
        message: `<UserProfile.Page> is missing ${missing.map((m) => `\`${m}\``).join(', ')} — Clerk silently drops the whole section.`,
      });
    }
    return out;
  },
};

/* ------------------------------------------------------------------ #4 ----- */
const middlewareBlocksWebhooks: Rule = {
  meta: meta({
    ruleId: 'clerk/middleware-blocks-webhooks',
    severity: 'error',
    title: 'Middleware protects webhook routes',
    signal: 'clerkMiddleware with auth.protect() and a route matcher that does not carve out /api/webhooks, /api/uploadthing, /api/inngest',
    whyItBreaks:
      'Webhook senders have no session cookie. Protecting their endpoints returns a Clerk redirect, so every Stripe/UploadThing/Inngest delivery is rejected — the provider retries, then disables the endpoint, and bookings silently stop updating.',
    suggestedFix:
      'Add the machine-to-machine prefixes to the public matcher: `createRouteMatcher(["/api/webhooks(.*)", "/api/uploadthing(.*)", "/api/inngest(.*)", "/.well-known(.*)"])` and let each route verify its own signature.',
    appliesTo: [String.raw`(^|/)(?:(?:bad|good)-)?(?:middleware|proxy)[^/]*\.(ts|js)$`],
    exampleBad:
      `const isPublic = createRouteMatcher(['/sign-in(.*)']);`,
    exampleGood:
      `const isPublic = createRouteMatcher(['/sign-in(.*)', '/api/webhooks(.*)', '/api/inngest(.*)']);`,
    signals: ['protect'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const protectCalls = protectCallLines(sf);
    if (protectCalls.length === 0) return [];

    const matchers = createRouteMatcherStrings(sf);
    if (matchers.length === 0) return []; // nothing matched publicly: not this rule's shape

    const carved = ['/api/webhooks', '/api/uploadthing', '/api/inngest', '/.well-known'];
    const joined = matchers.join('\n');
    const missing = carved.filter((prefix) => !joined.includes(prefix));
    if (missing.length === 0) return [];

    return protectCalls.map((line) => ({
      line,
      message:
        '`auth.protect()` runs for webhook routes — nothing carves out the machine-to-machine endpoints, so every webhook delivery is rejected before its handler runs.',
    }));
  },
};

/** Lines of `auth.protect()` / `await auth.protect()` calls. */
function protectCallLines(sf: ts.SourceFile): number[] {
  const lines: number[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = calleeText(node);
    if (callee === 'auth.protect' || callee === '().protect') lines.push(lineOfNode(sf, node));
  });
  return lines;
}

/** String literals inside every `createRouteMatcher([...])` array. */
function createRouteMatcherStrings(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (calleeText(node) !== 'createRouteMatcher') return;
    for (const arg of node.arguments) {
      if (!ts.isArrayLiteralExpression(arg)) continue;
      for (const el of arg.elements) {
        const text = stringLiteralText(el);
        if (text !== null) out.push(text);
      }
    }
  });
  return out;
}

/* ------------------------------------------------------------------ #5 ----- */
const middlewareMissingAuthAwait: Rule = {
  meta: meta({
    ruleId: 'clerk/middleware-missing-auth-await',
    severity: 'error',
    title: '`auth()` is not awaited in middleware',
    signal: '`auth()` / `auth().protect()` called without `await` inside clerkMiddleware',
    whyItBreaks:
      'In Clerk v5+ the middleware is async and `auth()` returns a Promise. Reading `.userId` off the Promise — or calling `.protect()` on it — always yields undefined/falsy, so the guard never rejects and the route stays public.',
    suggestedFix:
      'Await the helper: `const { userId } = await auth()` and `await auth.protect()`.',
    appliesTo: [String.raw`(^|/)(?:(?:bad|good)-)?(?:middleware|proxy)[^/]*\.(ts|js)$`],
    exampleBad:
      `const { userId } = auth();
if (!userId) auth().protect();`,
    exampleGood:
      `const { userId } = await auth();
if (!userId) await auth.protect();`,
    signals: ['auth('],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const lines = new Set<number>();
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      // `auth()` used as a value: destructured, passed, or `.protect()`d.
      if (calleeText(node) === 'auth' && !isAwaited(node)) {
        lines.add(lineOfNode(sf, node));
        return;
      }
      // `auth().protect()` — the receiver itself is an unawaited call.
      if (calleeText(node) === '().protect' && ts.isCallExpression(node.expression)) {
        lines.add(lineOfNode(sf, node));
      }
    });
    // ONE finding per middleware, at the first offender: the fix is a single
    // `await`, and N findings for one missing keyword is noise.
    const first = [...lines].sort((a, b) => a - b)[0];
    if (first === undefined) return [];
    return [first]
      .map((line) => ({
        line,
        message:
          '`auth()` is called without `await` — it returns a Promise here, so this check always sees undefined and never rejects.',
      }));
  },
};

function isAwaited(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.parent;
  return cur !== undefined && ts.isAwaitExpression(cur);
}

/* ------------------------------------------------------------------------- */

export const clerkRules: Rule[] = [
  unprotectedMutation,
  uiOnlyRoleGate,
  userProfilePageMissingProps,
  middlewareBlocksWebhooks,
  middlewareMissingAuthAwait,
];


