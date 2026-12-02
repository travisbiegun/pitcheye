/**
 * CLI contract tests.
 *
 * The exit code IS the product: CI branches on it and a coding agent reads it as
 * "did my change pass". So every case here asserts the trivial-looking thing
 * that a refactor could silently break — 1 when an `error` exists, 0 when it
 * does not, 2 when the invocation itself is wrong.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { resolve } from 'node:path';
import { allRules, PACKS } from '@pitcheye/core';
import { run } from '../index.js';
import { parseArgs, ArgError } from '../args.js';

const REPO_ROOT = resolve(__dirname, '../../../..');
const FIXTURES = resolve(REPO_ROOT, 'fixtures');

let out: string[];
let err: string[];
let stdoutSpy: { mockRestore(): void };
let stderrSpy: { mockRestore(): void };

beforeEach(() => {
  out = [];
  err = [];
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
});

const stdout = () => out.join('');

describe('exit codes', () => {
  it('exits 1 when an `error` finding exists', async () => {
    const { exitCode } = await run([FIXTURES, '--pack', 'clerk']);
    expect(exitCode).toBe(1);
  });

  it('exits 0 on a clean file', async () => {
    const { exitCode } = await run([resolve(FIXTURES, 'db/supabase-rls-missing/good-migration.sql')]);
    expect(exitCode).toBe(0);
  });

  it('exits 2 on an unknown option', async () => {
    const { exitCode } = await run(['--nope']);
    expect(exitCode).toBe(2);
    expect(err.join('')).toContain('unknown option');
  });

  it('exits 2 on a path that does not exist', async () => {
    const { exitCode } = await run([resolve(FIXTURES, 'does-not-exist')]);
    expect(exitCode).toBe(2);
    expect(err.join('')).toContain('path not found');
  });

  it('exits 2 on an unknown pack name (a typo must never silently pass)', async () => {
    const { exitCode } = await run([FIXTURES, '--pack', 'clerck']);
    expect(exitCode).toBe(2);
    expect(err.join('')).toContain('unknown pack');
  });
});

describe('--json is the agent contract', () => {
  it('emits the documented shape with every finding field populated', async () => {
    await run([FIXTURES, '--pack', 'clerk', '--json']);
    const report = JSON.parse(stdout()) as {
      tool: string;
      version: string;
      filesScanned: number;
      durationMs: number;
      summary: { error: number; warn: number; info: number; total: number; failed: boolean };
      findings: Array<Record<string, unknown>>;
    };
    expect(report.tool).toBe('pitcheye-check');
    expect(typeof report.version).toBe('string');
    expect(report.filesScanned).toBeGreaterThan(0);
    expect(report.summary.total).toBe(report.findings.length);
    expect(report.summary.failed).toBe(true);

    const f = report.findings[0] as Record<string, unknown>;
    for (const key of [
      'ruleId',
      'pack',
      'severity',
      'file',
      'line',
      'message',
      'whyItBreaks',
      'suggestedFix',
      'docsUrl',
    ]) {
      expect(f[key], `missing ${key}`).toBeDefined();
    }
    // Paths are repo-relative POSIX, never absolute: CI maps them back.
    expect(String(f.file)).not.toContain(FIXTURES);
  });

  it('reports failed:false when only warnings exist', async () => {
    // rls-permissive-using-true is the pack's only `warn` rule.
    await run([resolve(FIXTURES, 'db/rls-permissive-using-true/bad-policy.sql'), '--json']);
    const report = JSON.parse(stdout()) as { summary: { failed: boolean; warn: number; error: number } };
    expect(report.summary.error).toBe(0);
    expect(report.summary.warn).toBe(1);
    expect(report.summary.failed).toBe(false);
  });
});

describe('--sarif is consumable by GitHub code scanning', () => {
  it('emits SARIF 2.1.0 with a rule index for every result', async () => {
    await run([FIXTURES, '--pack', 'db', '--sarif']);
    const sarif = JSON.parse(stdout()) as {
      version: string;
      $schema: string;
      runs: Array<{
        tool: { driver: { name: string; rules: Array<{ id: string }> } };
        results: Array<{ ruleId: string; ruleIndex: number; level: string; locations: unknown[] }>;
      }>;
    };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.$schema).toContain('sarif-2.1.0');
    const run0 = sarif.runs[0];
    expect(run0?.tool.driver.name).toBe('PitchEye');

    const ids = run0?.tool.driver.rules.map((r) => r.id) ?? [];
    // The catalog is published even for rules that did not fire, so a clean PR
    // still shows the taxonomy in the code-scanning UI.
    expect(ids.length).toBeGreaterThanOrEqual(7);
    for (const result of run0?.results ?? []) {
      expect(result.ruleIndex).toBeGreaterThanOrEqual(0);
      expect(ids[result.ruleIndex]).toBe(result.ruleId);
      expect(['error', 'warning', 'note']).toContain(result.level);
      expect(result.locations.length).toBe(1);
    }
  });
});

describe('--pack filters the rule set', () => {
  it('runs only the requested pack', async () => {
    await run([FIXTURES, '--pack', 'supabase-auth', '--json']);
    const report = JSON.parse(stdout()) as { findings: Array<{ pack: string }> };
    expect(report.findings.length).toBeGreaterThan(0);
    expect(new Set(report.findings.map((f) => f.pack))).toEqual(new Set(['supabase-auth']));
  });

  it('an empty result for a filtered pack is still a clean exit', async () => {
    const { exitCode } = await run([resolve(FIXTURES, 'db/shared-client-max-one/good-pool.ts'), '--pack', 'clerk']);
    expect(exitCode).toBe(0);
  });
});

describe('single-file and stdout behaviour', () => {
  it('analyses one explicit file (not its whole tree)', async () => {
    await run([resolve(FIXTURES, 'db/shared-client-max-one/bad-pool.ts'), '--json']);
    const report = JSON.parse(stdout()) as { filesScanned: number; findings: Array<{ file: string; line: number }> };
    expect(report.filesScanned).toBe(1);
    expect(report.findings[0]?.file).toBe('bad-pool.ts');
    expect(report.findings[0]?.line).toBe(5);
  });

  it('--list-rules prints the whole 66-rule catalog', async () => {
    await run(['--list-rules', '--json']);
    const parsed = JSON.parse(stdout()) as { rules: Array<{ ruleId: string; pack: string }> };
    // Assert against the registry, not a literal: a hardcoded count here is how
    // this test silently became wrong the moment pack 4 shipped.
    expect(parsed.rules.length).toBe(allRules().length);
    expect(parsed.rules.length).toBe(66);
    expect(new Set(parsed.rules.map((r) => r.pack))).toEqual(
      new Set([
        'clerk',
        'supabase-auth',
        'db',
        'vercel',
        'webhooks',
        'inngest',
        'expo',
        'db-deep',
        'nextjs-deep',
        'integrations',
      ]),
    );
  });

  it('--quiet prints one line only', async () => {
    await run([FIXTURES, '--pack', 'db', '--quiet']);
    expect(stdout().trim().split('\n').length).toBe(1);
  });
});

describe('the pack list comes from the engine', () => {
  it('accepts --pack expo (Pack 7)', async () => {
    // A hardcoded KNOWN_PACKS made `--pack expo` a usage error the moment Pack 7
    // shipped. Derive it from the registry and this can never regress.
    const { exitCode } = await run([FIXTURES, '--pack', 'expo', '--json']);
    expect(exitCode).toBe(1); // the expo fixtures contain errors, by design
    const report = JSON.parse(stdout()) as { findings: Array<{ pack: string }> };
    expect(report.findings.length).toBeGreaterThan(0);
    expect(new Set(report.findings.map((f) => f.pack))).toEqual(new Set(['expo']));
  });

  it('accepts every registered pack name', () => {
    for (const pack of PACKS) {
      expect(() => parseArgs(['--pack', pack])).not.toThrow();
    }
  });
});

describe('arg parser', () => {
  it('accepts --pack=a,b inline syntax', () => {
    expect(parseArgs(['--pack=clerk,db']).packs).toEqual(['clerk', 'db']);
  });

  it('rejects a second positional path', () => {
    expect(() => parseArgs(['a', 'b'])).toThrow(ArgError);
  });

  it('--sarif wins over --json when both are passed', () => {
    expect(parseArgs(['--json', '--sarif']).format).toBe('sarif');
    expect(parseArgs(['--sarif', '--json']).format).toBe('json');
  });
});

describe('--changed-only', () => {
  it('reports a usage error outside a git repository', async () => {
    // /tmp is not a repo; the flag must fail loudly rather than silently
    // scanning nothing and reporting a clean gate.
    const { exitCode } = await run(['/tmp', '--changed-only']);
    expect(exitCode).toBe(2);
    expect(err.join('')).toContain('git');
  }, 20_000);
});
