/**
 * Pack 6 — `inngest` (4 rules).
 *
 * Inngest replays a function from the top whenever a step completes. Every rule
 * here is a consequence of that one fact: work done outside `step.run()` runs
 * again on every replay, a step nested inside a step cannot be journaled, and a
 * missing `PUT` handler breaks the sync protocol entirely.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, walk } from '../ast.js';
import { lineOfNode, rulesUrl, sourceFileOf } from './_shared.js';

const PACK = 'inngest' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ----------------------------------------------------------------- #27 ----- */
const SIDE_EFFECTS = [
  'insert',
  'update',
  'delete',
  'upsert',
  'fetch',
  'send',
  'sendEmail',
  'create',
  'charge',
  'pay',
  'capture',
  'refund',
];

const nonDeterministicOutsideStep: Rule = {
  meta: meta({
    ruleId: 'inngest/non-deterministic-outside-step',
    severity: 'error',
    title: 'Side effect runs outside `step.run()`',
    signal: 'a DB/HTTP/SDK call in a function body with no `step.run()` ancestor',
    whyItBreaks:
      'Inngest replays the handler from the first line on every step transition and on every retry. A database write or an API call outside `step.run()` is repeated each time: duplicate notifications, double charges, one email per replay. It is invisible in the first run because the first run looks correct.',
    suggestedFix:
      'Wrap every side effect in `await step.run("name", async () => { … })` and return the value you need. Keep only pure computation in the function body.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['createfunction(', 'step.run'],
    exampleBad: 'async ({ event, step }) => {\n  await getDb().insert(notifications).values({ userId: event.data.userId });\n}',
    exampleGood: 'async ({ event, step }) => {\n  await step.run("record-notification", async () => {\n    await getDb().insert(notifications).values({ userId: event.data.userId });\n  });\n}',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    for (const handler of inngestHandlers(sf)) {
      walk(handler, (node) => {
        if (!ts.isCallExpression(node)) return;
        if (!isSideEffect(node)) return;
        if (hasStepAncestor(node, handler)) return;
        out.push({
          line: lineOfNode(sf, node),
          message:
            'This side effect runs in the function body — it repeats on every replay and retry. Move it inside `step.run()`.',
        });
      });
    }
    return out;
  },
};

/** The handler function passed to `inngest.createFunction(...)`. */
function inngestHandlers(sf: ts.SourceFile): ts.Node[] {
  const out: ts.Node[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (calleeText(node).split('.').pop() !== 'createFunction') return;
    const handler = node.arguments.find(
      (a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a),
    );
    if (handler) out.push(handler);
  });
  return out;
}

function isSideEffect(node: ts.CallExpression): boolean {
  const callee = calleeText(node);
  const last = callee.split('.').pop() ?? '';
  // `step.*` calls are the journal itself, never side effects.
  if (callee.startsWith('step.')) return false;
  if (last === 'run' && callee.startsWith('step')) return false;
  return SIDE_EFFECTS.includes(last);
}

/** True when the call sits inside a `step.run(...)` callback within this handler. */
function hasStepAncestor(node: ts.Node, stopAt: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== stopAt) {
    if (ts.isCallExpression(cur) && calleeText(cur) === 'step.run') return true;
    cur = cur.parent;
  }
  return false;
}

/* ----------------------------------------------------------------- #28 ----- */
const nestedStepRun: Rule = {
  meta: meta({
    ruleId: 'inngest/nested-step-run',
    severity: 'error',
    title: '`step.run()` nested inside another `step.run()`',
    signal: 'a `step.run(` call with another `step.run(` in its ancestors',
    whyItBreaks:
      'Steps are journaled by id at the top level of the function. A nested step is never independently memoised, so it re-executes with its parent on every replay while its own id is skipped — the work runs a different number of times than the journal says, which is how "exactly once" quietly becomes "sometimes zero".',
    suggestedFix:
      'Flatten it: await the inner step into a variable at the function level and pass the value into the outer one.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['step.run'],
    exampleBad: "await step.run('outer', async () => {\n  await step.run('inner', async () => 1);\n});",
    exampleGood: "const inner = await step.run('inner', async () => 1);\nawait step.run('outer', async () => inner);",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (calleeText(node) !== 'step.run') return;
      if (!hasStepAncestor(node, sf)) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This `step.run()` is nested inside another — the inner step is never journaled on its own, so its work re-runs on every replay.',
      });
    });
    return out;
  },
};

