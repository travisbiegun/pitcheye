/**
 * Pack 5 — `webhooks` (4 rules).
 *
 * Two vendor namespaces, one trust boundary: an endpoint another machine calls.
 * UploadThing routes and provider webhooks are both reachable by anyone who
 * knows the URL, and neither has a session — what they have is a signature, a
 * file policy, or nothing at all. The "nothing at all" case is the pack.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, walk } from '../ast.js';
import {
  exportedMutatingHandlers,
  importsPackage,
  isMachineEndpoint,
  lineOfNode,
  methodCallLine,
  rulesUrl,
  sourceFileOf,
} from './_shared.js';

const PACK = 'webhooks' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ----------------------------------------------------------------- #23 ----- */
const uploadthingUnauthenticated: Rule = {
  meta: meta({
    ruleId: 'uploadthing/unauthenticated-file-router',
    severity: 'error',
    title: 'UploadThing route has no auth in `.middleware()`',
    signal: 'a file-route `.middleware(async () => …)` with no `auth()` call, or a bare `z.string().url()` for a document/image field',
    whyItBreaks:
      'UploadThing endpoints are public: `.middleware()` is the only place a caller is identified, and an empty one lets anyone on the internet mint upload URLs against your app key and storage quota. The same hole appears on the read side when a mutation accepts any URL — an operator can attach a phishing link or third-party host as a licence document.',
    suggestedFix:
      'Resolve the caller in `.middleware()` (`const { userId } = await auth()`, throw `UploadThingError` when absent) and return `{ userId }` so `onUploadComplete` can scope the row. For URL fields, replace `z.string().url()` with a schema that checks the hostname against `utfs.io` / `*.ufs.sh`.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['.middleware(', 'z.string().url()'],
    exampleBad: 'f({ pdf: {} }).middleware(async () => ({ uploadedAt: Date.now() }))',
    exampleGood: 'f({ pdf: {} }).middleware(async () => {\n  const { userId } = await auth();\n  if (!userId) throw new UploadThingError("Unauthorized");\n  return { userId };\n})',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    // (a) an auth-free `.middleware()` on a file route.
    //
    // Gated on `createUploadthing()` in THIS file: `.middleware(...)` is also how
    // Next.js request middleware is called, so a test that invokes
    // `middleware(request)` matched and reported a file router that does not
    // exist. A real file route always builds its router here.
    if (/createUploadthing\s*\(/.test(ctx.text)) {
      walk(sf, (node) => {
        if (!ts.isCallExpression(node)) return;
        // `.middleware()` is chained onto the builder: `f({...}).middleware(...)`
        if (!/(^|\.)middleware$/.test(calleeText(node))) return;
        const callback = node.arguments[0];
        if (!callback) return;
        if (containsAuthCheck(callback)) return;
        out.push({
          line: methodCallLine(sf, node),
          message:
            'This `.middleware()` never resolves a caller — anyone can request an upload URL from this file route.',
        });
      });
    }

    // (b) a document/image URL accepted as any URL.
    if (!restrictsUploadHost(sf)) {
      for (const field of urlFieldsWithoutHostCheck(sf)) {
        out.push({
          line: lineOfNode(sf, field.node),
          message: `\`${field.name}\` accepts any \`z.string().url()\` — an operator can attach an arbitrary third-party or phishing URL.`,
        });
      }
    }
    return out;
  },
};

/** True when the callback body calls `auth()` / `currentUser()` or throws. */
function containsAuthCheck(node: ts.Node): boolean {
  let found = false;
  walk(node, (n) => {
    if (found || !ts.isCallExpression(n)) return;
    const last = calleeText(n).split('.').pop() ?? '';
    if (['auth', 'currentUser', 'getAuth', 'requireUser', 'getServerSession'].includes(last)) found = true;
  });
  return found;
}

/** True when the file restricts URLs to a known upload host. */
function restrictsUploadHost(sf: ts.SourceFile): boolean {
  const text = sf.getText();
  return /utfs\.io|ufs\.sh|uploadthing\.com|UTApi|UPLOADTHING/i.test(text);
}

type UrlField = { name: string; node: ts.Node };

/**
 * Object-schema properties like `documentUrl: z.string().url()`.
 *
 * Only `*Url` keys that look like a stored document/image reference. A bare
 * `url: z.string().url()` on an unrelated payload is not this rule's business.
 */
function urlFieldsWithoutHostCheck(sf: ts.SourceFile): UrlField[] {
  const out: UrlField[] = [];
  walk(sf, (node) => {
    if (!ts.isPropertyAssignment(node)) return;
    const name = ts.isIdentifier(node.name)
      ? node.name.text
      : ts.isStringLiteral(node.name)
        ? node.name.text
        : '';
    if (!/(document|image|file|photo|avatar|attachment|license|licence)Url$/i.test(name)) return;
    const value = node.initializer.getText();
    // `z.string().url()` with nothing after it: no `.refine`, no host check.
    if (!/^z\s*\.\s*string\(\)\s*\.\s*url\(\)\s*$/.test(value.trim())) return;
    out.push({ name, node });
  });
  return out;
}

/* ----------------------------------------------------------------- #24 ----- */
const missingSizeOrMimeLimit: Rule = {
  meta: meta({
    ruleId: 'uploadthing/missing-size-or-mime-limit',
    severity: 'error',
    title: 'File route declares no size limit',
    signal: 'an UploadThing `f({ … })` whose mime entry object has no `maxFileSize`',
    whyItBreaks:
      'Without `maxFileSize` UploadThing applies its own ceiling (orders of magnitude above anything you intend), and `blob: {}` accepts ANY file type. One authenticated caller can fill the storage quota with a single request — the bill arrives before the alert does.',
    suggestedFix:
      'Declare the policy: `f({ pdf: { maxFileSize: "8MB", maxFileCount: 1 } })`, and never use the `blob` mime — it accepts any content type.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['createuploadthing('],
    exampleBad: 'f({ blob: {} })',
    exampleGood: 'f({ pdf: { maxFileSize: "8MB", maxFileCount: 1 } })',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (calleeText(node).split('.').pop() !== 'f') return; // the createUploadthing builder
      const arg = node.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) return;

      const problems: string[] = [];
      for (const prop of arg.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const mime = ts.isIdentifier(prop.name) ? prop.name.text : '';
        if (!ts.isObjectLiteralExpression(prop.initializer)) continue;
        const keys = prop.initializer.properties
          .map((p) => (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) ? p.name.text : ''))
          .filter((k) => k.length > 0);
        if (mime === 'blob') problems.push('`blob` accepts any content type');
        if (!keys.includes('maxFileSize')) problems.push(`\`${mime}\` has no \`maxFileSize\``);
      }
      if (problems.length === 0) return;
      out.push({
        line: lineOfNode(sf, node),
        message: `File route policy is unbounded: ${problems.join('; ')}.`,
      });
    });
    return out;
  },
};

/* ----------------------------------------------------------------- #25 ----- */
const webhooksUnverifiedSignature: Rule = {
  meta: meta({
    ruleId: 'webhooks/unverified-signature',
    severity: 'error',
    title: 'Webhook parses the body without verifying its signature',
    signal: 'a webhook handler calling `await req.json()` with no `constructEvent`/`verify` in the file',
    whyItBreaks:
      'A webhook URL is public and unguessable at best. Without a signature check, anyone who learns it can POST a forged `checkout.session.completed` and the handler will mark orders paid, credit balances, or flip a subscription — a full business-logic compromise with no credentials at all.',
    suggestedFix:
      'Read the RAW body (`await req.text()`), then verify it: `stripe.webhooks.constructEvent(rawBody, sig, secret)` (or `Webhook.verify` for Svix/Clerk/Resend). JSON-parsing first also breaks the signature — the exact bytes matter.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['req.json()', 'request.json()'],
    exampleBad: 'export async function POST(req: Request) {\n  const event = await req.json();\n  await markPaid(event.id);\n}',
    exampleGood: 'export async function POST(req: Request) {\n  const raw = await req.text();\n  const event = stripe.webhooks.constructEvent(raw, sig, secret);\n  await markPaid(event.id);\n}',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (!isWebhookEndpoint(ctx.path, sf)) return [];
    if (verifiesSignature(sf)) return [];
    if (exportedMutatingHandlers(sf).length === 0) return [];

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!/(^|\.)json$/.test(calleeText(node))) return;
      // `NextResponse.json(...)` / `Response.json(...)` are responses, not a
      // parse of the request body — matching them reported the return line of
      // every webhook alongside the real defect.
      const receiver = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.expression.getText()
        : '';
      if (!/\b(req|request|body)\b/.test(receiver)) return;
      out.push({
        line: methodCallLine(sf, node),
        message:
          'The webhook body is JSON-parsed with no signature verification — a forged event is indistinguishable from a real one.',
      });
    });
    return out;
  },
};

