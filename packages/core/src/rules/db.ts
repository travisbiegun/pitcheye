/**
 * Pack 3 — `db` (7 rules).
 *
 * The failure mode this pack exists for is the one that only shows up in
 * production: a pool created per request exhausts the pooler, a `max: 1` shared
 * client serialises every query, a table with no RLS is world-readable through
 * the anon key, and `prepare: true` against a transaction pooler returns
 * "prepared statement already exists". None of these fail on a laptop.
 */
import ts from 'typescript';
import type { FileContext, Rule, RuleMeta } from '../types.js';
import {
  calleeText,
  isInsideFunction,
  lineOf,
  resolveStringConst,
  stringLiteralText,
  walk,
} from '../ast.js';
import { isMigrationOrScript, isScriptFile, lineOfNode, rulesUrl, sourceFileOf } from './_shared.js';

const PACK = 'db' as const;

function meta(m: Omit<RuleMeta, 'pack' | 'docsUrl'> & { docsUrl?: string }): RuleMeta {
  return { pack: PACK, docsUrl: m.docsUrl ?? rulesUrl(m.ruleId), ...m };
}

/* ----------------------------------------------------------------- #11 ----- */
/**
 * Connection-pool constructors. `createClient` is deliberately ABSENT: the
 * canonical `@supabase/ssr` server client is built per request BY DESIGN (it
 * holds only cookies and reuses the pooler). Counting it was this pack's single
 * biggest false positive.
 */
const CLIENT_CONSTRUCTORS = ['postgres', 'createDb', 'neon', 'createPool', 'Pool', 'Client'];

/**
 * Functions whose JOB is to build the one client — calling a constructor inside
 * them is the fix this rule recommends, not a defect. Reporting `createDb`'s own
 * body made the rule fire on the single file that documents the correct pattern.
 */
const SINGLETON_FACTORIES = [
  'createdb',
  'getdb',
  'createclient',
  'getclient',
  'getsql',
  'getsqlclient',
  'getpool',
  'createpool',
  'makedb',
  'builddb',
  'initdb',
  'withdb',
];

/** Memoisation wrappers: a callback here runs once per window, not per request. */
const MEMO_WRAPPERS = ['unstable_cache', 'cache', 'memoize', 'once', 'react.cache'];

/** Build-time metadata routes: generated at build/revalidate, never per request. */
const METADATA_ROUTES = /(^|\/)(sitemap|robots|manifest)\.(ts|js)$/;

const perRequestClient: Rule = {
  meta: meta({
    ruleId: 'db/per-request-client',
    severity: 'error',
    title: 'Database client constructed per request',
    signal: 'postgres()/createDb()/new Pool()/neon() constructed inside a request-path function',
    whyItBreaks:
      'Every request opens a new TCP connection that is never explicitly closed. Against a pooler (PgBouncer/Supabase/Neon) the slot stays checked out until it times out, so the app serves a few hundred requests and then hangs forever on connection acquisition — the classic "works locally, dies on deploy at ~200 rps" failure.',
    suggestedFix:
      'Hoist one module-level client and hand it out through a single accessor (`getDb()`), guarded with `if (!db) db = createDb()` so the module is evaluated once per process.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    exampleBad:
      `export async function GET() {
  const sql = postgres(process.env.DATABASE_URL!);
}`,
    exampleGood:
      `const sql = postgres(process.env.DATABASE_URL!); // module scope, one pool
let db;
export function getDb() {
  if (!db) db = drizzle(sql);
  return db;
}`,
    signals: ['postgres(', 'new pool', 'createdb(', 'neon(', 'createpool('],
  }),
  run(ctx) {
    // A script, migration or test owns its process: creating a client there is
    // correct, and the only thing "hoist it to module scope" would achieve is a
    // lint-shaped complaint about code that runs once and exits.
    if (isMigrationOrScript(ctx.path) || isScriptFile(ctx.path)) return [];
    if (/\.(test|spec)\.(ts|tsx|js|mjs)$/.test(ctx.path) || /(^|\/)(e2e|tests?|__tests__)\//.test(ctx.path)) {
      return [];
    }
    if (METADATA_ROUTES.test(ctx.path)) return [];

    const sf = sourceFileOf(ctx);
    // The rule is about REQUEST paths. A `getStatic*` helper that builds a
    // caller for ISR, a cache callback, or a build-time script is not one, and
    // conflating them is how a security rule gets muted repo-wide.
    if (!isRequestPath(ctx, sf)) return [];

    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
      const name = calleeName(node);
      if (!name || !CLIENT_CONSTRUCTORS.includes(name)) return;
      if (!isInsideFunction(node)) return; // module scope = the correct shape
      if (isMemoisedOrSingleton(node)) return;
      out.push({
        line: lineOfNode(sf, node),
        message: `\`${name}()\` is constructed inside a request-path function — every request leaks a pooled connection.`,
      });
    });
    return out;
  },
};