/* ----------------------------------------------------------------- #29 ----- */
const missingPutHandler: Rule = {
  meta: meta({
    ruleId: 'inngest/missing-put-handler',
    severity: 'error',
    title: 'Inngest serve() does not export `PUT`',
    signal: '`export const { GET, POST } = serve({...})` with no `PUT`',
    whyItBreaks:
      'Inngest syncs the app with your deployment over an out-of-band `PUT` request. Without the `PUT` export the sync fails, so functions are registered from an older build or not at all — the code you just deployed simply does not run, and the dashboard still shows the previous version as healthy.',
    suggestedFix: 'Export all three: `export const { GET, POST, PUT } = serve({ client, functions })`.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['serve('],
    exampleBad: 'export const { GET, POST } = serve({ client, functions });',
    exampleGood: 'export const { GET, POST, PUT } = serve({ client, functions });',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
      if (!(mods ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isObjectBindingPattern(decl.name)) continue;
        const init = decl.initializer;
        if (!init || !ts.isCallExpression(init)) continue;
        if (calleeText(init).split('.').pop() !== 'serve') continue;
        const verbs = decl.name.elements
          .map((el) => (ts.isIdentifier(el.name) ? el.name.text : ''))
          .filter((v) => v.length > 0);
        if (verbs.includes('PUT')) continue;
        out.push({
          line: lineOfNode(sf, stmt),
          message: `The Inngest route exports { ${verbs.join(', ')} } but no \`PUT\` — the out-of-band sync fails and new functions never register.`,
        });
      }
    }
    return out;
  },
};

/* ----------------------------------------------------------------- #30 ----- */
const missingRetryOrIdempotency: Rule = {
  meta: meta({
    ruleId: 'inngest/missing-retry-or-idempotency',
    severity: 'warn',
    title: 'Function has neither `retries` nor `idempotency`',
    signal: '`createFunction({ id } , …)` with no `retries` and no `idempotency`',
    whyItBreaks:
      'Inngest retries by default until it decides not to, and the same event can be delivered more than once. With no `retries` ceiling a permanently failing job hammers your database for hours, and with no `idempotency` key a re-delivered event charges the card twice.',
    suggestedFix:
      'Set both: `{ id: "charge-invoice", retries: 3, idempotency: "event.data.invoiceId" }`. The idempotency expression must resolve to a stable business key, not a timestamp.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['createfunction('],
    exampleBad: "inngest.createFunction({ id: 'charge-invoice' }, { event: 'billing/invoice.due' }, handler)",
    exampleGood: "inngest.createFunction({ id: 'charge-invoice', retries: 3, idempotency: 'event.data.invoiceId' }, { event: 'billing/invoice.due' }, handler)",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (calleeText(node).split('.').pop() !== 'createFunction') return;
      const opts = node.arguments[0];
      if (!opts || !ts.isObjectLiteralExpression(opts)) return;

      const keys: string[] = [];
      let idLine: number | null = null;
      for (const prop of opts.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        keys.push(prop.name.text);
        if (prop.name.text === 'id') idLine = lineOfNode(sf, prop);
      }
      // The rule is "neither": either knob alone is a defensible policy, and
      // demanding both turned a correctly-configured job into a finding.
      if (keys.includes('retries') || keys.includes('idempotency')) return;
      out.push({
        line: idLine ?? lineOfNode(sf, opts),
        message:
          'This function sets neither `retries` nor `idempotency` — a re-delivered event re-runs the work and a failing job retries without a ceiling.',
      });
    });
    return out;
  },
};

export const inngestRules: Rule[] = [
  nonDeterministicOutsideStep,
  nestedStepRun,
  missingPutHandler,
  missingRetryOrIdempotency,
];
