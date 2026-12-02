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
import { resolve } from 'node:path';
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
  const root = resolve(input.path);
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
  const root = resolve(input.path);
  const base = input.baseRef ?? 'HEAD';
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
  const tracked = git(['diff', '--name-only', '--diff-filter=ACMR', baseRef]);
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
  const root = resolve(input.path);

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

export const TOOL_NAMES = ['check_repo', 'check_diff', 'explain_rule', 'verify_fix'] as const;