/** App router page/route/layout, pages router, server action, or tRPC router. */
function isRequestPath(ctx: FileContext, sf: ts.SourceFile): boolean {
  if (/(^|\/)app\/(?:.*\/)?(?:page|layout|template|route)\.(tsx?|jsx?)$/.test(ctx.path)) return true;
  if (/(^|\/)pages\/(?:api\/)?[^/]+\.(tsx?|jsx?)$/.test(ctx.path)) return true;
  if (/^\s*['"]use server['"]/.test(ctx.text)) return true;
  if (/\b(router|createTRPCRouter)\s*\(/.test(ctx.text) && /\bProcedure\b/.test(ctx.text)) return true;
  // An exported HTTP handler makes the module a request path whatever the folder.
  return sf.statements.some((stmt) => exportedHttpHandlerName(stmt) !== null);
}

function exportedHttpHandlerName(stmt: ts.Statement): string | null {
  const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
  const exported = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  if (!exported) return null;
  const verbs = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
  if (ts.isFunctionDeclaration(stmt) && stmt.name && verbs.includes(stmt.name.text)) return stmt.name.text;
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && verbs.includes(decl.name.text)) return decl.name.text;
    }
  }
  return null;
}

/** Inside a memo wrapper, a singleton factory, or an `if (!db)` lazy guard. */
function isMemoisedOrSingleton(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isCallExpression(cur)) {
      const callee = calleeText(cur);
      const last = (callee.split('.').pop() ?? callee).toLowerCase();
      if (MEMO_WRAPPERS.includes(last) || MEMO_WRAPPERS.includes(callee.toLowerCase())) return true;
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      if (SINGLETON_FACTORIES.includes(cur.name.text.toLowerCase())) return true;
      if (/static/i.test(cur.name.text)) return true; // getStaticTRPC and friends
    }
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (SINGLETON_FACTORIES.includes(cur.name.text.toLowerCase())) return true;
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (SINGLETON_FACTORIES.includes(cur.name.text.toLowerCase())) return true;
    }
    // `if (!prodDb) { prodDb = ... }` — the lazy singleton idiom.
    if (ts.isIfStatement(cur)) {
      const text = cur.expression.getText();
      if (/^!\s*[A-Za-z_$][\w$]*$/.test(text.trim())) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function calleeName(node: ts.CallExpression | ts.NewExpression): string | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) return expr.name.text;
  return null;
}

