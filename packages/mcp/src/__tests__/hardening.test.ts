import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_API_URL,
  EXPLAIN_TIMEOUT_MS,
  checkDiff,
  checkRepo,
  explainFailure,
  resolveWithinRoots,
  validateBaseRef,
  verifyFix,
} from '../tools.js';
import { callTool } from '../index.js';

/**
 * Security Audit Run-1 regressions for the public packages (PE-PUB-002,
 * PE-PUB-006, PE-PUB-010) plus the `explain_failure` tool contract.
 *
 * Every test here asserts a REFUSAL: the point of these fixes is that hostile
 * input never reaches a process spawn, a file read, or the network.
 */

const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** A throwaway repo the sandbox is allowed to read. */
function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'pitcheye-sandbox-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'audit@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'audit'], { cwd: root });
  writeFileSync(join(root, 'index.ts'), 'export const ok = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root });
  return root;
}

/* ------------------------------------------- PE-PUB-002: git option inject -- */

describe('PE-PUB-002 — baseRef cannot become a git option', () => {
  it.each([
    ['--output=/tmp/pwned', 'leading dash'],
    ['-p', 'single flag'],
    ['--upload-pack=touch /tmp/x', 'upload-pack'],
    ['HEAD --output=/tmp/x', 'whitespace'],
    ['main\nevil', 'newline'],
    ['main..evil', 'range'],
    ['main$(id)', 'command substitution chars'],
    ['', 'empty'],
  ])('rejects %s (%s)', (ref) => {
    expect(validateBaseRef(ref)).toMatch(/baseRef/);
  });

  // Reflog syntax (`main@{1}`) is rejected by the charset: it is rare in CI and
  // braces are not worth admitting to the argv.
  it.each(['HEAD', 'HEAD~1', 'origin/main', 'refs/heads/main', 'v0.4.0', 'a^', 'feature/ABC-123'])(
    'accepts the legitimate ref %s',
    (ref) => {
      expect(validateBaseRef(ref)).toBeNull();
    },
  );

  it('rejects --output BEFORE spawning git (no file is written)', async () => {
    const root = makeRepo();
    const target = join(root, 'pwned');
    process.env.PITCHEYE_ALLOWED_ROOTS = root;
    try {
      const result = await checkDiff({ path: root, baseRef: `--output=${target}` });
      expect(result.isError).toBe(true);
      // The REF is what rejects here, before any process exists.
      expect((result.data as { error: string }).error).toContain('baseRef');
      expect(existsSync(target)).toBe(false);
    } finally {
      delete process.env.PITCHEYE_ALLOWED_ROOTS;
    }
  });

  it('always passes --end-of-options and a trailing --', () => {
    // Structural assertion on the shipped argv: a ref can only be injected if
    // these are missing, so their presence is the guarantee.
    const source = readFileSync(resolve(process.cwd(), 'packages/mcp/src/tools.ts'), 'utf8');
    expect(source).toContain("'--end-of-options', baseRef, '--'");
  });
});

/* ----------------------------------------- PE-PUB-006: path sandbox ---- */

