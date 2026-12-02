/**
 * Pack 4 — `vercel` (5 rules).
 *
 * Two naming namespaces ship in this pack: `vercel/*` for the platform limits
 * and `nextjs/*` for the framework-level trust boundaries. They are one pack
 * because they share a failure shape: the code is correct in `next dev` and
 * wrong the moment it is deployed to a serverless function with a plan, a
 * timeout and a public bundle.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, lineOf, walk } from '../ast.js';
import { exportedMutatingHandlers, importsPackage, lineOfNode, rulesUrl, sourceFileOf } from './_shared.js';

const PACK = 'vercel' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ----------------------------------------------------------------- #18 ----- */
const hobbyCronViolation: Rule = {
  meta: meta({
    ruleId: 'vercel/hobby-cron-violation',
    severity: 'error',
    title: 'Cron schedule is not allowed on the Hobby plan',
    signal: 'a `crons[].schedule` in vercel.json that runs more than once per day',
    whyItBreaks:
      'Vercel Hobby allows one cron execution per day and validates the schedule at BUILD time. A sub-daily cadence does not degrade — it fails the deployment, so the fix ships as a failed preview with no runtime signal to debug.',
    suggestedFix:
      'Either move the job to a daily schedule (`0 6 * * *`) or upgrade to Pro. For sub-daily work, drive it from an Inngest job or an external scheduler hitting a route with its own auth.',
    appliesTo: [String.raw`(^|/)[^/]*vercel\.json$`],
    signals: ['crons'],
    exampleBad: '{ "crons": [{ "path": "/api/sync", "schedule": "*/15 * * * *" }] }',
    exampleGood: '{ "crons": [{ "path": "/api/sync", "schedule": "0 6 * * *" }] }',
  }),
  run(ctx) {
    const raw = parseJsonLoose(ctx.text);
    if (!raw || typeof raw !== 'object') return [];
    const crons = (raw as { crons?: unknown }).crons;
    if (!Array.isArray(crons)) return [];

    const out: Array<{ line: number; message: string }> = [];
    for (const entry of crons) {
      if (!entry || typeof entry !== 'object') continue;
      const schedule = (entry as { schedule?: unknown }).schedule;
      if (typeof schedule !== 'string') continue;
      if (runsOnceADayOrLess(schedule)) continue;
      const line = lineContaining(ctx.lines, schedule) ?? 1;
      out.push({
        line,
        message: `Cron \`${schedule}\` runs more often than once a day — Hobby rejects this at build time and the deploy fails.`,
      });
    }
    return out;
  },
};

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * True when the cadence is at most once per day.
 *
 * Minute-as-`*` or `*&#47;N`, or an hour-`&#47;N` step, is sub-daily. `0 6 * * *`
 * and `0 6 * * 1` are fine. A malformed cron is left alone — the platform will
 * reject it with a far better message than this rule could write.
 */
function runsOnceADayOrLess(schedule: string): boolean {
  const fields = schedule.trim().split(/\s+/);
  if (fields.length < 5) return true; // malformed: not this rule's business
  const [minute, hour] = fields;
  if (minute === undefined || hour === undefined) return true;
  const subDaily = (field: string): boolean => field === '*' || /^\*\/\d+$/.test(field);
  return !subDaily(minute) && !subDaily(hour);
}

function lineContaining(lines: string[], needle: string): number | null {
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').includes(needle)) return i + 1;
  }
  return null;
}

/* ----------------------------------------------------------------- #19 ----- */
const SECRET_NAME_RE = /(KEY|SECRET|TOKEN|PASSWORD|DSN|CREDENTIAL)/i;

const envParityDrift: Rule = {
  meta: meta({
    ruleId: 'vercel/env-parity-drift',
    severity: 'warn',
    title: 'Missing secret env var is swallowed instead of failing fast',
    signal: 'a `process.env.<SECRET>` read whose absent branch only `console.warn`s and skips work',
    whyItBreaks:
      'Environment variables are per-scope on Vercel: a key set in Production is absent in Preview unless someone added it. Code that warns-and-skips turns that drift into a silent behaviour difference — receipts "sent" in production, silently dropped in preview — and nobody sees it until a customer does.',
    suggestedFix:
      'Fail loudly at the boundary: `if (!key) throw new Error("RESEND_API_KEY is not set in this environment")`. Validate required env in one module loaded at boot so a missing key breaks the deploy, not one feature.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    signals: ['process.env.'],
    exampleBad: 'const key = process.env.RESEND_API_KEY;\nif (!key) { console.warn("missing"); return { skipped: true }; }',
    exampleGood: 'const key = process.env.RESEND_API_KEY;\nif (!key) throw new Error("RESEND_API_KEY is not set in this environment");',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
      const envName = envVarOf(node.initializer);
      if (!envName || !SECRET_NAME_RE.test(envName)) return;

      const guard = findAbsentGuard(sf, node.name.text);
      if (!guard) return; // no guard at all: the crash happens where it is used
      if (guard.throws) return; // fail-fast: the correct shape

      out.push({
        line: lineOfNode(sf, node),
        message: `\`${envName}\` is read, then a missing value is only warned about and skipped — Preview/Production drift becomes a silent behaviour change.`,
      });
    });
    return out;
  },
};

