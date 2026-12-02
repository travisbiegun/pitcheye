/**
 * The public contract every PitchEye surface shares.
 *
 * A finding is deliberately richer than a lint message: a coding agent has to
 * be able to repair the defect in ONE turn without reading this repo's docs, so
 * every finding carries the failure mode (`whyItBreaks`) and a concrete edit
 * (`suggestedFix`) alongside the location.
 */

export type Severity = 'error' | 'warn' | 'info';

export type PackId =
  | 'clerk'
  | 'supabase-auth'
  | 'db'
  | 'vercel'
  | 'webhooks'
  | 'inngest'
  | 'expo'
  | 'db-deep'
  | 'nextjs-deep'
  | 'integrations';

/** The agent-first output contract (identical for CLI, MCP and GitHub Check). */
export type Finding = {
  ruleId: string;
  pack: PackId;
  severity: Severity;
  /** Repo-relative POSIX path. */
  file: string;
  /** 1-based. */
  line: number;
  message: string;
  whyItBreaks: string;
  suggestedFix: string;
  docsUrl: string;
};

export type RuleMeta = {
  ruleId: string;
  pack: PackId;
  severity: Severity;
  title: string;
  /** The concrete production failure this rule prevents. */
  whyItBreaks: string;
  suggestedFix: string;
  docsUrl: string;
  /** One-line description of the syntactic/config signal, for `explain_rule`. */
  signal: string;
  /**
   * Path regexes this rule may run on. Empty/undefined = every file.
   * A false-positive filter, not documentation: a SQL rule must never run on a
   * .tsx, and a route rule has no business inside a migration.
   */
  appliesTo?: string[];
  /**
   * A minimal bad/good pair for `explain_rule`. An agent that has never seen
   * this rule should be able to repair a finding from the pair alone.
   */
  exampleBad?: string;
  exampleGood?: string;
  /**
   * Cheap pre-filters: lowercase substrings of the RAW file text.
   *
   * If none of the applicable rules' signals appears in a file, the engine
   * skips it WITHOUT parsing it — that is most of the speed. A wrong signal
   * silently disables a rule, which is why every signal is covered by a
   * positive fixture: a typo fails the fixture suite immediately.
   */
  signals?: string[];
  /**
   * Extra suppression tokens so the inline annotation can read naturally
   * (`pitcheye-allow: public-mutation`) instead of naming a namespaced id.
   */
  aliases?: string[];
};

export type FindingDraft = {
  line: number;
  message: string;
  /** Overrides the rule-level fix when the finding needs a specific instruction. */
  suggestedFix?: string;
};

/** Everything a rule may read. No I/O happens inside a rule. */
export type FileContext = {
  /** Repo-relative POSIX path, e.g. `apps/web/src/app/api/x/route.ts`. */
  path: string;
  /** Raw file contents (never truncated — rules need whole-file context). */
  text: string;
  /** `text.split('\n')` — 0-based array, so line N is `lines[N - 1]`. */
  lines: string[];
  extension: string;
  /** Filename only, e.g. `middleware.ts`. */
  basename: string;
  /** Directory segments of `path`, repo-relative. */
  dirs: string[];
  /** Repo-wide facts a cross-file rule needs (computed once per run). */
  repo: RepoFacts;
};

/**
 * Repo-level signals, computed once and shared by every rule.
 *
 * Cross-file rules (Clerk middleware vs webhook routes, Supabase session
 * refresh) cannot be answered from a single file, and re-deriving these per
 * rule would make a monorepo scan quadratic.
 */
export type RepoFacts = {
  /** All scanned files, repo-relative POSIX paths. */
  files: string[];
  /** Lower-cased dependency names from every package.json in the repo. */
  dependencies: Set<string>;
  /** Highest Next.js major version declared anywhere, or null. */
  nextMajor: number | null;
  /** Highest @clerk/nextjs major version declared anywhere, or null. */
  clerkMajor: number | null;
  /** True when any file imports `@supabase/ssr`. */
  usesSupabaseSsr: boolean;
  /** True when any app-router webhook/uploadthing/inngest route exists. */
  hasProtectedApiRoutes: boolean;
  /** True when a `middleware.ts`/`proxy.ts` exists anywhere. */
  hasMiddleware: boolean;
};

export type Rule = {
  meta: RuleMeta;
  /**
   * Pure function: file in, findings out. Deterministic — no clock, no
   * randomness, no network, no filesystem reads.
   */
  run(ctx: FileContext): FindingDraft[];
};

export type ScanOptions = {
  /** Restrict to these packs. Empty/undefined = every registered pack. */
  packs?: PackId[];
  /** Only analyse these repo-relative paths (used by `--changed-only`). */
  onlyFiles?: string[];
};

export type ScanResult = {
  root: string;
  filesScanned: number;
  findings: Finding[];
  summary: {
    error: number;
    warn: number;
    info: number;
    total: number;
    /** True when at least one `error` finding exists (the CLI exit-code rule). */
    failed: boolean;
  };
  durationMs: number;
};

export type PendingRule = Rule;
