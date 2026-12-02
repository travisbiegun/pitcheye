/**
 * Pack 8 — `db-deep` (10 rules).
 *
 * The v1.0 `db` pack catches the mistakes that break on the first deploy: a
 * pool per request, `max: 1`, RLS off. This pack catches the ones that only
 * show up after the data grows or after someone reads a response body in
 * devtools — the full-table scan, the N+1, the unbounded `SELECT *` that
 * returns every column of a user row, the cascade nobody reviewed.
 *
 * Several rules here are deliberately CROSS-FILE or response-aware: a query is
 * only a leak if something sends it to a client, and an error boundary is only
 * missing relative to the directory it lives in.
 */
import ts from 'typescript';
import type { Rule, RuleMeta } from '../types.js';
import { calleeText, isInsideFunction, stringLiteralText, walk } from '../ast.js';
import {
  chainMethods,
  isMigrationOrScript,
  isScriptFile,
  lineOfNode,
  methodCallLine,
  rulesUrl,
  sourceFileOf,
} from './_shared.js';

const PACK = 'db-deep' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ----------------------------------------------------------------- #39 ----- */
const drizzleRawDateInSqlTemplate: Rule = {
  meta: meta({
    ruleId: 'db/drizzle-raw-date-in-sql-template',
    severity: 'error',
    title: 'A raw `Date` is interpolated into a `sql` template',
    signal: 'a `sql` tagged template whose interpolation is a `Date` object',
    whyItBreaks:
      'Drizzle binds a JS `Date` as a parameter and the Postgres driver serialises it in the server\'s local timezone, not UTC. One container runs UTC, another runs America/Denver, and a "last 24 hours" query silently returns 6 hours of the wrong window — for money cutoffs and RLS time filters that is a correctness bug, not a display bug.',
    suggestedFix:
      'Interpolate the ISO string: sql`... WHERE created_at > ${since.toISOString()}`, or use `gte(table.createdAt, since)` so Drizzle maps the column type for you.',
    appliesTo: [String.raw`\.(ts|tsx|js|mjs)$`],
    signals: ['sql`'],
    exampleBad: 'db.execute(sql`SELECT id FROM applications WHERE created_at > ${since}`)',
    exampleGood: 'db.execute(sql`SELECT id FROM applications WHERE created_at > ${since.toISOString()}`)',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const dateParams = dateParameterNames(sf);
    const dateLocals = dateLocalNames(sf);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isTaggedTemplateExpression(node)) return;
      const tag = calleeTextOfTag(node.tag);
      if (tag !== 'sql') return;
      if (!ts.isTemplateExpression(node.template)) return;
      for (const span of node.template.templateSpans) {
        const expr = span.expression;
        if (!isRawDate(expr, dateParams, dateLocals)) continue;
        out.push({
          line: lineOfNode(sf, node),
          message:
            'A `Date` object is interpolated into `sql` — the driver serialises it in the server timezone, so UTC boundaries drift per container.',
        });
        return;
      }
    });
    return out;
  },
};

function calleeTextOfTag(tag: ts.Expression): string {
  if (ts.isIdentifier(tag)) return tag.text;
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.name)) return tag.name.text;
  return '';
}

/** Names of function parameters annotated `Date`. */
function dateParameterNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  walk(sf, (node) => {
    if (!ts.isParameter(node) || !ts.isIdentifier(node.name)) return;
    if (node.type?.getText().replace(/\s/g, '') === 'Date') names.add(node.name.text);
  });
  return names;
}

/** Names assigned from `new Date(...)`. */
function dateLocalNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  walk(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
    const init = node.initializer;
    if (!init) return;
    // `const x = new Date(...)`. NOTE: `init.expression` is the CALLEE (an
    // Identifier), not a CallExpression — passing it to calleeText crashed the
    // rule on every real file that constructed a Date.
    if (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'Date') {
      names.add(node.name.text);
    }
  });
  return names;
}

function isRawDate(expr: ts.Expression, params: Set<string>, locals: Set<string>): boolean {
  let e: ts.Expression = expr;
  while (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  // `${new Date()}` — clearly a Date.
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'Date') return true;
  if (ts.isIdentifier(e)) {
    if (params.has(e.text) || locals.has(e.text)) return true;
  }
  // `${since.toISOString()}` is a string: any call expression is fine.
  return false;
}

