/**
 * `@pitcheye/mcp` — the agent surface.
 *
 * Four tools, one engine. Nothing here re-implements a rule: every tool is a
 * thin, typed projection of `@pitcheye/core`, which is what keeps the CLI, the
 * GitHub Check and this server from drifting apart.
 *
 * The tool layer is exported as plain functions (`checkRepo`, `checkDiff`,
 * `explainRule`, `verifyFix`) so it can be unit-tested without a transport —
 * the stdio server below is the only part that needs a live client.
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  allRules,
  ruleById,
  scan,
  catalog,
  type Finding,
  type PackId,
  type ScanResult,
} from '@pitcheye/core';

/* ---------------------------------------------------------------- helpers -- */

export type ToolResult<T> = {
  /** MCP `content` payloads, already JSON-encoded for the agent. */
  content: Array<{ type: 'text'; text: string }>;
  /** Also returned structurally, so tests and future typed clients need no parse. */
  data: T;
  isError?: boolean;
};

function ok<T>(data: T): ToolResult<T> {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], data };
}

function fail(message: string): ToolResult<{ error: string }> {
  const data = { error: message };
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], data, isError: true };
}

/**
 * Where a scan is allowed to look.
 *
 * An MCP client is a language model. `path` is untrusted input, and "scan /etc"
 * or "../../" would let a prompt injection read files outside the workspace
 * (audit PE-PUB-006). The allow-list is the process working directory unless
 * `PITCHEYE_ALLOWED_ROOTS` overrides it (comma-separated), and every path is
 * resolved through `realpath` FIRST so a symlink cannot escape the root.
 */
export function allowedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.PITCHEYE_ALLOWED_ROOTS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const roots = configured.length > 0 ? configured : [process.cwd()];
  return roots.flatMap((root) => {
    try {
      return [realpathSync(resolve(root))];
    } catch {
      return [];
    }
  });
}

export type ResolvedRoot = { ok: true; root: string } | { ok: false; error: string };

/** Resolve `inputPath` and prove it lives inside an allowed root. */
export function resolveWithinRoots(inputPath: string, env: NodeJS.ProcessEnv = process.env): ResolvedRoot {
  let target: string;
  try {
    target = realpathSync(resolve(inputPath));
  } catch {
    return { ok: false, error: `path does not exist: ${inputPath}` };
  }

  const roots = allowedRoots(env);
  if (roots.length === 0) {
    return { ok: false, error: 'no allowed root is readable; set PITCHEYE_ALLOWED_ROOTS' };
  }

  const inside = roots.some((root) => target === root || target.startsWith(root + sep));
  if (!inside) {
    return {
      ok: false,
      error: `${inputPath} is outside the allowed roots (${roots.join(', ')}). Set PITCHEYE_ALLOWED_ROOTS to widen the sandbox.`,
    };
  }
  return { ok: true, root: target };
}

/**
 * A git ref this tool will pass to `git diff`.
 *
 * `git` parses any argument starting with `-` as an option, so `--output=/tmp/x`
 * is a file write, not a ref (audit PE-PUB-002). Whitespace and control
 * characters are refused because they are how a single argv element becomes two
 * lines of shell output, and `..` is refused because a range is not a ref.
 *
 * Returns null when the ref is acceptable.
 */
export function validateBaseRef(ref: string): string | null {
  if (ref.length === 0) return '`baseRef` must not be empty';
  if (ref.length > 255) return '`baseRef` is longer than 255 characters';
  if (ref.startsWith('-')) return `\`baseRef\` must not start with "-" (got ${JSON.stringify(ref)})`;
  if (ref.includes('..')) return '`baseRef` must be a single ref, not a range';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(ref)) return '`baseRef` must not contain whitespace or control characters';
  if (!/^[A-Za-z0-9._/@^~-]+$/.test(ref)) {
    return `\`baseRef\` contains characters git would not accept in a ref (got ${JSON.stringify(ref)})`;
  }
  return null;
}

