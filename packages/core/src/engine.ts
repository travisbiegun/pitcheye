/**
 * The scan engine: file discovery, repo-wide facts, rule dispatch, sorting.
 *
 * Performance contract: a 300-file repo must scan in well under a second. Two
 * decisions buy that:
 *   - `ts.createSourceFile` per file instead of a `Program` (no type checking,
 *     no module graph, ~1ms/file).
 *   - Repo facts are computed ONCE from cheap string scans, not re-derived per
 *     rule (a 17-rule sweep over N files must stay O(N), not O(N × rules × N)).
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, sep, basename, extname } from 'node:path';
import type {
  FileContext,
  Finding,
  FindingDraft,
  PackId,
  RepoFacts,
  Rule,
  ScanResult,
  Severity,
} from './types.js';
import { rulesForPacks } from './registry.js';

const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.sql',
  '.json',
  // CI workflows: `db/drizzle-push-in-prod-ci` reads them, and discovery is the
  // only place that decides a file exists at all.
  '.yml',
  '.yaml',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.turbo',
  '.vercel',
  'dist',
  'build',
  'out',
  'coverage',
  '.expo',
  '.output',
  'vendor',
  '.pnpm-store',
  'tmp',
  'cdk.out',
]);

const MAX_FILE_BYTES = 1_500_000;

export type DiscoverOptions = {
  /** Additional repo-relative paths to skip (e.g. the tool's own fixtures). */
  ignore?: string[];
};

/** Repo-relative POSIX paths of every scannable file under `root`. */
export async function discoverFiles(root: string, opts: DiscoverOptions = {}): Promise<string[]> {
  const ignore = new Set(opts.ignore ?? []);
  const out: string[] = [];

  const walkDir = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip, never crash the whole scan
    }
    // Sort for deterministic output — readdir order is filesystem-dependent.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = toPosix(relative(root, abs));
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        // Hidden directories (`.hermes`, `.claude`, `.idea`, `.next`) hold
        // scratch probes and tool state, never app code. Scanning them is how a
        // gate reports 100 "findings" nobody will ever fix.
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        if (ignore.has(rel)) continue;
        await walkDir(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SCANNED_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
      if (ignore.has(rel)) continue;
      out.push(rel);
    }
  };

  await walkDir(root);
  return out;
}

export function toPosix(p: string): string {
  return p.split(sep).join('/');
}

const DEP_LOOKUP = [
  '@clerk/nextjs',
  '@clerk/backend',
  '@supabase/ssr',
  '@supabase/auth-helpers-nextjs',
  '@supabase/supabase-js',
  '@neondatabase/serverless',
  'postgres',
  'pg',
];

/**
 * Repo-wide facts, derived from cheap string scans.
 *
 * A "does this repo use X" question must be answerable without building a
 * module graph, so this reads every package.json and greps raw text for the
 * handful of imports the cross-file rules care about.
 */
export async function computeRepoFacts(root: string, files: string[]): Promise<RepoFacts> {
  const dependencies = new Set<string>();
  let nextMajor: number | null = null;
  let clerkMajor: number | null = null;
  let usesSupabaseSsr = false;

  for (const rel of files) {
    if (basename(rel) !== 'package.json') continue;
    const abs = join(root, rel);
    // Size-guard BEFORE reading: a hostile or generated 2 GB package.json must
    // not be loaded into memory just to answer "is next installed".
    try {
      if ((await stat(abs)).size > MAX_FILE_BYTES) continue;
    } catch {
      continue;
    }
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(await readFile(abs, 'utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const block = pkg[field];
      if (!block || typeof block !== 'object') continue;
      for (const [name, range] of Object.entries(block as Record<string, unknown>)) {
        dependencies.add(name);
        if (typeof range !== 'string') continue;
        const major = majorOf(range);
        if (major === null) continue;
        if (name === 'next') nextMajor = Math.max(nextMajor ?? 0, major);
        if (name === '@clerk/nextjs') clerkMajor = Math.max(clerkMajor ?? 0, major);
      }
    }
  }

  for (const name of DEP_LOOKUP) {
    if (dependencies.has(name)) dependencies.add(name);
  }

  let hasProtectedApiRoutes = false;
  let hasMiddleware = false;
  for (const rel of files) {
    const b = basename(rel);
    if (b === 'middleware.ts' || b === 'middleware.js' || b === 'proxy.ts') hasMiddleware = true;
    if (
      /(^|\/)app\/api\/.+\/route\.(ts|js)$/.test(rel) ||
      /(^|\/)pages\/api\//.test(rel)
    ) {
      hasProtectedApiRoutes = true;
    }
  }

  // One pass for the Supabase SSR import signal.
  for (const rel of files) {
    if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(rel)) continue;
    const abs = join(root, rel);
    try {
      if ((await stat(abs)).size > MAX_FILE_BYTES) continue;
    } catch {
      continue;
    }
    let text: string;
    try {
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('@supabase/ssr')) {
      usesSupabaseSsr = true;
      break;
    }
  }

  return {
    files,
    dependencies,
    nextMajor,
    clerkMajor,
    usesSupabaseSsr,
    hasProtectedApiRoutes,
    hasMiddleware,
  };
}

/** `^15.1.0` / `~14.2.3` / `15.0.0` / `>=15` → 15 */
function majorOf(range: string): number | null {
  const m = /(\d+)/.exec(range.replace(/^[^\d]*/, ''));
  return m && m[1] !== undefined ? Number.parseInt(m[1], 10) : null;
}