/* ----------------------------------------------------------------- #40 ----- */
const TENANT_TABLES_HINT = /^(?!.*(?:audit|log|event|migration|seed))/i;

/**
 * Reference data: small, seeded, read whole on purpose (an amenity catalog, a
 * list of states). No tenant predicate exists to add and no limit is wanted.
 */
const REFERENCE_TABLE = /(catalog|amenit|categor|type$|tag|region|state|city|countr|status|lookup|config|setting|plan|option|feature)/i;

const unboundedTenantSelect: Rule = {
  meta: meta({
    ruleId: 'db/unbounded-tenant-select',
    severity: 'warn',
    title: 'Tenant table selected with no `where` and no `limit`',
    signal: '`db.select().from(table)` with no `.where(...)` and no `.limit(...)` in the chain',
    whyItBreaks:
      'The query is correct on a laptop with 40 rows and a full-table scan on the day a table reaches a million: no predicate means no index, and no limit means the entire table is buffered into a serverless function before anything is sent. The request that worked in staging times out in production, and it does so for every caller at once.',
    suggestedFix:
      'Scope the query to the caller (`where(eq(table.orgId, ctx.orgId))`) and cap it (`.limit(50)`); if a full scan is genuinely needed, do it in a background job, not a request.',
    appliesTo: [String.raw`\.(ts|tsx|js|mjs)$`],
    signals: ['.select(', 'select().from('],
    exampleBad: 'return db.select().from(applications);',
    exampleGood: 'return db.select().from(applications).where(eq(applications.orgId, orgId)).limit(50);',
  }),
  run(ctx) {
    // A script/seed/admin export legitimately reads whole tables once.
    if (isMigrationOrScript(ctx.path) || isScriptFile(ctx.path)) return [];
    if (/\.(test|spec)\.(ts|tsx|js)$/.test(ctx.path)) return [];
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!/(^|\.)from$/.test(calleeText(node))) return;
      const methods = chainMethods(node);
      if (methods.includes('where') || methods.includes('limit')) return;
      if (!methods.includes('select')) return;
      const fnNames = enclosingFunctionNames(node);
      if (fnNames.some((n) => /^(admin|export|backfill|reconcile|migrate|seed|sync|cron)/i.test(n))) return;
      const table = node.arguments[0] ? node.arguments[0].getText(sf) : 'table';
      if (REFERENCE_TABLE.test(table)) return;
      out.push({
        line: methodCallLine(sf, node),
        message: `\`${table}\` is read with no \`where\` and no \`limit\` — a full-table scan inside a request.`,
      });
    });
    return out;
  },
};

function enclosingFunctionNames(node: ts.Node): string[] {
  const names: string[] = [];
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) names.push(cur.name.text);
    else if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) names.push(cur.name.text);
    else if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) names.push(cur.name.text);
    cur = cur.parent;
  }
  return names;
}
void TENANT_TABLES_HINT;

/* ----------------------------------------------------------------- #41 ----- */
/**
 * Tables whose rows exist because a regulator or an accountant will ask for
 * them. A cascade that deletes these is the disaster the rule is about; a
 * cascade that deletes a derived child row (a notification marker, a thread, a
 * join row) is an ordinary schema decision and reporting it produces 24
 * findings in one file that nobody will action.
 */
const FINANCIAL_OR_AUDIT_TABLE =
  /(invoice|payment|payout|ledger|transaction|refund|receipt|charge|audit|subscription|dispute|escrow)/i;

const destructiveCascade: Rule = {
  meta: meta({
    ruleId: 'db/destructive-cascade-unreviewed',
    severity: 'warn',
    title: '`onDelete: "cascade"` deletes child rows silently',
    signal: 'an FK declaration with `onDelete: "cascade"`',
    whyItBreaks:
      'A cascade turns one `DELETE FROM users` into the removal of every dependent row — invoices, bookings, audit trails — with no prompt and no undo. When it is accidental (a copied schema snippet) the loss is discovered by a customer, and the 7-year financial records a business is required to keep are gone.',
    suggestedFix:
      'Default to `onDelete: "restrict"` and add the cascade only where the child rows are truly owned by the parent (a draft, not a financial record). If a cascade is correct, say so with an inline `// pitcheye-allow: db/destructive-cascade-unreviewed` and a reason.',
    appliesTo: [String.raw`\.(ts|tsx|js)$`],
    signals: ['ondelete', "'cascade'", '"cascade"'],
    exampleBad: ".references(() => users.id, { onDelete: 'cascade' })",
    exampleGood: ".references(() => users.id, { onDelete: 'restrict' })",
  }),
  run(ctx) {
    if (!looksLikeSchema(ctx.text)) return [];
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isPropertyAssignment(node)) return;
      const key = ts.isIdentifier(node.name) ? node.name.text : ts.isStringLiteral(node.name) ? node.name.text : '';
      if (key !== 'onDelete') return;
      const value = stringLiteralText(node.initializer);
      if (value?.toLowerCase() !== 'cascade') return;
      const table = enclosingPgTableName(node);
      if (!table || !FINANCIAL_OR_AUDIT_TABLE.test(table)) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This foreign key cascades: deleting the parent silently deletes these rows (including financial history). Confirm it is intended.',
      });
    });
    return out;
  },
};