/* ----------------------------------------------------------------- #12 ----- */
const sharedClientMaxOne: Rule = {
  meta: meta({
    ruleId: 'db/shared-client-max-one',
    severity: 'error',
    title: 'Shared client configured with `max: 1`',
    signal: 'a module-level postgres()/Pool with `max: 1` outside migrations and scripts',
    whyItBreaks:
      'postgres.js DESTROYS a connection when a query rejects, so with a ceiling of one the next query waits for a connection that will never come back — the process hangs with no error. Even without a rejection it serialises every query in the app behind a single socket.',
    suggestedFix:
      'Set `max` to a real concurrency budget (typically 5–10 per instance) and keep a single module-level client.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    exampleBad:
      `const client = postgres(url, { max: 1 });`,
    exampleGood:
      `const client = postgres(url, { max: 10, prepare: false });`,
    signals: ['max:'],
  }),
  run(ctx) {
    if (isMigrationOrScript(ctx.path) || isScriptFile(ctx.path)) return [];
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
      const name = calleeName(node);
      if (!name || !['postgres', 'Pool', 'Client', 'createPool'].includes(name)) return;
      const opts = node.arguments?.find((a) => ts.isObjectLiteralExpression(a));
      if (!opts || !ts.isObjectLiteralExpression(opts)) return;
      for (const prop of opts.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        if (!ts.isIdentifier(prop.name) || prop.name.text !== 'max') continue;
        const value = numericLiteralValue(prop.initializer);
        if (value !== 1) continue;
        out.push({
          line: lineOfNode(sf, prop),
          message:
            '`max: 1` on a shared client: postgres.js destroys a connection after a rejected query, so the next query waits forever.',
        });
      }
    });
    return out;
  },
};

function numericLiteralValue(node: ts.Expression): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  return null;
}

/* ---------------------------------------------------------- #13 / #14 ----- */

type SqlStatement = { text: string; line: number };

/**
 * Split a SQL file into statements, keeping each one's 1-based start line.
 *
 * Deliberately small: strip `--` and block comments, then split on `;` at
 * parenthesis depth 0. That is enough to answer "does this file create a table
 * without enabling RLS" without pulling a SQL parser (and without pretending to
 * be one).
 */
export function splitSqlStatements(text: string): SqlStatement[] {
  const lines = text.split('\n');
  const out: SqlStatement[] = [];
  let buf = '';
  let depth = 0;
  let startLine = 1;
  let started = false;
  let inSingle = false;
  let inDouble = false;

  const pushIfMeaningful = (raw: string, line: number): void => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    out.push({ text: trimmed, line });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? '';
    // Remove comments but keep the code before them.
    const code = stripSqlLineComment(rawLine);
    if (!started && code.trim().length > 0) {
      started = true;
      startLine = i + 1;
    }
    for (const ch of code) {
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
      }
    }
    buf += `${code}\n`;
    if (!inSingle && !inDouble && depth === 0 && code.includes(';')) {
      // Split every statement on this line.
      const parts = buf.split(';');
      for (let p = 0; p < parts.length; p++) {
        const isLast = p === parts.length - 1;
        if (isLast) {
          buf = parts[p] ?? '';
          if (buf.trim().length > 0) {
            started = true;
            startLine = i + 1;
          } else {
            started = false;
          }
          break;
        }
        pushIfMeaningful(parts[p] ?? '', startLine);
        started = false;
      }
      if (!started) buf = buf.trim().length > 0 ? buf : '';
    }
  }
  pushIfMeaningful(buf, startLine);
  return out;
}

function stripSqlLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '-' && line[i + 1] === '-') return line.slice(0, i);
  }
  return line;
}

const CREATE_TABLE_RE =
  /^CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w$]+"?)\.("?[\w$]+"?)/i;

function unquoteIdent(raw: string): string {
  return raw.replace(/^"|"$/g, '');
}