export type ScanInput = {
  root: string;
  packs?: PackId[];
  /** Repo-relative paths only; everything else is skipped. */
  onlyFiles?: string[];
  ignore?: string[];
};

/** Scan a repo. Read-only: this function never writes to the target. */
export async function scan(input: ScanInput): Promise<ScanResult> {
  const started = Date.now();
  const rules = rulesForPacks(input.packs);
  const allFiles = await discoverFiles(input.root, { ignore: input.ignore });
  const repo = await computeRepoFacts(input.root, allFiles);

  const only = input.onlyFiles ? new Set(input.onlyFiles) : null;
  const targets = only ? allFiles.filter((f) => only.has(f)) : allFiles;

  const findings: Finding[] = [];
  for (const rel of targets) {
    const abs = join(input.root, rel);
    let text: string;
    try {
      const info = await stat(abs);
      if (info.size > MAX_FILE_BYTES) continue;
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }
    // Skip minified/generated blobs: they produce noise, not signal.
    if (isProbablyGenerated(rel, text)) continue;

    const ctx = makeContext(rel, text, repo);
    const applicable = rules.filter((rule) => ruleApplies(rule, ctx));
    // Signal gate: if no rule that could run on this path has its trigger token
    // in the raw text, nothing below can fire — skip the parse entirely.
    if (!applicable.some((rule) => hasSignal(rule, text))) continue;

    for (const rule of applicable) {
      let drafts: FindingDraft[];
      // (drafts is always assigned below; the catch keeps a throwing rule from
      // taking down the other 16 verdicts on this commit.)
      try {
        drafts = rule.run(ctx);
      } catch (err) {
        // A rule that throws must not take the run down: an agent still needs
        // the other 16 rules' verdict on this commit.
        drafts = [];
        process.emitWarning(
          `pitcheye: rule ${rule.meta.ruleId} failed on ${rel}: ${(err as Error).message}`,
        );
      }
      for (const draft of drafts) {
        if (isSuppressed(ctx, rule, draft.line)) continue;
        findings.push({
          ruleId: rule.meta.ruleId,
          pack: rule.meta.pack,
          severity: rule.meta.severity,
          file: rel,
          line: draft.line,
          message: draft.message,
          whyItBreaks: rule.meta.whyItBreaks,
          suggestedFix: draft.suggestedFix ?? rule.meta.suggestedFix,
          docsUrl: rule.meta.docsUrl,
        });
      }
    }
  }

  findings.sort(compareFindings);
  const summary = summarize(findings);
  return {
    root: input.root,
    filesScanned: targets.length,
    findings,
    summary,
    durationMs: Date.now() - started,
  };
}

export function compareFindings(a: Finding, b: Finding): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
  return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
}

export function summarize(findings: Finding[]): ScanResult['summary'] {
  const counts: Record<Severity, number> = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    error: counts.error,
    warn: counts.warn,
    info: counts.info,
    total: findings.length,
    failed: counts.error > 0,
  };
}

/** Files that are machine-written: skip rather than report, by design. */
function isProbablyGenerated(rel: string, text: string): boolean {
  if (/\.min\.(js|css)$/.test(rel)) return true;
  if (/\.d\.ts$/.test(rel)) return true;
  const head = text.slice(0, 400);
  return /@generated|auto-generated|DO NOT EDIT/i.test(head);
}

/**
 * Rule applicability from the path alone.
 *
 * A SQL rule must not parse a .tsx, and a route rule must not fire on a file
 * that cannot be a route — this is the cheapest false-positive filter there is.
 */
function ruleApplies(rule: Rule, ctx: FileContext): boolean {
  const patterns = rule.meta.appliesTo;
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((re) => new RegExp(re).test(ctx.path));
}

/**
 * True when the rule's raw-text signal is present (or it declares none, meaning
 * it must always run and will force a parse).
 */
function hasSignal(rule: Rule, text: string): boolean {
  const signals = rule.meta.signals;
  if (!signals || signals.length === 0) return true;
  const lower = text.toLowerCase();
  return signals.some((sig) => lower.includes(sig));
}

export function makeContext(rel: string, text: string, repo: RepoFacts): FileContext {
  const segments = rel.split('/');
  return {
    path: rel,
    text,
    lines: text.split('\n'),
    extension: extname(rel).toLowerCase(),
    basename: segments[segments.length - 1] ?? rel,
    dirs: segments.slice(0, -1),
    repo,
  };
}

/**
 * Honour inline suppressions: `// pitcheye-allow: <ruleId>` (or the bare pack
 * name) on the finding's line, the line above, or the file's first 5 lines.
 *
 * Same-line-above is included because the natural place to write it is the
 * comment above the offending call.
 */
export function isSuppressed(ctx: FileContext, rule: Rule, line: number): boolean {
  const needles = [
    `pitcheye-allow: ${rule.meta.ruleId}`,
    `pitcheye-allow: ${rule.meta.pack}`,
    ...(rule.meta.aliases ?? []).map((a) => `pitcheye-allow: ${a}`),
  ];
  const candidates = [line, line - 1].filter((n) => n >= 1);
  for (const n of candidates) {
    const text = ctx.lines[n - 1] ?? '';
    if (needles.some((needle) => text.includes(needle))) return true;
  }
  // File-level opt-out in the header banner.
  for (let i = 0; i < Math.min(5, ctx.lines.length); i++) {
    const text = ctx.lines[i] ?? '';
    if (text.includes(`pitcheye-allow-file: ${rule.meta.pack}`)) return true;
    if (text.includes('pitcheye-allow-file: all')) return true;
  }
  return false;
}

export function fileExists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}