/** `process.env.FOO` (optionally `!`-asserted) → 'FOO'. */
function envVarOf(init: ts.Expression | undefined): string | null {
  if (!init) return null;
  let expr: ts.Expression = init;
  while (ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!ts.isPropertyAccessExpression(expr)) return null;
  if (expr.expression.getText().replace(/\s/g, '') !== 'process.env') return null;
  return expr.name.text;
}

/**
 * The `if (!x) { ... }` branch guarding an env read, and whether it throws.
 *
 * A guard that throws is fail-fast — correct. A guard that logs and continues is
 * the drift trap.
 */
function findAbsentGuard(sf: ts.SourceFile, name: string): { throws: boolean } | null {
  let hit: { throws: boolean } | null = null;
  walk(sf, (node) => {
    if (hit || !ts.isIfStatement(node)) return;
    const cond = node.expression.getText().replace(/\s/g, '');
    if (cond !== `!${name}` && cond !== `${name}===undefined` && cond !== `${name}==null`) return;
    const bodyText = `${node.thenStatement.getText()}`;
    // Fail-fast is not only `throw`: a route handler that returns a 5xx (or
    // `process.exit`) also breaks loudly, and that is the correct server shape.
    hit = { throws: /\bthrow\b|status:\s*[45]\d\d|process\.exit/.test(bodyText) };
  });
  return hit;
}

/* ----------------------------------------------------------------- #20 ----- */
const EXPENSIVE_CALLS = [
  'generateText',
  'generateObject',
  'streamText',
  'streamObject',
  'embed',
  'embedMany',
  'generateImage',
];

const serverlessBudgetGuard: Rule = {
  meta: meta({
    ruleId: 'vercel/serverless-budget-guard',
    severity: 'warn',
    title: 'Long-running AI call with no `maxDuration`',
    signal: 'a route handler calling an LLM SDK with no `export const maxDuration`',
    whyItBreaks:
      'Serverless functions get the plan default duration (10s on Hobby). An LLM completion routinely exceeds it, so the request is killed mid-flight: the user sees a 504, the provider still bills the tokens, and the retry bills them again.',
    suggestedFix:
      'Export `export const maxDuration = 60` (plan-dependent) from the route, and stream the response for anything user-facing so the connection outlives the first token.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['generatetext', 'generateobject', 'streamtext', 'streamobject', "'ai'", '"ai"'],
    exampleBad: 'export async function POST(req: Request) {\n  return generateText({ model, prompt });\n}',
    exampleGood: 'export const maxDuration = 60;\nexport async function POST(req: Request) {\n  return generateText({ model, prompt });\n}',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (hasExportedMaxDuration(sf)) return [];
    // Only request handlers pay this cost.
    if (exportedMutatingHandlers(sf).length === 0) return [];

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const name = calleeText(node).split('.').pop() ?? '';
      if (!EXPENSIVE_CALLS.includes(name)) return;
      out.push({
        line: lineOfNode(sf, node),
        message: `\`${name}()\` in a route with no \`export const maxDuration\` — it will be killed at the plan default and still billed.`,
      });
    });
    return out;
  },
};

