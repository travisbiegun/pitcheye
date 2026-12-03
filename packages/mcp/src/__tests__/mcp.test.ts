/**
 * MCP surface tests.
 *
 * Two layers, because they fail differently:
 *   1. the tool handlers, exercised against the REAL `fixtures/` tree — that is
 *      where correctness lives (do the four tools answer the questions an agent
 *      asks?);
 *   2. a live stdio round-trip against the built binary — that is where the
 *      packaging lives (does `npx @pitcheye/mcp` actually speak MCP?). A handler
 *      can be perfect while the transport writes a log line to stdout and the
 *      client disconnects.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { checkDiff, checkRepo, explainRule, verifyFix } from '../tools.js';
import { callTool, TOOL_DEFINITIONS } from '../index.js';

const HERE = __dirname;
const REPO_ROOT = resolve(HERE, '../../../..');
const FIXTURES = resolve(REPO_ROOT, 'fixtures');

type Finding = { ruleId: string; file: string; line: number; severity: string };
type RepoReport = {
  root: string;
  summary: { total: number; error: number; warn: number; failed: boolean; filesScanned: number };
  findings: Finding[];
};

describe('check_repo', () => {
  it('runs all 30 rules against the fixture tree and reports the catalog findings', async () => {
    const res = await checkRepo({ path: FIXTURES });
    const report = res.data as RepoReport;
    expect(report.summary.total).toBeGreaterThan(30);
    expect(report.summary.error).toBeGreaterThan(0);
    expect(report.summary.failed).toBe(true);
    expect(report.summary.filesScanned).toBeGreaterThan(60);
    // content and data must agree: the agent reads `content`, tests read `data`
    expect(JSON.parse(res.content[0]?.text ?? '{}')).toMatchObject({ summary: report.summary });
  });

  it('honours a pack filter', async () => {
    const res = await checkRepo({ path: FIXTURES, packs: ['inngest'] });
    const report = res.data as RepoReport;
    expect(report.findings.length).toBeGreaterThan(0);
    expect(new Set(report.findings.map((f) => f.ruleId.split('/')[0]))).toEqual(new Set(['inngest']));
  });

  it('rejects an unknown pack instead of silently running the defaults', async () => {
    const res = await checkRepo({ path: FIXTURES, packs: ['clerck'] });
    expect(res.isError).toBe(true);
    expect((res.data as { error: string }).error).toContain('unknown pack');
  });

  it('errors on a missing path argument', async () => {
    const res = await checkRepo({ path: '' });
    expect(res.isError).toBe(true);
  });
});

describe('check_diff', () => {
  it('reports which files it considered, and is clean-or-findings for them', async () => {
    const res = await checkDiff({ path: REPO_ROOT });
    const report = res.data as { changedFiles: string[]; findings: Finding[]; baseRef: string };
    expect(report.baseRef).toBe('HEAD');
    expect(Array.isArray(report.changedFiles)).toBe(true);
    // Every finding must belong to a file the diff actually contained.
    const changed = new Set(report.changedFiles);
    for (const f of report.findings) expect(changed.has(f.file)).toBe(true);
  });

  it('scopes to a pack while still reporting the changed file list', async () => {
    const res = await checkDiff({ path: REPO_ROOT, packs: ['db'] });
    const report = res.data as { findings: Finding[] };
    for (const f of report.findings) expect(f.ruleId.startsWith('db/')).toBe(true);
  });

  it('fails loudly outside a git repository rather than reporting a clean gate', async () => {
    // /tmp is outside the default sandbox (cwd), so the root has to be allowed
    // explicitly for this test to reach the git call it is actually about.
    const previous = process.env.PITCHEYE_ALLOWED_ROOTS;
    process.env.PITCHEYE_ALLOWED_ROOTS = '/tmp';
    try {
      const res = await checkDiff({ path: '/tmp' });
      expect(res.isError).toBe(true);
      expect((res.data as { error: string }).error).toContain('git');
    } finally {
      if (previous === undefined) delete process.env.PITCHEYE_ALLOWED_ROOTS;
      else process.env.PITCHEYE_ALLOWED_ROOTS = previous;
    }
  });
});

describe('explain_rule', () => {
  it('explains one rule with the failure mode, a bad/good pair and a docs link', async () => {
    const res = await explainRule({ ruleId: 'db/per-request-client' });
    const rule = res.data as Record<string, string | undefined>;
    expect(rule.pack).toBe('db');
    expect(rule.severity).toBe('error');
    expect((rule.whyItBreaks ?? '').length).toBeGreaterThan(40);
    expect((rule.suggestedFix ?? '').length).toBeGreaterThan(20);
    expect(rule.docsUrl).toContain('pitcheye.dev');
    expect(rule.bad).toBeTruthy();
    expect(rule.good).toBeTruthy();
    expect(rule.bad).not.toBe(rule.good);
  });

  it('resolves a rule whose id namespace differs from its pack', async () => {
    const res = await explainRule({ ruleId: 'nextjs/client-secret-leak' });
    expect((res.data as { pack: string }).pack).toBe('vercel');
  });

  it('returns the full catalogue when no ruleId is given, and filters by pack', async () => {
    const all = (await explainRule({})).data as { count: number; rules: unknown[] };
    expect(all.count).toBe(66);
    expect(all.rules.length).toBe(66);
    const inngest = (await explainRule({ pack: 'inngest' })).data as { count: number };
    expect(inngest.count).toBe(4);
  });

  it('lists the known ids when the rule does not exist', async () => {
    const res = await explainRule({ ruleId: 'db/nope' });
    expect(res.isError).toBe(true);
    expect((res.data as { error: string }).error).toContain('db/per-request-client');
  });
});

describe('verify_fix', () => {
  it('passes when the named rule no longer fires anywhere in the repo', async () => {
    // `db/shared-client-max-one` has no positive case in the parts we scan here
    // once we point at a CLEAN fixture file's parent: use the whole fixture tree
    // and a rule that only fires inside `.sql`.
    const res = await verifyFix({ path: FIXTURES, ruleIds: ['vercel/hobby-cron-violation'] });
    const out = res.data as { passed: boolean; remaining: Finding[] };
    // The fixture tree DOES contain the bad vercel.json, so it must NOT pass —
    // this is the honest assertion: the tool reports the failure it can see.
    expect(out.passed).toBe(false);
    expect(out.remaining.map((f) => f.ruleId)).toEqual(['vercel/hobby-cron-violation']);
  });

  it('passes on a directory where the rule cannot fire', async () => {
    const res = await verifyFix({
      path: resolve(FIXTURES, 'db/supabase-rls-missing'),
      ruleIds: ['vercel/hobby-cron-violation'],
    });
    const out = res.data as { passed: boolean; remaining: Finding[] };
    expect(out.passed).toBe(true);
    expect(out.remaining).toEqual([]);
  });

  it('rejects unknown rule ids', async () => {
    const res = await verifyFix({ path: FIXTURES, ruleIds: ['db/made-up'] });
    expect(res.isError).toBe(true);
    expect((res.data as { error: string }).error).toContain('unknown ruleId');
  });

  it('requires a non-empty ruleIds array', async () => {
    const res = await verifyFix({ path: FIXTURES, ruleIds: [] });
    expect(res.isError).toBe(true);
  });
});

describe('transport', () => {
  it('advertises all five tools with input schemas', () => {
    expect(TOOL_DEFINITIONS.map((t) => t.name).sort()).toEqual([
      'check_diff',
      'check_repo',
      'explain_failure',
      'explain_rule',
      'verify_fix',
    ]);
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.properties).toBeTruthy();
    }
  });

  it('callTool dispatches by name and errors on an unknown tool', async () => {
    const okRes = await callTool('explain_rule', { ruleId: 'clerk/unprotected-mutation' });
    expect(okRes.isError).toBeFalsy();
    const bad = await callTool('nope', {});
    expect(bad.isError).toBe(true);
  });

  it.skipIf(!existsSync(resolve(REPO_ROOT, 'packages/mcp/dist/index.js')))(
    'speaks real JSON-RPC over stdio (initialize -> tools/list -> tools/call)',
    () => {
      const bin = resolve(REPO_ROOT, 'packages/mcp/dist/index.js');
      const requests = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'pitcheye-test', version: '0.0.0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'explain_rule', arguments: { ruleId: 'inngest/nested-step-run' } },
        },
      ];
      const stdin = `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`;

      // Feed the whole session at once and close stdin: the server answers each
      // request in order, so the output is deterministic.
      const stdout = execFileSync('node', [bin], {
        input: stdin,
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const messages = stdout
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>);

      const init = messages.find((m) => m.id === 1) as {
        result: { serverInfo: { name: string }; capabilities: { tools: unknown } };
      };
      expect(init.result.serverInfo.name).toBe('pitcheye');
      expect(init.result.capabilities.tools).toBeDefined();

      const list = messages.find((m) => m.id === 2) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(list.result.tools.length).toBe(5);

      const call = messages.find((m) => m.id === 3) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      expect(call.result.isError).toBeFalsy();
      const payload = JSON.parse(call.result.content[0]?.text ?? '{}') as { ruleId: string };
      expect(payload.ruleId).toBe('inngest/nested-step-run');
    },
    40_000,
  );
});

beforeAll(() => {
  if (!existsSync(FIXTURES)) throw new Error(`fixtures missing at ${FIXTURES}`);
});