describe('PE-PUB-006 — scan paths are sandboxed', () => {
  const env = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, ...overrides });

  it('refuses a path outside the allowed roots', () => {
    const allowed = resolveWithinRoots('/', env({ PITCHEYE_ALLOWED_ROOTS: '/tmp' }));
    expect(allowed.ok).toBe(false);
    if (!allowed.ok) expect(allowed.error).toContain('outside the allowed roots');
  });

  it('refuses traversal out of the root even when it starts inside it', () => {
    const allowed = resolveWithinRoots('/tmp/../etc', env({ PITCHEYE_ALLOWED_ROOTS: '/tmp' }));
    expect(allowed.ok).toBe(false);
  });

  it('allows a path inside the configured roots', () => {
    const root = makeRepo();
    const allowed = resolveWithinRoots(root, env({ PITCHEYE_ALLOWED_ROOTS: root }));
    expect(allowed.ok).toBe(true);
  });

  it('rejects a path that does not exist', () => {
    const allowed = resolveWithinRoots('/definitely/not/here', env({ PITCHEYE_ALLOWED_ROOTS: '/' }));
    expect(allowed.ok).toBe(false);
  });

  it('check_repo refuses /etc cleanly', async () => {
    const result = await checkRepo({ path: '/' });
    expect(result.isError).toBe(true);
    expect((result.data as { error: string }).error).toMatch(/outside the allowed roots|does not exist/);
  });

  it('verify_fix refuses a traversal path cleanly', async () => {
    const result = await verifyFix({ path: '../../../', ruleIds: ['clerk/unprotected-mutation'] });
    expect(result.isError).toBe(true);
    expect((result.data as { error: string }).error).toMatch(/outside the allowed roots|does not exist/);
  });

  it('allows a scan when PITCHEYE_ALLOWED_ROOTS names the repo', async () => {
    const root = makeRepo();
    process.env.PITCHEYE_ALLOWED_ROOTS = root;
    try {
      const result = await checkRepo({ path: root });
      expect(result.isError).toBeFalsy();
      // Compared through realpath: on macOS mkdtemp hands back /var/... while the
      // resolved root is /private/var/...
      expect(realpathSync((result.data as { root: string }).root)).toBe(realpathSync(root));
    } finally {
      delete process.env.PITCHEYE_ALLOWED_ROOTS;
    }
  });
});

/* --------------------------------------- PE-PUB-010: prototype lookup ---- */

describe('PE-PUB-010 — unknown tools cannot resolve through the prototype', () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'check_REPO'])(
    'rejects %s',
    async (name) => {
      const result = await callTool(name, {});
      expect(result.isError).toBe(true);
      expect((result.data as { error: string }).error).toContain('unknown tool');
    },
  );

  it('still dispatches a real tool', async () => {
    const root = makeRepo();
    process.env.PITCHEYE_ALLOWED_ROOTS = root;
    try {
      const result = await callTool('check_repo', { path: root });
      expect(result.isError).toBeFalsy();
    } finally {
      delete process.env.PITCHEYE_ALLOWED_ROOTS;
    }
  });
});

/* --------------------------------------------- explain_failure contract ---- */