function hasExportedMaxDuration(sf: ts.SourceFile): boolean {
  let found = false;
  walk(sf, (node) => {
    if (found || !ts.isVariableDeclaration(node)) return;
    if (!ts.isIdentifier(node.name) || node.name.text !== 'maxDuration') return;
    let cur: ts.Node | undefined = node.parent;
    while (cur && !ts.isVariableStatement(cur) && !ts.isSourceFile(cur)) cur = cur.parent;
    if (cur && ts.isVariableStatement(cur)) {
      found = (ts.getModifiers(cur) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    }
  });
  return found;
}

/* ----------------------------------------------------------------- #21 ----- */
const serverActionUnvalidatedInput: Rule = {
  meta: meta({
    ruleId: 'nextjs/server-action-unvalidated-input',
    severity: 'error',
    title: 'Server action trusts an `any` parameter',
    signal: "a `'use server'` export whose `any` parameter is used directly in a DB write",
    whyItBreaks:
      'A server action is a public HTTP endpoint with a machine-generated id: the TS signature is not enforced at runtime, so `any` is whatever the caller posts. Passing it straight into `.set(...)`/`.values(...)` lets an anonymous caller write arbitrary columns — including privileged ones — on any row the guard does not name.',
    suggestedFix:
      'Type the parameter `unknown`, parse it with a zod schema (`const input = Schema.parse(raw)`) and write only the parsed fields.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['use server'],
    exampleBad: "'use server';\nexport async function updateProfile(payload: any) {\n  await getDb().update(profiles).set(payload);\n}",
    exampleGood: "'use server';\nconst Schema = z.object({ displayName: z.string().max(80) });\nexport async function updateProfile(raw: unknown) {\n  const input = Schema.parse(raw);\n  await getDb().update(profiles).set({ displayName: input.displayName });\n}",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (!isServerActionModule(sf)) return [];

    const out: Array<{ line: number; message: string }> = [];
    for (const stmt of sf.statements) {
      if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue;
      if (!isExported(stmt)) continue;

      for (const param of stmt.parameters) {
        if (!ts.isIdentifier(param.name)) continue;
        if (param.type?.getText() !== 'any') continue;
        const name = param.name.text;
        // The write is the risk, not the parameter: report the line that hands
        // unvalidated input to the database.
        const writeLine = firstWriteUsing(sf, stmt, name);
        if (writeLine === null) continue;
        out.push({
          line: writeLine,
          message: `\`${name}\` is \`any\` and goes straight into a DB write — a server action is a public endpoint, so the caller controls every column.`,
        });
      }
    }
    return out;
  },
};

function isServerActionModule(sf: ts.SourceFile): boolean {
  return sf.statements.some(
    (stmt) =>
      ts.isExpressionStatement(stmt) &&
      ts.isStringLiteral(stmt.expression) &&
      stmt.expression.text === 'use server',
  );
}

function isExported(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return (mods ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

/** First `.set(x)` / `.values(x)` call that passes the raw identifier through. */
function firstWriteUsing(sf: ts.SourceFile, fn: ts.Node, name: string): number | null {
  let hit: number | null = null;
  walk(fn, (node) => {
    if (hit !== null || !ts.isCallExpression(node)) return;
    const callee = calleeText(node);
    if (!/(^|\.)(set|values)$/.test(callee)) return;
    const arg = node.arguments[0];
    if (!arg) return;
    if (ts.isIdentifier(arg) && arg.text === name) hit = lineOfNode(sf, node);
  });
  return hit;
}

/* ----------------------------------------------------------------- #22 ----- */
const CLIENT_SECRET_RE = /^NEXT_PUBLIC_.*(SECRET|SERVICE_ROLE|PRIVATE|PASSWORD|WEBHOOK_SECRET|_SK$)/i;

const clientSecretLeak: Rule = {
  meta: meta({
    ruleId: 'nextjs/client-secret-leak',
    severity: 'error',
    title: 'Secret exposed through a `NEXT_PUBLIC_` variable',
    signal: 'a `NEXT_PUBLIC_*` env var whose name marks it as a secret',
    whyItBreaks:
      'Next inlines every `NEXT_PUBLIC_*` value into the client bundle at build time. A prefix mistake publishes a full-privilege key to anyone who opens devtools, and because it "works", it survives review.',
    suggestedFix:
      'Drop the `NEXT_PUBLIC_` prefix, keep the secret server-only, and expose the capability through a route handler or server action. Only publishable/anon keys belong in the client.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    signals: ['next_public_'],
    exampleBad: 'export const cfg = { secret: process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY! };',
    exampleGood: 'export const cfg = { publishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY! };',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const hits: Array<{ line: number; name: string }> = [];
    walk(sf, (node) => {
      if (!ts.isPropertyAccessExpression(node)) return;
      const name = node.name.text;
      if (!CLIENT_SECRET_RE.test(name)) return;
      if (node.expression.getText().replace(/\s/g, '') !== 'process.env') return;
      hits.push({ line: lineOfNode(sf, node), name });
    });
    if (hits.length === 0) return [];

    // One finding per file: this is one decision (a prefix mistake) even when
    // several keys were mis-prefixed, and one edit fixes them all.
    const first = hits[0] as { line: number; name: string };
    const others = hits.slice(1).map((h) => h.name);
    const suffix = others.length > 0 ? ` (also: ${others.join(', ')})` : '';
    return [
      {
        line: first.line,
        message: `\`${first.name}\`${suffix} is inlined into the client bundle — Next publishes every \`NEXT_PUBLIC_*\` value.`,
      },
    ];
  },
};

export const vercelRules: Rule[] = [
  hobbyCronViolation,
  envParityDrift,
  serverlessBudgetGuard,
  serverActionUnvalidatedInput,
  clientSecretLeak,
];

// imported for the shared `lineOf` helper's type surface
void importsPackage;
void lineOf;
