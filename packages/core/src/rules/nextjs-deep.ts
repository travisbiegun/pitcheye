/**
 * Pack 9 — `nextjs-deep` (10 rules).
 *
 * The v1.0 `vercel` pack covers the platform limits (cron cadence, duration,
 * env parity). This pack covers the App Router's *semantics*, which changed in
 * Next 15 and fail quietly when you keep writing 14-era code: `params` became a
 * Promise, `revalidatePath` moved out of render, middleware now runs on every
 * static asset unless the matcher says otherwise, and a redirect that trusts a
 * query parameter is a phishing relay with your domain in it.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, stringLiteralText, walk } from '../ast.js';
import { lineOfNode, methodCallLine, rulesUrl, sourceFileOf } from './_shared.js';

const PACK = 'nextjs-deep' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ----------------------------------------------------------------- #49 ----- */
const unawaitedParams: Rule = {
  meta: meta({
    ruleId: 'nextjs/unawaited-params-or-headers',
    severity: 'error',
    title: '`params`/`searchParams` read without `await` (Next 15)',
    signal: 'property access or a cast on a `params`/`searchParams` prop typed `Promise<…>`',
    whyItBreaks:
      'In Next 15 `params` and `searchParams` are Promises. Reading `.id` off the Promise yields `undefined`, so the page renders with no id — a 404, an empty list, or worse, a query with `id = undefined` that matches the first row. The cast (`as unknown as { id: string }`) silences TypeScript and guarantees the bug ships.',
    suggestedFix:
      'Await them: `const { id } = await params;` (and `const tab = (await searchParams).tab`). If you need the old types for a library, await first and pass the resolved object.',
    appliesTo: [String.raw`\.(tsx|ts)$`],
    signals: ['params', 'searchparams'],
    exampleBad: 'const id = (params as unknown as { id: string }).id;',
    exampleGood: 'const { id } = await params;',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const promiseParams = promiseTypedProps(sf);
    if (promiseParams.size === 0) return [];

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      // `(params as unknown as X).id` — a cast wrapping the identifier.
      if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) {
        const inner = unwrapParenthesized(node);
        if (ts.isAsExpression(inner) && ts.isIdentifier(inner.expression) && promiseParams.has(inner.expression.text)) {
          out.push({
            line: lineOfNode(sf, node),
            message: `\`${inner.expression.text}\` is a Promise in Next 15 — this cast reads \`undefined\` at runtime. \`await\` it instead.`,
          });
        }
      }
    });

    // Only the FIRST offender: the fix is one `await` per prop and the message
    // already names the pattern.
    const unique = [...new Set(out.map((o) => o.message))];
    return out
      .filter((o, i) => unique.indexOf(o.message) === i)
      .slice(0, 1);
  },
};

function unwrapParenthesized(node: ts.Node): ts.Node {
  let cur: ts.Node = node;
  while (ts.isParenthesizedExpression(cur) && cur.expression) cur = cur.expression;
  return cur;
}

/** Props whose type annotation is `Promise<…>`: `{ params: Promise<{ id: string }> }`. */
function promiseTypedProps(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  walk(sf, (node) => {
    if (!ts.isPropertySignature(node) || !node.name || !ts.isIdentifier(node.name)) return;
    if (!node.type) return;
    if (!/^Promise\s*</.test(node.type.getText().replace(/\s/g, ''))) return;
    names.add(node.name.text);
  });
  return names;
}

/* ----------------------------------------------------------------- #50 ----- */
const revalidateInGetOrRender: Rule = {
  meta: meta({
    ruleId: 'nextjs/revalidate-in-get-or-render',
    severity: 'error',
    title: '`revalidatePath`/`revalidateTag` called during a read',
    signal: 'a revalidate call inside an exported GET/HEAD handler or a component render',
    whyItBreaks:
      'Invalidation belongs to a mutation. Calling it while rendering or inside a GET makes the cache depend on who happened to load a page: every visit purges the cache it is reading from, so the site re-renders from scratch forever, and on a prerendered route Next throws "static generation store missing" instead.',
    suggestedFix:
      'Move the call into the Server Action / POST handler that changed the data, immediately after the write.',
    appliesTo: [String.raw`\.(ts|tsx)$`],
    signals: ['revalidatepath', 'revalidatetag'],
    exampleBad: 'export async function GET() {\n  revalidatePath("/browse");\n}',
    exampleGood: 'export async function POST() {\n  await db.update(...);\n  revalidatePath("/browse");\n}',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = calleeText(node);
      if (!/(^|\.)(revalidatePath|revalidateTag)$/.test(callee)) return;
      const fn = enclosingFunction(node);
      if (!fn) return;
      const fnName = functionName(fn);
      // GET/HEAD handlers, and page/layout/component render functions. NOT
      // every capitalised name: `POST` is capitalised, and a POST handler is
      // exactly where this call belongs.
      const readHandler = /^(GET|HEAD)$/.test(fnName);
      const component = /^(Page|Layout|Template|Component|.*Page|.*Layout)$/.test(fnName) && returnsJsx(fn);
      if (!readHandler && !component) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'Cache invalidation runs during a READ — every visit purges the cache it is reading. Move it into the mutation that changed the data.',
      });
    });
    return out;
  },
};