const supabaseRlsMissing: Rule = {
  meta: meta({
    ruleId: 'db/supabase-rls-missing',
    severity: 'error',
    title: 'Table created in `public` with no RLS',
    signal: 'CREATE TABLE public.<name> with no ENABLE ROW LEVEL SECURITY and no policy for that table in the file',
    whyItBreaks:
      'Supabase exposes every `public` table through PostgREST. Without RLS the anon key — which is shipped to the browser by design — can SELECT, INSERT, UPDATE and DELETE every row of it. This is a full data breach with a public credential.',
    suggestedFix:
      'Add `ALTER TABLE public.<name> ENABLE ROW LEVEL SECURITY;` immediately after the CREATE TABLE, plus the policies that should allow access.',
    appliesTo: [String.raw`\.sql$`],
    exampleBad:
      `CREATE TABLE public.applications (id uuid PRIMARY KEY);`,
    exampleGood:
      `CREATE TABLE public.applications (id uuid PRIMARY KEY);
ALTER TABLE public.applications ENABLE ROW LEVEL SECURITY;`,
    signals: ['create table'],
  }),
  run(ctx) {
    const statements = splitSqlStatements(ctx.text);
    const out: Array<{ line: number; message: string }> = [];
    for (const stmt of statements) {
      const m = CREATE_TABLE_RE.exec(stmt.text);
      if (!m || !m[1] || !m[2]) continue;
      const schema = unquoteIdent(m[1]).toLowerCase();
      const table = unquoteIdent(m[2]).toLowerCase();
      if (schema !== 'public') continue; // other schemas are not exposed by PostgREST

      const enableRe = new RegExp(
        `ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(?:"?${schema}"?)\\.(?:"?${table}"?)\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`,
        'i',
      );
      const policyRe = new RegExp(`CREATE\\s+POLICY[\\s\\S]*?ON\\s+(?:"?${schema}"?)\\.(?:"?${table}"?)`, 'i');
      const enabled = statements.some((s) => enableRe.test(s.text));
      const hasPolicy = statements.some((s) => policyRe.test(s.text));
      if (enabled || hasPolicy) continue;
      out.push({
        line: stmt.line,
        message: `\`public.${table}\` is created with row level security off — the anon key can read and write every row.`,
      });
    }
    return out;
  },
};

const rlsPermissiveUsingTrue: Rule = {
  meta: meta({
    ruleId: 'db/rls-permissive-using-true',
    severity: 'warn',
    title: 'RLS policy is `USING (true)`',
    signal: 'CREATE POLICY with FOR INSERT/UPDATE/DELETE/ALL and USING (true) or WITH CHECK (true)',
    whyItBreaks:
      '`USING (true)` is RLS switched on in name only: any authenticated (or anonymous, for SELECT grants) caller matches every row. It is usually added to silence a "new row violates row-level security policy" error, which means the write path is now open to the whole tenant population.',
    suggestedFix:
      'Scope the predicate to the owner, e.g. `USING (auth.uid()::text = user_id)` and the same expression for `WITH CHECK`.',
    appliesTo: [String.raw`\.sql$`],
    exampleBad:
      `CREATE POLICY "p" ON public.invoices FOR UPDATE USING (true);`,
    exampleGood:
      `CREATE POLICY "p" ON public.invoices FOR UPDATE USING (auth.uid()::text = owner_id);`,
    signals: ['create policy'],
  }),
  run(ctx) {
    const statements = splitSqlStatements(ctx.text);
    const out: Array<{ line: number; message: string }> = [];
    for (const stmt of statements) {
      if (!/^CREATE\s+POLICY/i.test(stmt.text)) continue;
      const forMatch = /\bFOR\s+(INSERT|UPDATE|DELETE|ALL)\b/i.exec(stmt.text);
      const writePolicy = forMatch !== null;
      const permissive = /\b(?:USING|WITH\s+CHECK)\s*\(\s*true\s*\)/i.test(stmt.text);
      if (!writePolicy || !permissive) continue;
      if (!isClientFacingPolicy(stmt.text)) continue;
      // Report the first permissive clause's line, not the CREATE POLICY line:
      // that is the expression an operator has to replace.
      const clauseLine = firstClauseLine(ctx.lines, stmt.line, /\b(?:USING|WITH\s+CHECK)\s*\(\s*true\s*\)/i);
      out.push({
        line: clauseLine ?? stmt.line,
        message: `This policy allows \`${forMatch?.[1]?.toUpperCase()}\` on every row (\`true\`) — row level security is effectively disabled.`,
      });
    }
    return out;
  },
};

/**
 * Roles that can reach PostgREST, i.e. the ones a permissive predicate actually
 * exposes. `postgres` / `service_role` / `supabase_admin` bypass RLS by design
 * and are never handed to a browser, so `FOR ALL TO postgres USING (true)` — the
 * standard owner-access policy Supabase's own docs generate — is not exposure
 * and must not be reported.
 */