/** The compact finding shape an agent reads: no duplicated metadata prose. */
export type CompactFinding = Finding;

export type CheckSummary = {
  filesScanned: number;
  durationMs: number;
  error: number;
  warn: number;
  info: number;
  total: number;
  failed: boolean;
};

function summarize(result: ScanResult): CheckSummary {
  return { filesScanned: result.filesScanned, durationMs: result.durationMs, ...result.summary };
}

function normalizePacks(packs: unknown): PackId[] | undefined {
  if (packs === undefined || packs === null) return undefined;
  if (!Array.isArray(packs)) throw new Error('packs must be an array of pack ids');
  const known = new Set(allRules().map((r) => r.meta.pack));
  const out: PackId[] = [];
  for (const p of packs) {
    if (typeof p !== 'string') throw new Error('packs must be strings');
    if (!known.has(p as PackId)) {
      throw new Error(`unknown pack "${p}" — known packs: ${[...known].join(', ')}`);
    }
    out.push(p as PackId);
  }
  return out.length > 0 ? out : undefined;
}

/* ------------------------------------------------------------ check_repo --- */

export type CheckRepoInput = { path: string; packs?: string[]; changedOnly?: boolean };

export async function checkRepo(input: CheckRepoInput): Promise<ToolResult<unknown>> {
  if (typeof input?.path !== 'string' || input.path.length === 0) return fail('`path` is required');
  const allowed = resolveWithinRoots(input.path);
  if (!allowed.ok) return fail(allowed.error);
  const root = allowed.root;
  try {
    const packs = normalizePacks(input.packs);
    const onlyFiles = input.changedOnly ? changedFiles(root) : undefined;
    const result = await scan({ root, packs, onlyFiles });
    return ok({
      root,
      summary: summarize(result),
      findings: result.findings,
      changedOnly: Boolean(input.changedOnly),
    });
  } catch (err) {
    return fail((err as Error).message);
  }
}

/** `git diff --name-only HEAD` + untracked, repo-relative POSIX. */
export function changedFiles(root: string): string[] {
  const git = (args: string[]): string => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      throw new Error(`${root} is not a git repository (git ${args[0]} failed)`);
    }
  };
  const tracked = git(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']);
  const untracked = git(['ls-files', '--others', '--exclude-standard']);
  const files = new Set<string>();
  for (const line of `${tracked}\n${untracked}`.split('\n')) {
    const t = line.trim();
    if (t.length > 0) files.add(t);
  }
  return [...files];
}

/* ------------------------------------------------------------ check_diff --- */

export type CheckDiffInput = { path: string; baseRef?: string; packs?: string[] };

export async function checkDiff(input: CheckDiffInput): Promise<ToolResult<unknown>> {
  if (typeof input?.path !== 'string' || input.path.length === 0) return fail('`path` is required');
  const allowed = resolveWithinRoots(input.path);
  if (!allowed.ok) return fail(allowed.error);
  const root = allowed.root;

  const base = input.baseRef ?? 'HEAD';
  // Validate BEFORE any process is spawned: this is the difference between a
  // rejected argument and `git diff --output=/tmp/pwned`.
  const badRef = validateBaseRef(base);
  if (badRef) return fail(badRef);
  try {
    const packs = normalizePacks(input.packs);
    const files = diffFiles(root, base);
    if (files.length === 0) {
      // Nothing changed is a clean gate, and a distinct field says so — an empty
      // finding list alone is indistinguishable from "the scan was skipped".
      return ok({
        root,
        baseRef: base,
        changedFiles: [],
        summary: { filesScanned: 0, durationMs: 0, error: 0, warn: 0, info: 0, total: 0, failed: false },
        findings: [],
        message: 'no files differ from the base ref',
      });
    }
    const result = await scan({ root, packs, onlyFiles: files });
    return ok({
      root,
      baseRef: base,
      changedFiles: files,
      summary: summarize(result),
      findings: result.findings,
    });
  } catch (err) {
    return fail((err as Error).message);
  }
}