function enclosingFunction(node: ts.Node): ts.Node | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

function functionName(fn: ts.Node): string {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) {
    return fn.name.text;
  }
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return '';
}

function returnsJsx(fn: ts.Node): boolean {
  return /<[A-Za-z]/.test(fn.getText());
}

/* ----------------------------------------------------------------- #51 ----- */
const middlewareMatcherStatic: Rule = {
  meta: meta({
    ruleId: 'nextjs/middleware-matcher-runs-on-static',
    severity: 'warn',
    title: 'Middleware matcher also runs on static assets',
    signal: "`config.matcher` with a catch-all that does not exclude `_next/static`, `_next/image`, favicon or file extensions",
    whyItBreaks:
      'Middleware runs on the edge for every matched request, before any cache. A matcher of `/(.*)` also matches every JS chunk, image and font — so a Clerk/Supabase lookup executes for each asset request, multiplying invocations and edge latency while the CDN cache is bypassed for them.',
    suggestedFix:
      "Exclude the static surface, e.g. matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'].",
    appliesTo: [String.raw`(^|/)(?:(?:bad|good)-)?(?:middleware|proxy)[^/]*\.(ts|js)$`],
    signals: ['matcher'],
    exampleBad: "export const config = { matcher: ['/(.*)'] };",
    exampleGood: "export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\\\.(?:svg|png|webp)$).*)'] };",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isPropertyAssignment(node)) return;
      const key = ts.isIdentifier(node.name) ? node.name.text : '';
      if (key !== 'matcher') return;
      const value = node.initializer.getText(sf);
      // A matcher that already carves out the static surface is fine.
      if (/_next\/static|_next\/image|favicon/.test(value) || /\\\./.test(value)) return;
      // Only a catch-all is a problem; an explicit list of app paths is not.
      if (!/\(\?|\.\*|\/\(\.\*\)/.test(value)) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This matcher also matches every static asset, so middleware (and its auth lookup) runs for each JS/image request and bypasses the CDN cache for them.',
      });
    });
    return out;
  },
};

/* ----------------------------------------------------------------- #52 ----- */
const vercelImageUnbounded: Rule = {
  meta: meta({
    ruleId: 'nextjs/vercel-image-opt-unbounded',
    severity: 'warn',
    title: '`remotePatterns` accepts any hostname',
    signal: "an `images.remotePatterns` entry with `hostname: '**'` (or `'*'`)",
    whyItBreaks:
      'Vercel bills image optimization per source image and caches it. A wildcard hostname lets anyone use your deployment as a free image-resizing proxy for arbitrary URLs — the bill scales with someone else\'s traffic, and the cache fills with content you did not publish.',
    suggestedFix:
      'List the exact hosts you serve images from (`utfs.io`, `*.ufs.sh`, your CDN), one entry per host.',
    appliesTo: [String.raw`(^|/)[^/]*next\.config\.(ts|js|mjs)$`],
    signals: ['remotepatterns', 'hostname'],
    exampleBad: "remotePatterns: [{ protocol: 'https', hostname: '**' }]",
    exampleGood: "remotePatterns: [{ protocol: 'https', hostname: 'utfs.io' }]",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isPropertyAssignment(node)) return;
      const key = ts.isIdentifier(node.name) ? node.name.text : '';
      if (key !== 'hostname') return;
      const value = stringLiteralText(node.initializer);
      if (value !== '**' && value !== '*' && value !== '*.') return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'A wildcard image hostname turns this deployment into an open image-optimization proxy — the bill scales with other people\'s traffic.',
      });
    });
    return out;
  },
};