/** Name passed to the enclosing `pgTable('name', ...)` declaration. */
function enclosingPgTableName(node: ts.Node): string | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isCallExpression(cur) && /(^|\.)pgTable$/.test(calleeText(cur))) {
      return stringLiteralText(cur.arguments[0]);
    }
    cur = cur.parent;
  }
  return null;
}

function looksLikeSchema(text: string): boolean {
  return /from\s+['"]drizzle-orm\/(pg|mysql|sqlite)-core['"]|pgTable\(|pgSchema\(/.test(text);
}

/* ----------------------------------------------------------------- #42 ----- */
/** The tenant/scope keys whose absence guarantees a full scan as data grows. */
const TENANT_KEY = /^(org|orgId|organisation|organization|organisationId|organizationId|tenant|tenantId|workspace|workspaceId|account|accountId|team|teamId|company|companyId|agency|agencyId|store|storeId)Id?$/;

const missingFkIndex: Rule = {
  meta: meta({
    ruleId: 'db/missing-fk-index',
    severity: 'warn',
    title: 'Tenant-scoping foreign key has no index',
    signal: 'a `…Id` FK column that scopes rows to a tenant, with no index on it anywhere in the file',
    whyItBreaks:
      'Postgres does not index a foreign key automatically. Every query that scopes by tenant (`where(eq(t.orgId, orgId))`) — which is every RLS policy and every list endpoint — becomes a sequential scan. It is free to add now and a migration on a locked table later.',
    suggestedFix:
      'Add the index in the table config: `(t) => [index("listings_org_id_idx").on(t.orgId)]`, or `CREATE INDEX CONCURRENTLY` in a migration.',
    appliesTo: [String.raw`\.(ts|tsx|js)$`],
    signals: ['references('],
    exampleBad: "orgId: uuid('org_id').notNull().references(() => orgs.id),",
    exampleGood: "orgId: uuid('org_id').notNull().references(() => orgs.id),\n// + table config: (t) => [index('listings_org_id_idx').on(t.orgId)]",
  }),
  run(ctx) {
    if (!looksLikeSchema(ctx.text)) return [];
    const sf = sourceFileOf(ctx);
    const indexed = indexedColumnNames(sf);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!/(^|\.)references$/.test(calleeText(node))) return;
      // The column this reference belongs to: `x: uuid('x_id').references(...)`
      const column = owningPropertyName(node);
      if (!column) return;
      if (!TENANT_KEY.test(column)) return;
      if (indexed.has(column)) return;
      out.push({
        line: methodCallLine(sf, node),
        message: `\`${column}\` scopes rows to a tenant but has no index — every tenant-filtered query is a sequential scan.`,
      });
    });
    return out;
  },
};

function owningPropertyName(node: ts.Node): string | null {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (ts.isPropertyAssignment(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (ts.isCallExpression(cur) || ts.isPropertyAccessExpression(cur) || ts.isNonNullExpression(cur)) {
      cur = cur.parent;
      continue;
    }
    return null;
  }
  return null;
}

/** Column names that appear inside an `index(...)`/`uniqueIndex(...)` `.on(...)`. */
function indexedColumnNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (!/(^|\.)(on|columns)$/.test(calleeText(node))) return;
    for (const arg of node.arguments) {
      walk(arg, (inner) => {
        if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name)) names.add(inner.name.text);
      });
    }
  });
  return names;
}