const NON_CLIENT_ROLES = new Set([
  'postgres',
  'service_role',
  'supabase_admin',
  'supabase_auth_admin',
  'dashboard_user',
  'owner',
]);

function isClientFacingPolicy(statement: string): boolean {
  const m = /\bTO\s+([^\n]+)/i.exec(statement);
  if (!m || !m[1]) return true; // no TO clause → PUBLIC → exposed
  const roles = m[1]
    .split(',')
    .map((r) => unquoteIdent(r.trim().split(/\s+/)[0] ?? '').toLowerCase())
    .filter((r) => r.length > 0);
  if (roles.includes('public')) return true;
  return roles.some((r) => !NON_CLIENT_ROLES.has(r));
}

/** Scan forward from a statement's start line for the first line matching `re`. */
function firstClauseLine(lines: string[], fromLine: number, re: RegExp): number | null {
  for (let i = fromLine - 1; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    if (re.test(stripSqlLineComment(raw))) return i + 1;
    if (i > fromLine - 1 && /^\s*(?:CREATE|ALTER)\s/i.test(raw)) break;
  }
  return null;
}

/* ----------------------------------------------------------------- #15 ----- */
const POOLER_PATTERNS = ['-pooler.', 'pooler.supabase.com', 'pooler.neon.tech', ':6543', 'pgbouncer'];

const neonPoolerInMigrations: Rule = {
  meta: meta({
    ruleId: 'db/neon-pooler-in-migrations',
    severity: 'error',
    title: 'Pooler URL used for migrations',
    signal: 'a pooled connection string in drizzle.config / migrations / seed scripts',
    whyItBreaks:
      'Migrations need session-level features (advisory locks, DDL in an explicit transaction, prepared statements) that a transaction pooler does not preserve. Against PgBouncer/Neon pooler you get intermittent DDL failures, half-applied migrations, and lock timeouts that are impossible to reproduce against a direct connection.',
    suggestedFix:
      'Use the DIRECT (unpooled) connection string for drizzle-kit and scripts — on Neon `DATABASE_URL_UNPOOLED`, on Supabase the `db.<ref>.supabase.co:5432` host.',
    exampleBad:
      `dbCredentials: { url: 'postgresql://…-pooler.us-east-2.aws.neon.tech/neondb' }`,
    exampleGood:
      `dbCredentials: { url: process.env.DATABASE_URL_UNPOOLED! }`,
    signals: ['-pooler', 'pooler.', ':6543', 'pgbouncer'],
    appliesTo: [String.raw`(drizzle\.config\.|drizzle-kit|(^|/)(migrations?|drizzle|scripts?|seed)/|(^|/)(seed|migrate)[^/]*\.(ts|js|sql)$)`],
  }),
  run(ctx) {
    const out: Array<{ line: number; message: string }> = [];
    for (let i = 0; i < ctx.lines.length; i++) {
      const line = ctx.lines[i] ?? '';
      if (line.trimStart().startsWith('--') || line.trimStart().startsWith('//')) continue;
      const hit = POOLER_PATTERNS.find((p) => line.includes(p));
      if (!hit) continue;
      out.push({
        line: i + 1,
        message: `A pooled connection string (\`${hit}\`) is used in a migration/script path — DDL over a transaction pooler fails intermittently.`,
      });
    }
    return out;
  },
};