/* ----------------------------------------------------------------- #53 ----- */
const fetchNoTimeout: Rule = {
  meta: meta({
    ruleId: 'nextjs/fetch-no-timeout-in-route',
    severity: 'warn',
    title: '`fetch` in a route handler with no timeout',
    signal: 'an `await fetch(url)` in an exported handler with no `signal` and no `next` cache option',
    whyItBreaks:
      'A serverless function has a hard duration limit and a slow upstream consumes all of it. Without an abort signal the request waits for the default socket timeout, the function is killed, and the caller gets a generic 504 that names nothing — while the platform still bills the wall-clock time.',
    suggestedFix:
      'Pass a signal: `fetch(url, { signal: AbortSignal.timeout(8000) })`, and return a typed 504 when it aborts.',
    appliesTo: [String.raw`\.(ts|tsx)$`],
    signals: ['fetch('],
    exampleBad: "await fetch('https://partner.example.com/api/availability')",
    exampleGood: "await fetch('https://partner.example.com/api/availability', { signal: AbortSignal.timeout(8000) })",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (!hasExportedHandler(sf)) return [];
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (calleeText(node) !== 'fetch') return;
      const opts = node.arguments[1];
      if (opts && ts.isObjectLiteralExpression(opts)) {
        const keys = opts.properties
          .map((p) => (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) ? p.name.text : ''))
          .filter((k) => k.length > 0);
        if (keys.includes('signal') || keys.includes('next')) return;
      }
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This `fetch` has no `signal`, so a slow upstream runs until the function is killed and the caller sees a bare 504.',
      });
    });
    return out;
  },
};