/* ----------------------------------------------------------------- #43 ----- */
const neonWebsocketCleanup: Rule = {
  meta: meta({
    ruleId: 'db/neon-websocket-missing-cleanup',
    severity: 'error',
    title: 'Neon WebSocket pool created per request and never closed',
    signal: '`new Pool(...)` inside a function with no `pool.end()` / `waitUntil(pool.end())`',
    whyItBreaks:
      'The serverless (WebSocket) driver holds an open socket. A pool created inside a handler and never ended keeps that socket alive for the life of the isolate — a handful of warm invocations later the connection limit is reached and every request hangs. Module scope is fine because the isolate reuses it; per-request is not.',
    suggestedFix:
      'Create the pool once at module scope, or if a per-request pool is unavoidable, close it in `ctx.waitUntil(pool.end())` before returning.',
    appliesTo: [String.raw`\.(ts|tsx|js|mjs)$`],
    signals: ['new pool('],
    exampleBad: 'async fetch(req, env) {\n  const pool = new Pool({ connectionString: env.DATABASE_URL });\n  return Response.json(await pool.query("SELECT 1"));\n}',
    exampleGood: 'async fetch(req, env, ctx) {\n  const pool = new Pool({ connectionString: env.DATABASE_URL });\n  ctx.waitUntil(pool.end());\n}',
  }),
  run(ctx) {
    if (!/@neondatabase\/serverless|neon-serverless/.test(ctx.text)) return [];
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isNewExpression(node)) return;
      if (!ts.isIdentifier(node.expression) || node.expression.text !== 'Pool') return;
      if (!isInsideFunction(node)) return; // module scope: reused by the isolate
      const fn = enclosingFunction(node);
      if (!fn) return;
      const body = fn.getText(sf);
      if (/\.end\s*\(|waitUntil\s*\(/.test(body)) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This Neon WebSocket pool is created inside a handler and never closed — each invocation leaks a socket until the connection limit is hit.',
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

/* ----------------------------------------------------------------- #44 ----- */
const drizzlePushInProdCi: Rule = {
  meta: meta({
    ruleId: 'db/drizzle-push-in-prod-ci',
    severity: 'error',
    title: '`drizzle-kit push` runs in CI',
    signal: 'a `drizzle-kit push` step in a workflow file',
    whyItBreaks:
      '`push` diffs the live database against the schema and applies whatever it infers, including destructive changes, with no migration history and no review. In CI it runs unattended on every push: a dropped column becomes permanent before anyone sees the diff, and there is no migration to replay in the environment that needs it next.',
    suggestedFix:
      'Generate and commit migrations (`drizzle-kit generate`) and apply them with `drizzle-kit migrate` (or `supabase db push`), so the change is reviewable and replayable.',
    appliesTo: [String.raw`(^|/)[^/]*\.ya?ml$`],
    signals: ['drizzle-kit push', 'drizzle-kit', 'push'],
    exampleBad: '      - run: pnpm drizzle-kit push --force',
    exampleGood: '      - run: pnpm drizzle-kit migrate',
  }),
  run(ctx) {
    const out: Array<{ line: number; message: string }> = [];
    for (let i = 0; i < ctx.lines.length; i++) {
      const line = ctx.lines[i] ?? '';
      if (!/drizzle-kit\s+push/.test(line)) continue;
      out.push({
        line: i + 1,
        message:
          '`drizzle-kit push` applies schema diffs (including destructive ones) with no migration history — use `generate` + `migrate`.',
      });
    }
    return out;
  },
};

/* ----------------------------------------------------------------- #45 ----- */
/** Buckets whose whole purpose is to be public. */
const PUBLIC_BY_DESIGN = /(avatar|public|marketing|static|logo|hero|blog|og-image|thumbnail|press)/i;

const supabaseStoragePublicBucket: Rule = {
  meta: meta({
    ruleId: 'db/supabase-storage-public-bucket-pii',
    severity: 'error',
    title: 'Supabase storage bucket holding documents is public',
    signal: '`storage.createBucket(name, { public: true })` on a bucket that is not an asset bucket',
    whyItBreaks:
      'A public bucket is served from a CDN path that needs no auth and no expiry. Licence PDFs, ID scans and signed contracts become world-readable to anyone who can guess a filename — and because the URL is unauthenticated, there is nothing to revoke after the leak.',
    suggestedFix:
      'Create it private (`public: false`) and serve documents through short-lived signed URLs (`createSignedUrl`), or a route that checks the session before streaming.',
    appliesTo: [String.raw`\.(ts|tsx|js|mjs)$`],
    signals: ['createbucket(', 'public: true'],
    exampleBad: "supabase.storage.createBucket('resident-licenses-pii', { public: true })",
    exampleGood: "supabase.storage.createBucket('resident-licenses-pii', { public: false })",
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!/(^|\.)createBucket$/.test(calleeText(node))) return;
      const opts = node.arguments[1];
      if (!opts || !ts.isObjectLiteralExpression(opts)) return;
      const isPublic = opts.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          ts.isIdentifier(p.name) &&
          p.name.text === 'public' &&
          p.initializer.kind === ts.SyntaxKind.TrueKeyword,
      );
      if (!isPublic) return;
      const name = stringLiteralText(node.arguments[0]) ?? 'this bucket';
      if (PUBLIC_BY_DESIGN.test(name)) return;
      out.push({
        line: methodCallLine(sf, node),
        message: `Bucket \`${name}\` is created public — every document in it is world-readable with no auth and no expiry.`,
      });
    });
    return out;
  },
};