/** Files changed against a base ref (committed + uncommitted + untracked). */
export function diffFiles(root: string, baseRef: string): string[] {
  const git = (args: string[]): string => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      throw new Error(`${root} is not a git repository (git ${args[0]} failed)`);
    }
  };
  // `--end-of-options` stops git from reading the ref as an option, and the
  // trailing `--` stops it from being read as a pathspec.
  const tracked = git(['diff', '--name-only', '--diff-filter=ACMR', '--end-of-options', baseRef, '--']);
  const untracked = git(['ls-files', '--others', '--exclude-standard']);
  const files = new Set<string>();
  for (const line of `${tracked}\n${untracked}`.split('\n')) {
    const t = line.trim();
    if (t.length > 0) files.add(t);
  }
  return [...files];
}

/* ---------------------------------------------------------- explain_rule --- */

export type ExplainRuleInput = { ruleId?: string; pack?: string };

export async function explainRule(input: ExplainRuleInput): Promise<ToolResult<unknown>> {
  if (input?.ruleId) {
    const rule = ruleById(input.ruleId);
    if (!rule) {
      const known = allRules().map((r) => r.meta.ruleId);
      return fail(`unknown ruleId "${input.ruleId}". Known rules: ${known.join(', ')}`);
    }
    return ok({
      ruleId: rule.meta.ruleId,
      pack: rule.meta.pack,
      severity: rule.meta.severity,
      title: rule.meta.title,
      signal: rule.meta.signal,
      whyItBreaks: rule.meta.whyItBreaks,
      suggestedFix: rule.meta.suggestedFix,
      docsUrl: rule.meta.docsUrl,
      bad: rule.meta.exampleBad,
      good: rule.meta.exampleGood,
    });
  }

  // No ruleId: the catalogue, optionally filtered by pack. An agent asked to
  // "explain the rules" wants the index, not an error.
  const all = catalog();
  const filtered = input?.pack ? all.filter((r) => r.pack === input.pack) : all;
  return ok({ count: filtered.length, rules: filtered });
}

/* ------------------------------------------------------------ verify_fix --- */

export type VerifyFixInput = { path: string; ruleIds: string[] };

/**
 * Re-run ONLY the named rules and report whether they are clear.
 *
 * This is the loop-closer: an agent that just applied a fix asks "is my change
 * actually clean for the rules that were failing" and gets a boolean it can
 * gate a commit on — without re-reading the whole report.
 */
export async function verifyFix(input: VerifyFixInput): Promise<ToolResult<unknown>> {
  if (typeof input?.path !== 'string' || input.path.length === 0) return fail('`path` is required');
  if (!Array.isArray(input.ruleIds) || input.ruleIds.length === 0) {
    return fail('`ruleIds` must be a non-empty array');
  }
  const allowed = resolveWithinRoots(input.path);
  if (!allowed.ok) return fail(allowed.error);
  const root = allowed.root;

  const unknown = input.ruleIds.filter((id) => !ruleById(id));
  if (unknown.length > 0) {
    return fail(`unknown ruleId(s): ${unknown.join(', ')}`);
  }

  try {
    const packs = [...new Set(input.ruleIds.map((id) => ruleById(id)?.meta.pack))].filter(
      (p): p is PackId => p !== undefined,
    );
    const result = await scan({ root, packs });
    const still = result.findings.filter((f) => input.ruleIds.includes(f.ruleId));
    return ok({
      root,
      ruleIds: input.ruleIds,
      scannedFiles: result.filesScanned,
      passed: still.length === 0,
      remaining: still,
      summary: summarize(result),
    });
  } catch (err) {
    return fail((err as Error).message);
  }
}

/* ---------------------------------------------------------------- catalog --- */

export const TOOL_NAMES = ['check_repo', 'check_diff', 'explain_rule', 'verify_fix', 'explain_failure'] as const;

/* -------------------------------------------------------- explain_failure -- */

