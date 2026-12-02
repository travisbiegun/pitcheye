#!/usr/bin/env node
/**
 * `pitcheye-check` — the gate.
 *
 * Read-only by construction: it walks the target, parses, and prints. It never
 * writes into the analysed repo, which is what makes it safe to point at a
 * production checkout (dogfood runs against large monorepos depend on this).
 */
import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  catalog,
  scan,
  toJsonReport,
  toSarif,
  toText,
  TOOL_VERSION,
  type PackId,
} from '@pitcheye/core';
import { ArgError, helpText, parseArgs } from './args.js';

export type RunResult = { exitCode: number };

/** Repo-relative paths changed vs HEAD, plus untracked files. */
export function changedFiles(root: string): { files: string[]; ok: boolean } {
  const git = (args: string[]): string | null => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  };
  const tracked = git(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']);
  if (tracked === null) return { files: [], ok: false };
  const untracked = git(['ls-files', '--others', '--exclude-standard']) ?? '';
  const files = new Set<string>();
  for (const line of `${tracked}\n${untracked}`.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) files.add(trimmed);
  }
  return { files: [...files], ok: true };
}

export async function run(argv: string[], cwd: string = process.cwd()): Promise<RunResult> {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgError) {
      process.stderr.write(`pitcheye-check: ${err.message}\n\n${helpText()}`);
      return { exitCode: 2 };
    }
    throw err;
  }

  if (args.help) {
    process.stdout.write(helpText());
    return { exitCode: 0 };
  }
  if (args.version) {
    process.stdout.write(`${TOOL_VERSION}\n`);
    return { exitCode: 0 };
  }
  if (args.listRules) {
    const rules = catalog();
    if (args.format === 'json') {
      process.stdout.write(`${JSON.stringify({ rules }, null, 2)}\n`);
    } else {
      for (const r of rules) {
        process.stdout.write(`${r.ruleId}  [${r.severity}]  ${r.title}\n    ${r.signal}\n`);
      }
      process.stdout.write(`\n${rules.length} rules registered.\n`);
    }
    return { exitCode: 0 };
  }

  let root = resolve(cwd, args.path);
  let onlyFiles: string[] | undefined;

  // `pitcheye-check some/file.ts` must analyse that FILE. Discover walks a
  // directory tree, so a bare file path is re-rooted at its parent and pinned to
  // the one file — otherwise the invocation silently scans nothing.
  try {
    if (statSync(root).isFile()) {
      onlyFiles = [basename(root)];
      root = dirname(root);
    }
  } catch {
    process.stderr.write(`pitcheye-check: path not found: ${root}\n`);
    return { exitCode: 2 };
  }

  if (args.changedOnly) {
    const changed = changedFiles(root);
    if (!changed.ok) {
      process.stderr.write(
        'pitcheye-check: --changed-only needs a git repository (git diff failed)\n',
      );
      return { exitCode: 2 };
    }
    // An explicit file argument wins; --changed-only then narrows to that file
    // when it happens to be in the diff, and reports nothing otherwise.
    onlyFiles = onlyFiles ? changed.files.filter((f) => onlyFiles?.includes(f)) : changed.files;
    if (onlyFiles.length === 0) {
      // Nothing changed: a clean gate, and NOT a usage error — CI on a docs-only
      // PR must not fail because git had nothing to report.
      if (args.format === 'json') {
        process.stdout.write(
          `${JSON.stringify(
            toJsonReport({
              root,
              filesScanned: 0,
              durationMs: 0,
              findings: [],
              summary: { error: 0, warn: 0, info: 0, total: 0, failed: false },
            }),
            null,
            2,
          )}\n`,
        );
      } else if (!args.quiet) {
        process.stdout.write('No changed files — nothing to check.\n');
      }
      return { exitCode: 0 };
    }
  }

  const result = await scan({
    root,
    packs: args.packs as PackId[] | undefined,
    onlyFiles,
    ignore: args.ignore,
  });

  if (args.format === 'json') {
    const report = toJsonReport({
      root: result.root,
      filesScanned: result.filesScanned,
      durationMs: result.durationMs,
      findings: result.findings,
      summary: result.summary,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (args.format === 'sarif') {
    const sarif = toSarif({
      findings: result.findings,
      filesScanned: result.filesScanned,
      durationMs: result.durationMs,
      catalog: catalog().map((r) => ({
        ruleId: r.ruleId,
        pack: r.pack,
        severity: r.severity as 'error' | 'warn' | 'info',
        title: r.title,
        whyItBreaks: r.whyItBreaks,
        suggestedFix: r.suggestedFix,
        docsUrl: r.docsUrl,
      })),
    });
    process.stdout.write(`${JSON.stringify(sarif, null, 2)}\n`);
  } else if (args.quiet) {
    const { error, warn, info, total } = result.summary;
    process.stdout.write(
      `${total} findings (${error} error, ${warn} warn, ${info} info) · ${result.filesScanned} files · ${result.durationMs}ms\n`,
    );
  } else {
    process.stdout.write(
      `${toText({
        findings: result.findings,
        filesScanned: result.filesScanned,
        durationMs: result.durationMs,
        summary: result.summary,
      })}\n`,
    );
  }

  return { exitCode: result.summary.failed ? 1 : 0 };
}

/** Only run when executed as a binary, not when imported by a test. */
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(__filename);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  // Exit cleanly when downstream pipes close early (e.g. `pitcheye-check --list-rules | head`).
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  run(process.argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((err: unknown) => {
      process.stderr.write(`pitcheye-check: ${(err as Error).message}\n`);
      process.exitCode = 2;
    });
}