/* ----------------------------------------------------------------- #46 ----- */
const nPlusOneLoopQuery: Rule = {
  meta: meta({
    ruleId: 'db/n-plus-one-loop-query',
    severity: 'warn',
    title: 'Query inside a loop (N+1)',
    signal: 'an awaited drizzle query inside a `for`/`while`/`forEach` body',
    whyItBreaks:
      'One round trip per item: 50 owners is 50 sequential queries, each paying poolbox latency plus a pooler checkout, inside a request with a hard timeout. The endpoint is fast until the list grows, then it times out for everyone — and the fix (one `inArray`) is smaller than the code it replaces.',
    suggestedFix:
      'Batch it: collect the ids and run one `where(inArray(table.id, ids))`, then map the results back in memory.',
    appliesTo: [String.raw`\.(ts|tsx|js|mjs)$`],
    signals: ['.select(', '.query(', '.execute('],
    exampleBad: 'for (const id of ownerIds) {\n  const rows = await db.select().from(users).where(eq(users.id, id));\n}',
    exampleGood: 'return db.select().from(users).where(inArray(users.id, ownerIds));',
  }),
  run(ctx) {
    if (isMigrationOrScript(ctx.path) || isScriptFile(ctx.path)) return [];
    if (/\.(test|spec)\.(ts|tsx|js)$/.test(ctx.path)) return [];
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = calleeText(node);
      if (!/(^|\.)(select|execute|query|findMany|findFirst)$/.test(callee)) return;
      // No `await` requirement: `await` attaches to the outermost call in the
      // chain (`.where(...)`), so testing the `.select()` node for one is always
      // false — the rule asks "is there a query inside a loop", which is N+1
      // whether or not the loop awaits it.
      const loop = enclosingLoop(node);
      if (!loop) return;
      // Only loops whose N is CALLER-controlled. A loop over a fixed enum set
      // (three bed types) issues three queries by design and one round trip per
      // element of a bounded set is not the N+1 this rule is about; a loop over
      // a request parameter is.
      if (!iteratesOverParameter(loop)) return;
      if (chainMethods(node).includes('limit')) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This query runs once per loop iteration (N+1) — batch the ids into a single `inArray` query.',
      });
    });
    return out;
  },
};

function isAwaitedOrThenable(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.parent;
  return cur !== undefined && (ts.isAwaitExpression(cur) || ts.isReturnStatement(cur));
}

/** True when the loop iterates a function parameter (caller-controlled length). */
function iteratesOverParameter(loop: ts.Node): boolean {
  const params = parameterNames(loop);
  if (params.size === 0) return false;

  if (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) {
    const it = loop.expression;
    if (ts.isIdentifier(it)) return params.has(it.text);
    // `for (const x of ids.slice(0, 10))` / `ids.map(...)` — still the param.
    let root: ts.Expression = it;
    for (let guard = 0; guard < 20; guard++) {
      if (ts.isCallExpression(root)) root = root.expression;
      else if (ts.isPropertyAccessExpression(root)) root = root.expression;
      else break;
    }
    return ts.isIdentifier(root) && params.has(root.text);
  }
  return false;
}

function parameterNames(node: ts.Node): Set<string> {
  const names = new Set<string>();
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur)
    ) {
      for (const p of cur.parameters) {
        if (ts.isIdentifier(p.name)) names.add(p.name.text);
      }
      break;
    }
    cur = cur.parent;
  }
  return names;
}