function hasExportedHandler(sf: ts.SourceFile): boolean {
  const verbs = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
  return sf.statements.some((stmt) => {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    if (!(mods ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
    if (ts.isFunctionDeclaration(stmt) && stmt.name) return verbs.includes(stmt.name.text);
    if (ts.isVariableStatement(stmt)) {
      return stmt.declarationList.declarations.some(
        (d) => ts.isIdentifier(d.name) && verbs.includes(d.name.text),
      );
    }
    return false;
  });
}

/* ----------------------------------------------------------------- #54 ----- */
const REDIRECT_PARAMS = ['next', 'redirect', 'returnTo', 'return_to', 'continue', 'callbackUrl', 'redirect_uri'];

const openRedirectCallback: Rule = {
  meta: meta({
    ruleId: 'nextjs/open-redirect-callback',
    severity: 'error',
    title: 'Redirect target taken from a query parameter',
    signal: '`NextResponse.redirect(<param>)` where the target came from `searchParams.get(...)` with no path guard',
    whyItBreaks:
      'An attacker sends `https://your-app.com/api/auth/callback?next=https://evil.example/login` — the victim sees YOUR domain, the redirect hands them to a pixel-perfect clone, and the login they type goes to the attacker. Every auth callback that trusts `next` without validating it is a phishing relay wearing your TLS certificate.',
    suggestedFix:
      'Only accept a same-origin path: `if (!/^\\/(?!\\/)/.test(next)) next = "/dashboard"`, then `NextResponse.redirect(new URL(next, req.url))`.',
    appliesTo: [String.raw`\.(ts|tsx)$`],
    signals: ['nextresponse.redirect', 'searchparams.get'],
    exampleBad: "const next = req.nextUrl.searchParams.get('next') ?? '/dashboard';\nreturn NextResponse.redirect(next);",
    exampleGood: "const next = req.nextUrl.searchParams.get('next') ?? '/dashboard';\nconst safe = next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';\nreturn NextResponse.redirect(new URL(safe, req.url));",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    // Which identifiers came out of a redirect-ish query parameter?
    const tainted = new Set<string>();
    walk(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
      const text = node.initializer?.getText(sf) ?? '';
      if (!/searchParams\.get\(|nextUrl\.searchParams\.get\(|\.get\(/.test(text)) return;
      if (REDIRECT_PARAMS.some((p) => text.includes(`'${p}'`) || text.includes(`"${p}"`))) {
        tainted.add(node.name.text);
      }
    });
    if (tainted.size === 0) return [];

    const guardsTaint = [...tainted].some((name) =>
      new RegExp(`startsWith\\(|new URL\\([^)]*\\b${name}\\b|safe${name}|sanitiz`, 'i').test(sf.getText()),
    );

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!/(^|\.)redirect$/.test(calleeText(node))) return;
      const target = node.arguments[0];
      if (!target || !ts.isIdentifier(target) || !tainted.has(target.text)) return;
      if (guardsTaint) return;
      out.push({
        line: methodCallLine(sf, node),
        message: `\`${target.text}\` comes straight from the query string — this redirect is an open-redirect phishing relay.`,
      });
    });
    return out;
  },
};

/* ----------------------------------------------------------------- #55 ----- */
const corsWildcardCredentials: Rule = {
  meta: meta({
    ruleId: 'nextjs/cors-wildcard-with-credentials',
    severity: 'error',
    title: 'Wildcard CORS origin combined with credentials',
    signal: "`Access-Control-Allow-Origin: '*'` together with `Access-Control-Allow-Credentials: 'true'`",
    whyItBreaks:
      'Browsers refuse this combination outright, so the credentialed request fails — but the usual "fix" is to echo the caller\'s Origin instead, which turns the endpoint into one that lets ANY site read authenticated responses. Either way the endpoint is broken or unsafe, and it fails only in the browser, never in a test.',
    suggestedFix:
      'Allow-list origins: read the request Origin, compare it against your own list, and echo it back with `Vary: Origin`. Never pair `*` with credentials.',
    appliesTo: [String.raw`\.(ts|tsx)$`],
    signals: ['access-control-allow-origin'],
    exampleBad: "'Access-Control-Allow-Origin': '*',\n'Access-Control-Allow-Credentials': 'true'",
    exampleGood: "'Access-Control-Allow-Origin': 'https://www.example.com',\n'Access-Control-Allow-Credentials': 'true'",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const wildcardLines: number[] = [];
    let hasCredentials = false;

    walk(sf, (node) => {
      if (!ts.isPropertyAssignment(node)) return;
      const key = stringLiteralText(node.name) ?? (ts.isIdentifier(node.name) ? node.name.text : '');
      const lower = key.toLowerCase();
      if (lower === 'access-control-allow-origin') {
        if (stringLiteralText(node.initializer) === '*') wildcardLines.push(lineOfNode(sf, node));
      }
      if (lower === 'access-control-allow-credentials') {
        if (stringLiteralText(node.initializer) === 'true') hasCredentials = true;
      }
    });

    if (!hasCredentials) return [];
    return wildcardLines.map((line) => ({
      line,
      message:
        'Wildcard origin with credentials: browsers reject it, and the usual workaround (echoing Origin) lets any site read authenticated responses.',
    }));
  },
};

/* ----------------------------------------------------------------- #56 ----- */
const clerkInfiniteRedirect: Rule = {
  meta: meta({
    ruleId: 'nextjs/clerk-infinite-redirect-sign-in',
    severity: 'error',
    title: 'Clerk middleware protects the sign-in page itself',
    signal: "clerkMiddleware with `auth.protect()` and a public matcher with no `/sign-in` or `/sign-up`",
    whyItBreaks:
      'A signed-out user hitting `/dashboard` is redirected to `/sign-in`; if `/sign-in` is also protected they are redirected to `/sign-in` again, forever. The browser gives up with ERR_TOO_MANY_REDIRECTS and the app is completely unusable — and it only happens when signed out, which is why it reaches production.',
    suggestedFix:
      "Add the auth pages to the public matcher: createRouteMatcher(['/sign-in(.*)', '/sign-up(.*)', ...]) before anything else.",
    appliesTo: [String.raw`(^|/)(?:(?:bad|good)-)?(?:middleware|proxy)[^/]*\.(ts|js)$`],
    signals: ['clerkmiddleware', 'auth.protect'],
    exampleBad: "createRouteMatcher(['/api/webhooks(.*)']);",
    exampleGood: "createRouteMatcher(['/sign-in(.*)', '/sign-up(.*)', '/api/webhooks(.*)']);",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (!/clerkMiddleware/.test(ctx.text)) return [];

    // Every string literal inside createRouteMatcher([...]).
    const matchers: string[] = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (calleeText(node) !== 'createRouteMatcher') return;
      for (const arg of node.arguments) {
        if (!ts.isArrayLiteralExpression(arg)) continue;
        for (const el of arg.elements) {
          const text = stringLiteralText(el);
          if (text !== null) matchers.push(text);
        }
      }
    });
    if (matchers.length === 0) return [];
    if (matchers.some((m) => /\/sign-in|\/sign-up/.test(m))) return [];

    const protect: number[] = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (calleeText(node) === 'auth.protect' || calleeText(node) === '().protect') {
        protect.push(lineOfNode(sf, node));
      }
    });
    if (protect.length === 0) return [];
    const first = protect[0] as number;

    return [
      {
        line: first,
        message:
          '`auth.protect()` covers the sign-in page too — a signed-out visitor loops between `/sign-in` and `/sign-in` until the browser gives up.',
      },
    ];
  },
};