/* ----------------------------------------------------------------- #16 ----- */
const postgresJsPrepareWithPooler: Rule = {
  meta: meta({
    ruleId: 'db/postgres-js-prepare-true-with-pooler',
    severity: 'error',
    title: 'postgres.js against a pooler without `prepare: false`',
    signal: 'postgres(<pooler url>, opts) where opts does not set prepare: false',
    whyItBreaks:
      'postgres.js prepares statements by default. A transaction pooler multiplexes backends, so a prepared statement created on one connection is missing on the next — you get `prepared statement "s1" already exists` or `does not exist` under load, and only under load.',
    suggestedFix:
      'Pass `{ prepare: false }` in the postgres.js options whenever the connection string is pooled.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    exampleBad:
      `const client = postgres('postgresql://…pooler.supabase.com:6543/postgres', { max: 10 });`,
    exampleGood:
      `const client = postgres('postgresql://…pooler.supabase.com:6543/postgres', { max: 10, prepare: false });`,
    signals: ['postgres('],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
      const name = calleeName(node);
      if (name !== 'postgres') return;
      const args = node.arguments ?? [];
      const urlArg = args[0];
      if (!urlArg) return;
      const urlText = resolveConnectionString(sf, urlArg);
      if (!urlText) return;
      const isPooler = POOLER_PATTERNS.some((p) => urlText.includes(p));
      if (!isPooler) return;

      const opts = args.find((a, idx) => idx > 0 && ts.isObjectLiteralExpression(a));
      const prepares = opts !== undefined && ts.isObjectLiteralExpression(opts)
        ? objectHasPrepareFalse(opts)
        : false;
      if (prepares) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          'This postgres.js client points at a pooler but does not set `prepare: false` — prepared statements leak across pooled backends.',
      });
    });
    return out;
  },
};

/** Literal, template, or same-file const identifier → the connection string. */
function resolveConnectionString(sf: ts.SourceFile, node: ts.Expression): string | null {
  const direct = stringLiteralText(node);
  if (direct !== null) return direct;
  let expr: ts.Expression = node;
  // `process.env.DATABASE_URL!` → not knowable statically.
  while (ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isIdentifier(expr)) return resolveStringConst(sf, expr.text);
  return null;
}

function objectHasPrepareFalse(obj: ts.ObjectLiteralExpression): boolean {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (!ts.isIdentifier(prop.name) || prop.name.text !== 'prepare') continue;
    if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) return true;
  }
  return false;
}

/* ----------------------------------------------------------------- #17 ----- */
const neonHttpMultiStatementTx: Rule = {
  meta: meta({
    ruleId: 'db/neon-http-multi-statement-tx',
    severity: 'error',
    title: '`db.transaction()` on the Neon HTTP driver',
    signal: "drizzle-orm/neon-http imported and `.transaction()` called",
    whyItBreaks:
      'The Neon HTTP driver sends one statement per request and cannot hold a session, so `transaction()` cannot actually begin/commit across statements. Statements run outside the transaction and a failure mid-way leaves half-written data — atomically broken money paths.',
    suggestedFix:
      'Use `drizzle-orm/neon-serverless` with a `Pool` (the WebSocket driver) wherever you need transactions, or send the whole unit as one SQL statement.',
    appliesTo: [String.raw`\.(ts|tsx|js|jsx|mjs|cjs)$`],
    exampleBad:
      `const db = drizzle(neon(url));
await db.transaction(async (tx) => { … });`,
    exampleGood:
      `const db = drizzle(new Pool({ connectionString: url })); // drizzle-orm/neon-serverless
await db.transaction(async (tx) => { … });`,
    signals: ['neon-http'],
  }),
  run(ctx) {
    const sf = sourceFileOf(ctx);
    const usesHttpDriver = sf.statements.some((stmt) => {
      if (!ts.isImportDeclaration(stmt)) return false;
      const spec = stmt.moduleSpecifier;
      return ts.isStringLiteral(spec) && spec.text.startsWith('drizzle-orm/neon-http');
    });
    if (!usesHttpDriver) return [];
    const out: Array<{ line: number; message: string }> = [];
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (!calleeText(node).endsWith('.transaction')) return;
      out.push({
        line: lineOfNode(sf, node),
        message:
          '`transaction()` cannot span statements on the Neon HTTP driver — the writes are not atomic.',
      });
    });
    return out;
  },
};

export const dbRules: Rule[] = [
  perRequestClient,
  sharedClientMaxOne,
  supabaseRlsMissing,
  rlsPermissiveUsingTrue,
  neonPoolerInMigrations,
  postgresJsPrepareWithPooler,
  neonHttpMultiStatementTx,
];

export type { FileContext };
void isMigrationOrScript;