function enclosingLoop(node: ts.Node): ts.Node | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isWhileStatement(cur) ||
      ts.isDoStatement(cur)
    ) {
      return cur;
    }
    if (ts.isCallExpression(cur) && /(^|\.)(forEach|map|reduce)$/.test(calleeText(cur))) {
      // Only a loop if the query is inside the CALLBACK. `(await db.select(...)).map(r => r.id)`
      // is not a loop around the query — the `.map` is applied to its result, and
      // treating that as a loop reported every `.map` in the codebase.
      const insideCallback = cur.arguments.some(
        (arg) =>
          (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) &&
          arg.pos <= node.pos &&
          node.end <= arg.end,
      );
      if (insideCallback) return cur;
    }
    cur = cur.parent;
  }
  return null;
}

/* ----------------------------------------------------------------- #47 ----- */
/** Tables whose full row is not safe to hand to a client. */
const SENSITIVE_TABLE = /(user|account|resident|customer|member|person|profile|auth|session|credential|staff|operator)/i;

const selectStarSensitive: Rule = {
  meta: meta({
    ruleId: 'db/select-star-sensitive-columns',
    severity: 'error',
    title: 'Full sensitive row returned to the client',
    signal: '`.select()` with no column projection on a user-ish table, where the same function returns JSON',
    whyItBreaks:
      '`.select()` means every column — password hashes, internal ids, `clerkId`, admin flags, soft-delete markers, whatever the next migration adds. Serialising the row straight into `NextResponse.json` publishes all of it, and the leak widens automatically the day a sensitive column is added.',
    suggestedFix:
      'Project explicitly: `.select({ id: users.id, displayName: users.displayName })`, or map the row to a DTO before responding. Never send a database row as the API shape.',
    appliesTo: [String.raw`\.(ts|tsx|js|mjs)$`],
    signals: ['.select()', 'nextresponse.json', 'response.json'],
    exampleBad: 'const [user] = await getDb().select().from(users).where(eq(users.id, id));\nreturn NextResponse.json(user);',
    exampleGood: 'const [user] = await getDb().select({ id: users.id, displayName: users.displayName }).from(users);\nreturn NextResponse.json(user);',
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];

    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!/(^|\.)select$/.test(calleeText(node))) return;
      if (node.arguments.length > 0) return; // a projection is present
      // Which table? `.from(users)` in the same chain.
      const table = chainTableName(node);
      if (!table || !SENSITIVE_TABLE.test(table)) return;
      // Only a leak if something serialises it to the client from this function.
      const fn = enclosingFunction(node) ?? sf;
      if (!/NextResponse\.json|Response\.json|\bres\.json\(|\.json\(\s*user/i.test(fn.getText(sf))) return;
      out.push({
        line: methodCallLine(sf, node),
        message: `\`.select()\` returns every column of \`${table}\` and this handler serialises it to the client — project the fields instead.`,
      });
    });
    return out;
  },
};

/**
 * The table identifier from the `.from(...)` of this query's chain.
 *
 * `.from()` is an ANCESTOR of `.select()`, so this walks outward to the
 * outermost call and then looks for the `from` argument.
 */
function chainTableName(call: ts.CallExpression): string | null {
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

  let found: string | null = null;
  let expr: ts.Expression = top as ts.Expression;
  for (let guard = 0; guard < 50; guard++) {
    if (ts.isCallExpression(expr)) {
      if (calleeText(expr).endsWith('.from') || calleeText(expr) === 'from') {
        const arg = expr.arguments[0];
        if (arg && ts.isIdentifier(arg)) found = arg.text;
      }
      expr = expr.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isNonNullExpression(expr)) {
      expr = expr.expression;
      continue;
    }
    break;
  }
  return found;
}