/* ----------------------------------------------------------------- #57 ----- */
const stagingLeak: Rule = {
  meta: meta({
    ruleId: 'nextjs/robots-or-sitemap-staging-leak',
    severity: 'warn',
    title: 'robots/sitemap advertises a staging host',
    signal: 'a staging/preview/.vercel.app base URL inside robots.ts or sitemap.ts',
    whyItBreaks:
      'Search engines read robots.txt and sitemap.xml from the deployed host. A staging URL there tells Google to index the preview deployment — the staging site gets crawled, the canonical production pages lose their ranking to a duplicate, and any staging-only content becomes public payload.',
    suggestedFix:
      'Build the base URL from one canonical helper (env-driven, production default) and never hardcode a preview host.',
    appliesTo: [String.raw`(^|/)[^/]*(robots|sitemap)\.(ts|js|tsx)$`],
    signals: ['vercel.app', 'staging', 'http'],
    exampleBad: "sitemap: 'https://my-app-staging.vercel.app/sitemap.xml'",
    exampleGood: "sitemap: `${SITE_URL}/sitemap.xml`",
  }),
  run(ctx) {
    const out: Array<{ line: number; message: string }> = [];
    for (let i = 0; i < ctx.lines.length; i++) {
      const line = ctx.lines[i] ?? '';
      if (!/https?:\/\/[^\s'"`]*?(staging|preview|-git-[\w-]+|\.vercel\.app|localhost)/i.test(line)) continue;
      out.push({
        line: i + 1,
        message:
          'This base URL is a staging/preview host — crawlers will index the preview deployment instead of production.',
      });
    }
    return out;
  },
};

/* ----------------------------------------------------------------- #58 ----- */
const missingErrorBoundary: Rule = {
  meta: meta({
    ruleId: 'nextjs/missing-error-boundary',
    severity: 'warn',
    title: 'Root layout with no error boundary',
    signal: 'a root `layout.tsx` whose directory has no `error.tsx` / `global-error.tsx`',
    whyItBreaks:
      'Without an error boundary, one thrown error anywhere below the layout unmounts the whole tree and shows Next\'s default error page — blank in production, unstyled, and with no way back. Users see a white screen instead of a retry, and the error is only visible in server logs.',
    suggestedFix:
      'Add `app/global-error.tsx` for the root (and `error.tsx` per segment) with a `reset()` button so a transient failure is recoverable.',
    appliesTo: [String.raw`(^|/)layout\.tsx$`],
    signals: ['export default'],
    exampleBad: 'app/layout.tsx with no app/error.tsx or app/global-error.tsx',
    exampleGood: 'app/layout.tsx + app/global-error.tsx (and error.tsx per segment)',
  }),
  run(ctx) {
    // A nested layout is covered by its parent's boundary; only the root matters.
    if (!/<html[\s>]/.test(ctx.text)) return [];

    const dir = ctx.path.replace(/[^/]*$/, '');
    const siblings = ctx.repo.files.filter((f) => f.startsWith(dir) && !f.slice(dir.length).includes('/'));
    const hasBoundary = siblings.some((f) => /\/(?:global-)?error\.(?:tsx|jsx|ts|js)$/.test(f));
    if (hasBoundary) return [];

    const line = firstLineOfDefaultExport(ctx.lines);
    return [
      {
        line,
        message:
          'The root layout has no `error.tsx`/`global-error.tsx` sibling — one thrown error blanks the whole app with no retry.',
      },
    ];
  },
};

function firstLineOfDefaultExport(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (/export\s+default/.test(lines[i] ?? '')) return i + 1;
  }
  return 1;
}

export const nextjsDeepRules: Rule[] = [
  unawaitedParams,
  revalidateInGetOrRender,
  middlewareMatcherStatic,
  vercelImageUnbounded,
  fetchNoTimeout,
  openRedirectCallback,
  corsWildcardCredentials,
  clerkInfiniteRedirect,
  stagingLeak,
  missingErrorBoundary,
];
