/**
 * Helpers shared by more than one pack.
 *
 * Kept in one place so "what counts as a mutating route handler" and "is this
 * file a migration" are answered identically by the Clerk, Supabase and DB
 * packs. Two packs disagreeing about that is how a scanner earns its reputation
 * for false positives.
 */
import ts from 'typescript';
import type { FileContext } from '../types.js';
import { calleeText, hasDirective, importSpecifiers, stripCommentsKeepLines, walk } from '../ast.js';

/**
 * Parse the file's AST once per file, shared by every rule that needs it.
 *
 * The cache lives on the context object itself (a fresh object per file per
 * run), so 17 rules over one file parse it exactly once — and the reference
 * dies with the run, so nothing leaks across scans.
 */
const SF_CACHE = Symbol.for('pitcheye.sourceFile');
type CtxWithCache = { [SF_CACHE]?: ts.SourceFile };

export function sourceFileOf(ctx: FileContext): ts.SourceFile {
  const cacheable = ctx as CtxWithCache;
  const hit = cacheable[SF_CACHE];
  if (hit) return hit;
  const kind =
    ctx.extension === '.tsx'
      ? ts.ScriptKind.TSX
      : ctx.extension === '.jsx'
        ? ts.ScriptKind.JSX
        : ctx.extension === '.js' || ctx.extension === '.mjs' || ctx.extension === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(ctx.path, ctx.text, ts.ScriptTarget.Latest, true, kind);
  cacheable[SF_CACHE] = sf;
  return sf;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** True when the path looks like a Next.js app-router API route. */
export function isAppApiRoute(path: string): boolean {
  return /(^|\/)app\/api\/.+\/route\.(ts|tsx|js|jsx)$/.test(path);
}

/** True when the path looks like a Next.js pages-router API route. */
export function isPagesApiRoute(path: string): boolean {
  return /(^|\/)pages\/api\/.+\.(ts|tsx|js|jsx)$/.test(path);
}

export function isApiRoute(path: string): boolean {
  return isAppApiRoute(path) || isPagesApiRoute(path);
}

/** True when the file is a server-side tRPC router module. */
export function isTrpcRouter(path: string, text: string): boolean {
  if (!/\.(ts|tsx)$/.test(path)) return false;
  return /\b(router|createTRPCRouter)\s*\(/.test(text) || /publicProcedure|protectedProcedure/.test(text);
}

export type HandlerHit = {
  /** 1-based line of the exported handler. */
  line: number;
  /** `POST`, `DELETE`, ... */
  method: string;
  node: ts.Node;
};

/**
 * Exported mutating handlers in the file: `export async function POST(...)`,
 * `export const POST = ...`, `export { POST }`-style re-exports are NOT counted
 * (they delegate, and the delegated file will be scanned on its own).
 */
export function exportedMutatingHandlers(sf: ts.SourceFile): HandlerHit[] {
  const out: HandlerHit[] = [];
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name && MUTATING_METHODS.has(stmt.name.text)) {
      out.push({
        line: sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1,
        method: stmt.name.text,
        node: stmt,
      });
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        if (!MUTATING_METHODS.has(decl.name.text)) continue;
        out.push({
          line: sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1,
          method: decl.name.text,
          node: stmt,
        });
      }
    }
  }
  return out;
}

/**
 * True when the module actually authenticates the caller.
 *
 * Deliberately broad: ANY call to `auth()` / `currentUser()` / `getAuth()` /
 * `requireUser()` counts. This rule's question is "is the request authenticated
 * at all", not "is the authorization correct" — that is the role-gate rule.
 */
export function hasAuthCall(sf: ts.SourceFile): boolean {
  let found = false;
  walk(sf, (node) => {
    if (found || !ts.isCallExpression(node)) return;
    const name = calleeText(node);
    const last = name.split('.').pop() ?? name;
    if (['auth', 'currentUser', 'getAuth', 'requireUser', 'requireAuth', 'getServerSession'].includes(last)) {
      found = true;
    }
  });
  return found;
}

/**
 * Role/permission signals, as word-boundary regexes.
 *
 * NOT the bare substring `role`: that matches a `role:` column in a schema, a
 * `roles` table, or `control` — the rule would then stay silent on the exact
 * files it exists to catch. Each entry must name an AUTHORIZATION construct.
 */
const ROLE_SIGNALS: RegExp[] = [
  /\bsessionClaims\b/,
  /\borgRole\b/,
  /\borgId\b/,
  /\borgPermissions\b/,
  /\bhasPermission\b/,
  /\.has\(/,
  /\.role\b/,
  /\bpublicMetadata\b/,
  /\bprivateMetadata\b/,
  /\bisAdmin\b/,
  /\brequireRole\b/,
  /\bauthorize\b/,
];

/**
 * True when the module checks WHO the caller is, not just THAT they are signed
 * in. Comments are stripped first: the bug this rule hunts is usually described
 * in a comment right above the line that forgot to do it.
 */
export function hasRoleCheck(sf: ts.SourceFile, ctx: FileContext): boolean {
  const stripped = stripCommentsKeepLines(sf, ctx.text);
  return ROLE_SIGNALS.some((re) => re.test(stripped));
}

/** Data-writing calls: `.insert(` / `.update(` / `.delete(` / `.upsert(`. */
export function dataWriteCalls(sf: ts.SourceFile): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const text = calleeText(node);
    if (/(^|\.)(insert|update|delete|upsert|insertOne|updateOne|deleteOne)$/.test(text)) out.push(node);
  });
  return out;
}