describe('explain_failure', () => {
  type FetchArgs = [input: string | URL, init?: RequestInit];
  const fetchMock = (response: Response | Error): typeof fetch =>
    vi.fn(async (..._args: FetchArgs) => {
      if (response instanceof Error) throw response;
      return response;
    }) as unknown as typeof fetch;

  /** A typed spy so `.mock.calls` is indexable in assertions. */
  const spyFetch = (impl?: () => Promise<Response>) =>
    vi.fn<(...args: FetchArgs) => Promise<Response>>(impl ?? (async () => new Response('{}', { status: 200 })));

  it('returns setup instructions (not an error) when the key is missing', async () => {
    const result = await explainFailure({}, { env: {}, fetchImpl: fetchMock(new Error('must not be called')) });
    expect(result.isError).toBeFalsy();
    const data = result.data as { configured: boolean; hint: string };
    expect(data.configured).toBe(false);
    expect(data.hint).toContain('PITCHEYE_API_KEY=pe_live_');
    expect(data.hint).toContain('check_repo');
  });

  it('posts the selectors to the documented endpoint with a Bearer key', async () => {
    const fetchImpl = spyFetch(async () => new Response(JSON.stringify({ suspectedRuleId: 'db/per-request-client' }), { status: 200 }));
    await explainFailure(
      { route: '/api/webhooks/stripe', sinceMinutes: 60 },
      { env: { PITCHEYE_API_KEY: 'pe_live_abc' }, fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    const [url, init] = fetchImpl.mock.calls[0] as FetchArgs;
    expect(url).toBe(`${DEFAULT_API_URL}/api/v1/explain`);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer pe_live_abc');
    expect(JSON.parse(String(init?.body))).toEqual({ route: '/api/webhooks/stripe', sinceMinutes: 60 });
  });

  it('honours a custom PITCHEYE_API_URL and strips trailing slashes', async () => {
    const fetchImpl = spyFetch();
    await explainFailure(
      {},
      { env: { PITCHEYE_API_KEY: 'k', PITCHEYE_API_URL: 'https://st.acme.test///' }, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://st.acme.test/api/v1/explain');
  });

  it('clamps sinceMinutes into the documented window', async () => {
    const fetchImpl = spyFetch();
    await explainFailure(
      { sinceMinutes: 999_999 },
      { env: { PITCHEYE_API_KEY: 'k' }, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({ sinceMinutes: 10_080 });
  });

  it('forwards only documented selectors', async () => {
    const fetchImpl = spyFetch();
    await explainFailure(
      { route: '/a', evil: 'x', projectId: 'p' } as never,
      { env: { PITCHEYE_API_KEY: 'k' }, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(Object.keys(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)))).toEqual(['route']);
  });

  it('surfaces the server error code and does not throw', async () => {
    const result = await explainFailure(
      {},
      {
        env: { PITCHEYE_API_KEY: 'k' },
        fetchImpl: fetchMock(
          new Response(JSON.stringify({ error: { code: 'NO_INCIDENT_FOUND', message: 'nothing matched' } }), { status: 404 }),
        ),
      },
    );
    expect(result.isError).toBe(true);
    expect((result.data as { error: string }).error).toBe('NO_INCIDENT_FOUND: nothing matched');
  });

  it('reports a network failure without throwing', async () => {
    const result = await explainFailure({}, { env: { PITCHEYE_API_KEY: 'k' }, fetchImpl: fetchMock(new Error('ECONNREFUSED')) });
    expect(result.isError).toBe(true);
    expect((result.data as { error: string }).error).toContain('could not reach');
  });

  it('reports a non-JSON response without throwing', async () => {
    const result = await explainFailure({}, { env: { PITCHEYE_API_KEY: 'k' }, fetchImpl: fetchMock(new Response('<html>', { status: 502 })) });
    expect(result.isError).toBe(true);
    expect((result.data as { error: string }).error).toContain('non-JSON');
  });

  it('sets a 10s timeout signal on every request', async () => {
    const fetchImpl = spyFetch();
    await explainFailure({}, { env: { PITCHEYE_API_KEY: 'k' }, fetchImpl: fetchImpl as unknown as typeof fetch });
    const init = fetchImpl.mock.calls[0]?.[1] ?? {};
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(EXPLAIN_TIMEOUT_MS).toBe(10_000);
  });

  it('is registered as a tool and dispatches', async () => {
    const result = await callTool('explain_failure', {});
    // No key in the test env: the graceful offline hint.
    expect(result.isError).toBeFalsy();
    expect((result.data as { configured: boolean }).configured).toBe(false);
  });
});

/* -------------------------------------------------- action.yml hardening ---- */

describe('action.yml — no workspace report, no @latest', () => {
  const action = readFileSync(resolve(process.cwd(), 'action.yml'), 'utf8');

  it('never writes the report into the workspace', () => {
    expect(action).not.toContain('> pitcheye-report.json');
    expect(action).toContain('RUNNER_TEMP');
    expect(action).toContain('mktemp');
  });

  it('never require()s a report file', () => {
    expect(action).not.toMatch(/require\(["']\.\/pitcheye-report/);
    expect(action).toContain('JSON.parse(fs.readFileSync(process.env.REPORT_PATH');
  });

  it('installs an exact version, never @latest', () => {
    expect(action).not.toContain('@pitcheye/check@latest');
    expect(action).toContain('@pitcheye/check@${INPUT_VERSION}');
    expect(action).toMatch(/default: '0\.5\.0'/);
  });

  it('passes -- before the base ref in git fetch', () => {
    expect(action).toContain('git fetch --no-tags --depth=1 origin -- "${INPUT_BASE_REF}"');
  });
});