/**
 * `explain_failure` — StackLens' production-debugging tool (Phase 2 §5).
 *
 * The other four tools are offline static analysis. This one is the only tool
 * that leaves the machine, and it is the only one that needs a credential — so
 * the failure modes are handled by construction:
 *
 * - no `PITCHEYE_API_KEY`  -> a structured HINT, not an error. An agent that
 *   asked a reasonable question still gets an actionable answer.
 * - HTTP error             -> `isError` with the server's stable code, so the
 *   agent can decide to retry or stop instead of parroting a stack trace.
 * - slow/never-responding  -> `AbortSignal.timeout(10_000)`. A network hang must
 *   not hold an agent session open.
 *
 * `fetchImpl` and `env` are injectable so the whole contract is unit-tested with
 * no network and no real credential.
 */

export type ExplainFailureInput = {
  route?: string;
  requestId?: string;
  sinceMinutes?: number;
  incidentId?: string;
  userIdentifier?: string;
};

export type ExplainFailureDeps = {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** Milliseconds before the request is abandoned. */
  timeoutMs?: number;
};

export const DEFAULT_API_URL = 'https://pitcheye.dev';
export const EXPLAIN_TIMEOUT_MS = 10_000;

const OFFLINE_HINT =
  'Set PITCHEYE_API_KEY=pe_live_... from https://pitcheye.dev/dashboard to enable StackLens production debugging. Offline static tools (check_repo, check_diff, verify_fix) remain active.';

/** Trim a configured base URL and drop trailing slashes. */
function apiBaseUrl(env: Record<string, string | undefined>): string {
  const configured = (env.PITCHEYE_API_URL ?? '').trim();
  const base = configured.length > 0 ? configured : DEFAULT_API_URL;
  return base.replace(/\/+$/, '');
}

/** Only the documented selectors are forwarded — nothing arbitrary. */
function explainBody(input: ExplainFailureInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (typeof input?.incidentId === 'string' && input.incidentId !== '') body.incidentId = input.incidentId;
  if (typeof input?.requestId === 'string' && input.requestId !== '') body.requestId = input.requestId;
  if (typeof input?.route === 'string' && input.route !== '') body.route = input.route;
  if (typeof input?.userIdentifier === 'string' && input.userIdentifier !== '') {
    body.userIdentifier = input.userIdentifier;
  }
  if (typeof input?.sinceMinutes === 'number' && Number.isFinite(input.sinceMinutes)) {
    body.sinceMinutes = Math.max(1, Math.min(10_080, Math.trunc(input.sinceMinutes)));
  }
  return body;
}

export async function explainFailure(
  input: ExplainFailureInput = {},
  deps: ExplainFailureDeps = {},
): Promise<ToolResult<unknown>> {
  const env = deps.env ?? process.env;
  const apiKey = (env.PITCHEYE_API_KEY ?? '').trim();

  // Graceful offline mode: a missing key is a configuration state, not a fault.
  if (apiKey === '') {
    return ok({ configured: false, tool: 'explain_failure', hint: OFFLINE_HINT });
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = `${apiBaseUrl(env)}/api/v1/explain`;
  const body = explainBody(input);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? EXPLAIN_TIMEOUT_MS),
    });
  } catch (err) {
    // Network failure, DNS, or the timeout abort — never an unhandled rejection.
    const reason = (err as Error)?.name === 'TimeoutError' ? 'request timed out' : (err as Error)?.message ?? 'network error';
    return fail(`explain_failure could not reach ${url}: ${reason}`);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return fail(`explain_failure got a non-JSON response from ${url} (HTTP ${response.status})`);
  }

  if (!response.ok) {
    const envelope = parsed as { error?: { code?: string; message?: string } } | null;
    const code = envelope?.error?.code ?? `HTTP_${response.status}`;
    const message = envelope?.error?.message ?? 'the explain endpoint rejected the request';
    return fail(`${code}: ${message}`);
  }

  return ok({ configured: true, project: undefined, ...(parsed as Record<string, unknown>) });
}