export function lineOfNode(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Machine-to-machine endpoints: webhooks, UploadThing, Inngest, well-known.
 *
 * These do NOT authenticate with a session — they authenticate by verifying a
 * provider signature, which is a different trust model entirely. A Clerk
 * `auth()` check here would be meaningless (the caller has no cookie), and the
 * "is this webhook verified" question belongs to the `webhooks` pack. Skipping
 * them is the difference between a rule an operator trusts and one they turn
 * off after the first false positive.
 */
export function isMachineEndpoint(path: string, text: string): boolean {
  if (/webhook|uploadthing|inngest|\.well-known/i.test(path)) return true;
  // Path-independent signal: the handler verifies a provider signature.
  return /constructEvent|verifySignature|svix|WebhookVerifier|timingSafeEqual/i.test(text);
}

/**
 * Privileged fields: writing one of these is an AUTHORIZATION decision, not a
 * data edit. A route may write its caller's own row with only a userId check;
 * it may not flip `status`, `role`, `plan` or `verified` that way.
 */
const PRIVILEGED_FIELDS = [
  'status',
  'role',
  'roles',
  'isadmin',
  'approved',
  'verified',
  'published',
  'plan',
  'tier',
  'banned',
  'suspended',
  'isoperator',
];

/** Writes that set a privileged field — the shape `ui-only-role-gate` owns. */
export function privilegedWriteCalls(sf: ts.SourceFile): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    // The privileged payload lives in `.set({...})`, which is a DIFFERENT call
    // from `.update(table)` — `.update(t).set(x).where(y)` nests the other way
    // round, so the chain has to be resolved rather than searched downward.
    if (!/(^|\.)(set|values)$/.test(calleeText(node))) return;
    if (!chainHasUpdate(node)) return;
    const payload = node.arguments[0];
    if (!payload || !ts.isObjectLiteralExpression(payload)) return;
    let sawPrivileged = false;
    for (const prop of payload.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : '';
      if (PRIVILEGED_FIELDS.includes(name.toLowerCase())) sawPrivileged = true;
    }
    if (sawPrivileged) out.push(node);
  });
  return out;
}

/** True when the call chain this call belongs to contains `.update(`/`.upsert(`. */
function chainHasUpdate(call: ts.CallExpression): boolean {
  let expr: ts.Expression = call;
  for (;;) {
    if (ts.isCallExpression(expr)) {
      const text = calleeText(expr);
      if (/(^|\.)(update|upsert)$/.test(text)) return true;
      expr = expr.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      expr = expr.expression;
      continue;
    }
    return false;
  }
}

/** True when the file is a Next.js middleware/proxy module (any filename shape). */
export function isMiddlewareModule(path: string): boolean {
  return /(^|\/)(?:(?:bad|good)-)?(?:middleware|proxy)[^/]*\.(ts|js)$/.test(path);
}

/** True when the file is a Drizzle migration / SQL script. */
export function isMigrationOrScript(path: string): boolean {
  return /(^|\/)(migrations?|drizzle|supabase\/migrations)\//.test(path) || /\.sql$/.test(path);
}

/** True when the file is a one-off script (seed/backfill/etc.). */
export function isScriptFile(path: string): boolean {
  return /(^|\/)(scripts?|seed|seeds)\//.test(path) || /(^|\/)(seed|backfill)[^/]*\.(ts|js)$/.test(path);
}

export function isClientModule(sf: ts.SourceFile): boolean {
  return hasDirective(sf, 'use client');
}

export function importsPackage(sf: ts.SourceFile, pkg: string): boolean {
  return importSpecifiers(sf).some((s) => s === pkg || s.startsWith(`${pkg}/`));
}

/** All string literals in the file (single- and no-substitution template). */
export function stringLiterals(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  walk(sf, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
  });
  return out;
}

/**
 * The line a reader should SEE for a method call in a chain.
 *
 * `f({...})\n  .middleware(...)` produces a call node whose `getStart()` is the
 * `f` on the line above, so anchoring on the node points at the wrong line. A
 * finding must point at the method name — the thing a human edits.
 */
export function methodCallLine(sf: ts.SourceFile, call: ts.CallExpression): number {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) return lineOfNode(sf, callee.name);
  return lineOfNode(sf, call);
}

/**
 * Method names of the fluent chain a call belongs to, in source order.
 *
 * A drizzle chain nests OUTWARD (`db.select().from(t).where(x)` — `.where` is an
 * ANCESTOR of `.select`), so "does this query have a `where`" cannot be answered
 * by walking the receiver side. This walks up to the outermost call in the
 * statement and then back down, returning bare method names
 * (`['select','from','where']`) that a rule can test with `.includes`.
 */
export function chainMethods(call: ts.CallExpression): string[] {
  let top: ts.Node = call;
  for (let guard = 0; guard < 50; guard++) {
    const parent: ts.Node | undefined = top.parent;
    if (!parent) break;
    if (ts.isPropertyAccessExpression(parent) || ts.isNonNullExpression(parent)) {
      top = parent;
      continue;
    }
    if (ts.isCallExpression(parent) && parent.expression === top) {
      top = parent;
      continue;
    }
    break;
  }

  const names: string[] = [];
  let expr: ts.Expression = top as ts.Expression;
  for (let guard = 0; guard < 50; guard++) {
    if (ts.isCallExpression(expr)) {
      const callee = calleeText(expr);
      names.push(callee.split('.').pop() ?? callee);
      expr = expr.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) {
      expr = expr.expression;
      continue;
    }
    break;
  }
  return names;
}

export function rulesUrl(ruleId: string): string {
  return `https://pitcheye.dev/rules/${ruleId.replace('/', '-')}`;
}