/** Webhook-ish by path, or by importing the provider SDK. */
function isWebhookEndpoint(path: string, sf: ts.SourceFile): boolean {
  if (/(^|\/)(webhooks?|stripe|svix|resend|lemon|paddle)[^/]*(\/|\.)/i.test(path)) return true;
  return importsPackage(sf, 'stripe') || importsPackage(sf, 'svix');
}

function verifiesSignature(sf: ts.SourceFile): boolean {
  let found = false;
  walk(sf, (n) => {
    if (found || !ts.isCallExpression(n)) return;
    const callee = calleeText(n);
    if (/constructEvent|verify$|verifySignature|Webhook\.verify|timingSafeEqual/i.test(callee)) found = true;
  });
  if (found) return true;
  // Non-call forms: `svix.Webhook(...)` verification helpers, base64 compare.
  return /\btimingSafeEqual\b|\bconstructEvent\b|\bWebhook\.verify\b/.test(sf.getText());
}

/* ----------------------------------------------------------------- #26 ----- */
const paymentUpdateMissingIdempotency: Rule = {
  meta: meta({
    ruleId: 'webhooks/payment-update-missing-idempotency',
    severity: 'warn',
    title: 'Payment webhook update has no lifecycle predicate',
    signal: 'a webhook `.update(...)` whose `where` clause has no status/state condition',
    whyItBreaks:
      'Providers deliver at-least-once: the same event arrives twice on a retry, a duplicate subscription, or a replay. An update keyed only on the row id re-applies the transition — marking a refunded order paid again, re-crediting a balance, re-firing the emails. The database never objects, so nothing surfaces it.',
    suggestedFix:
      'Put the current state in the predicate: `.where(and(eq(orders.id, id), eq(orders.status, "pending")))` and treat 0 updated rows as "already applied".',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx)$`],
    signals: ['.update('],
    exampleBad: '.update(orders).set({ status: "paid" }).where(eq(orders.id, id))',
    exampleGood: '.update(orders).set({ status: "paid" }).where(and(eq(orders.id, id), eq(orders.status, "pending")))',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    if (!isWebhookEndpoint(ctx.path, sf)) return [];
    // The idempotency predicate only matters once the event is TRUSTED. On an
    // unverified webhook the critical finding is `unverified-signature`, and
    // reporting both buries it — fix the signature first, then this warn
    // surfaces on the next run.
    if (!verifiesSignature(sf)) return [];

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (/(^|\.)where$/.test(calleeText(node)) === false) return;
      // `.update(t).set(x).where(y)` — the predicate is the OUTER call, so the
      // chain has to be resolved downward to find the update it constrains.
      const updateCall = findChainCall(node, 'update');
      if (!updateCall) return; // no update in this chain: not this rule's shape
      // Only a TRANSITION or an ACCUMULATION can double-apply. An update that
      // writes absolute values (`email: tombstone`, `updatedAt: new Date()`)
      // reaches the same row state on replay and needs no predicate — flagging
      // those turned every idempotent tombstone write into a finding.
      const setCall = findChainCall(node, 'set');
      if (!setCall || !appliesTransitionOrAccumulation(setCall)) return;
      const text = node.arguments.map((a) => a.getText()).join(',');
      if (hasLifecyclePredicate(text)) return;
      out.push({
        line: methodCallLine(sf, updateCall),
        message:
          'This webhook update is keyed only on the row id — a redelivered event re-applies the transition. Add the current status to the WHERE.',
      });
    });
    return out;
  },
};

/** Walk a call's receiver chain downward looking for a given method call. */
function findChainCall(call: ts.CallExpression, method: string): ts.CallExpression | null {
  let expr: ts.Expression = call;
  const wanted = new RegExp(`(^|\\.)${method}$`);
  for (;;) {
    if (ts.isCallExpression(expr)) {
      if (wanted.test(calleeText(expr))) return expr;
      expr = expr.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      expr = expr.expression;
      continue;
    }
    return null;
  }
}

/**
 * A predicate that proves the CURRENT state before the write.
 *
 * `eq(orders.status, 'pending')`, `eq(user.identityStatus, 'pending')`,
 * `COALESCE(refundAmountCents,0) < $new`, `isNull(paidAt)`, `inArray(...)`.
 *
 * The match is on camelCase/snake_case column names, NOT `\bstatus\b`: a word
 * boundary does not exist inside `identityStatus` or `subscriptionStatus`, so
 * the boundary version silently missed every real guard in a codebase that
 * prefixes its columns — the exact predicate the rule demands counted as absent.
 */
const LIFECYCLE_TOKENS =
  /status|state|stage|paid_?at|paid_?ten|refund|dispute|escrow_?hold|processed_?at|published_?at|verified_?at|balance/i;

function hasLifecyclePredicate(text: string): boolean {
  return LIFECYCLE_TOKENS.test(text) || /\bisNull\s*\(/i.test(text) || /\binArray\s*\(/i.test(text);
}

/**
 * True when the SET payload is a status transition or an arithmetic
 * accumulation — the two shapes that change meaning when applied twice.
 */
function appliesTransitionOrAccumulation(setCall: ts.CallExpression): boolean {
  const arg = setCall.arguments[0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  for (const prop of arg.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteral(prop.name)
        ? prop.name.text
        : '';
    if (/(status|state|stage)$/i.test(key)) return true;
    const value = prop.initializer.getText();
    if (/^sql`/.test(value.trim()) && /[+\-]|GREATEST|LEAST|increment|decrement/i.test(value)) return true;
  }
  return false;
}

export const webhooksRules: Rule[] = [
  uploadthingUnauthenticated,
  missingSizeOrMimeLimit,
  webhooksUnverifiedSignature,
  paymentUpdateMissingIdempotency,
];

void isMachineEndpoint;