/* ----------------------------------------------------------------- #48 ----- */
const migrationNonConcurrentIndex: Rule = {
  meta: meta({
    ruleId: 'db/migration-non-concurrent-index',
    severity: 'warn',
    title: '`CREATE INDEX` without `CONCURRENTLY` in a migration',
    signal: 'a `CREATE INDEX` in a migration that omits `CONCURRENTLY`',
    whyItBreaks:
      'A plain `CREATE INDEX` takes an ACCESS EXCLUSIVE-style write lock on the table for the whole build. On a table with real traffic that means every INSERT/UPDATE blocks — a migration that "takes 4ms" locally freezes writes for minutes in production, and the deploy that runs it looks like an outage.',
    suggestedFix:
      'Use `CREATE INDEX CONCURRENTLY IF NOT EXISTS …` outside a transaction block (Drizzle: wrap the migration so it does not run in one), and keep the plain form only for empty/new tables.',
    appliesTo: [String.raw`\.sql$`],
    signals: ['create index', 'create unique index'],
    exampleBad: 'CREATE INDEX idx_meetings_region_day ON public.aa_meetings (region, day);',
    exampleGood: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_meetings_region_day ON public.aa_meetings (region, day);',
  }),
  run(ctx) {
    if (!/migrat/i.test(ctx.path)) return [];

    // Supabase applies each migration file inside a single transaction, and
    // `CREATE INDEX CONCURRENTLY` is illegal there — the advice cannot be
    // applied, so the finding would send someone to write a statement that
    // errors. The out-of-band path (psql/`supabase db push --include-all` on a
    // session connection) is documented in the fix text instead.
    if (/(^|\/)supabase\/migrations\//.test(ctx.path)) return [];

    // Tables this migration creates itself are empty when the index is built:
    // the lock is free, the build is instant, and `CONCURRENTLY` is not even
    // allowed (Supabase and Drizzle both run a migration inside a transaction,
    // where `CREATE INDEX CONCURRENTLY` errors out). Only an index on a table
    // that already exists is a lock risk.
    const createdHere = new Set<string>();
    for (const line of ctx.lines) {
      const m = /^\s*CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[\w$]+"?\.)?"?([\w$]+)"?/i.exec(line);
      if (m && m[1]) createdHere.add(m[1].toLowerCase());
    }

    // `CREATE INDEX CONCURRENTLY` cannot run inside a transaction OR a PL/pgSQL
    // block. Supabase and Drizzle both wrap migrations, and the idiomatic
    // `DO $$ … END $$` guard is everywhere in a mature migration history — so in
    // those files the rule's advice is impossible to apply and reporting it sends
    // someone to write a statement that errors.
    const blocked = concurrentlyIllegalLines(ctx.lines);

    const out: Array<{ line: number; message: string }> = [];
    for (let i = 0; i < ctx.lines.length; i++) {
      const line = ctx.lines[i] ?? '';
      if (!/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(line)) continue;
      if (/\bCONCURRENTLY\b/i.test(line)) continue;
      if (blocked[i]) continue;
      // Which table does this index target? `ON table (cols)` possibly wrapped.
      const target = tableOfIndex(ctx.lines, i);
      if (target && createdHere.has(target)) continue;
      out.push({
        line: i + 1,
        message:
          'This index is built without `CONCURRENTLY`, so it blocks writes to the table for the whole build.',
      });
    }
    return out;
  },
};

/**
 * Lines where `CONCURRENTLY` is illegal: inside a `DO $$ … END $$;` block or
 * inside an explicit `BEGIN; … COMMIT;` transaction.
 */
function concurrentlyIllegalLines(lines: string[]): boolean[] {
  const blocked = new Array<boolean>(lines.length).fill(false);
  let inDo = false;
  let inTx = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/\bDO\s+\$/i.test(line)) inDo = true;
    else if (inDo && /^\s*END\s*\$\$/i.test(line)) {
      blocked[i] = true;
      inDo = false;
      continue;
    }
    if (/^\s*BEGIN\s*;/i.test(line)) inTx = true;
    else if (/^\s*(?:COMMIT|ROLLBACK)\s*;/i.test(line)) {
      blocked[i] = true;
      inTx = false;
      continue;
    }
    blocked[i] = inDo || inTx;
  }
  return blocked;
}

/** The table name an index statement targets, looking ahead for the `ON` clause. */
function tableOfIndex(lines: string[], index: number): string | null {
  for (let i = index; i < Math.min(index + 5, lines.length); i++) {
    const m = /\bON\s+(?:ONLY\s+)?(?:"?[\w$]+"?\.)?"?([\w$]+)"?/i.exec(lines[i] ?? '');
    if (m && m[1]) return m[1].toLowerCase();
  }
  return null;
}

export const dbDeepRules: Rule[] = [
  drizzleRawDateInSqlTemplate,
  unboundedTenantSelect,
  destructiveCascade,
  missingFkIndex,
  neonWebsocketCleanup,
  drizzlePushInProdCi,
  supabaseStoragePublicBucket,
  nPlusOneLoopQuery,
  selectStarSensitive,
  migrationNonConcurrentIndex,
];
