/**
 * Plugin-manifest contract tests.
 *
 * Six hand-written JSON files now describe how this repository installs as a
 * plugin on four hosts. They are the easiest thing in the repo to let rot: no
 * compiler touches them, and a wrong version or a missing `source` directory
 * fails as a confusing install error for a user, not as a red CI build.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { allRules } from '@pitcheye/core';

const HERE = __dirname;
const ROOT = resolve(HERE, '../../../..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');
const json = <T>(rel: string) => JSON.parse(read(rel)) as T;

const MCP_ARGS = ['-y', '@pitcheye/mcp'];
const VERSION = '0.4.0';

describe('root plugin manifests', () => {
  it('.grok-plugin/plugin.json identifies the plugin', () => {
    const plugin = json<{
      name: string;
      version: string;
      description: string;
      author: { name: string; email: string };
      homepage: string;
      license: string;
    }>('.grok-plugin/plugin.json');
    expect(plugin.name).toBe('pitcheye');
    expect(plugin.version).toBe(VERSION);
    expect(plugin.description.length).toBeGreaterThan(40);
    expect(plugin.author.name).toBe('PitchEye LLC');
    expect(plugin.author.email).toBe('travis@pitcheye.ai');
    expect(plugin.homepage).toBe('https://pitcheye.dev');
    expect(plugin.license).toBe('MIT');
  });

  it('.mcp.json starts the same server every other host starts', () => {
    const cfg = json<{ mcpServers: Record<string, { command: string; args: string[] }> }>('.mcp.json');
    expect(cfg.mcpServers.pitcheye).toEqual({ command: 'npx', args: MCP_ARGS });
  });

  it('skills/pitcheye/SKILL.md teaches the full loop', () => {
    const skill = read('skills/pitcheye/SKILL.md');
    for (const tool of ['check_repo', 'check_diff', 'explain_rule', 'verify_fix']) {
      expect(skill, `skill does not mention ${tool}`).toContain(tool);
    }
    // The step that makes the loop a gate rather than a suggestion.
    expect(skill).toContain('passed');
    // Use the shared constant so the next bump cannot leave this behind.
    expect(skill).toContain(`version: ${VERSION}`);
    expect(skill).toContain('pitcheye-allow');
  });

  it('commands/pitcheye.md is a runnable slash command', () => {
    const cmd = read('commands/pitcheye.md');
    expect(cmd).toMatch(/^---/); // frontmatter
    expect(cmd).toContain('description:');
    expect(cmd).toContain('allowed-tools:');
    for (const tool of ['check_repo', 'explain_rule', 'verify_fix']) expect(cmd).toContain(tool);
  });
});

describe('marketplaces point at directories that exist', () => {
  const cases = [
    { file: '.claude-plugin/marketplace.json', source: './adapters/claude-code', host: 'Claude Code' },
    { file: '.agents/plugins/marketplace.json', source: './adapters/codex', host: 'Codex' },
  ];

  for (const c of cases) {
    it(`${c.host} marketplace → ${c.source}`, () => {
      const market = json<{
        name: string;
        metadata: { version: string };
        plugins: Array<{ name: string; source: string; version: string; homepage: string; license: string }>;
      }>(c.file);
      expect(market.name).toBe('pitcheye');
      expect(market.metadata.version).toBe(VERSION);
      const plugin = market.plugins[0] as (typeof market.plugins)[number];
      expect(plugin.name).toBe('pitcheye');
      expect(plugin.version).toBe(VERSION);
      expect(plugin.source).toBe(c.source);
      expect(plugin.license).toBe('MIT');
      // The source must be a real directory — a typo here is a broken install.
      expect(existsSync(resolve(ROOT, plugin.source)), `${c.source} does not exist`).toBe(true);
    });
  }
});

describe('per-host adapters agree with each other', () => {
  it('ships exactly the four supported hosts and has retired Cursor', () => {
    for (const host of ['claude-code', 'grok-build', 'hermes', 'codex']) {
      expect(existsSync(resolve(ROOT, 'adapters', host)), `missing adapter: ${host}`).toBe(true);
    }
    expect(existsSync(resolve(ROOT, 'adapters/cursor')), 'adapters/cursor was retired in v0.3.0').toBe(false);
  });

  it('every MCP config uses the same command and args', () => {
    for (const rel of ['adapters/claude-code/.mcp.json', '.mcp.json']) {
      const cfg = json<{ mcpServers: Record<string, { command: string; args: string[] }> }>(rel);
      expect(cfg.mcpServers.pitcheye, rel).toEqual({ command: 'npx', args: MCP_ARGS });
    }
    // TOML / YAML hosts: assert the same tokens are present.
    const codex = read('adapters/codex/config.toml');
    expect(codex).toContain('command = "npx"');
    expect(codex).toContain('@pitcheye/mcp');
    const hermes = read('adapters/hermes/config.yaml');
    expect(hermes).toContain('command: npx');
    expect(hermes).toContain('@pitcheye/mcp');
  });

  it('the Claude Code plugin manifest is at the version being released', () => {
    const plugin = json<{ name: string; version: string; license: string }>(
      'adapters/claude-code/.claude-plugin/plugin.json',
    );
    expect(plugin.name).toBe('pitcheye');
    expect(plugin.version).toBe(VERSION);
    expect(plugin.license).toBe('MIT');
  });

  it('the Grok Build adapter documents the root wiring instead of duplicating it', () => {
    const plugin = json<{ name: string; version: string; mcp: { config: string }; skills: string[] }>(
      'adapters/grok-build/plugin.json',
    );
    expect(plugin.name).toBe('pitcheye');
    expect(plugin.version).toBe(VERSION);
    // It must POINT at the root manifests, not carry a second copy of them.
    expect(plugin.mcp.config).toBe('../../.mcp.json');
    expect(plugin.skills).toEqual(['../../skills/pitcheye']);
    expect(existsSync(resolve(ROOT, 'adapters/grok-build', plugin.mcp.config))).toBe(true);
  });

  it('no README advertises Cursor as an installable host', () => {
    // A retirement note is fine and useful; an install row or a path is not.
    for (const rel of ['adapters/README.md', 'README.md']) {
      const text = read(rel);
      expect(text, `${rel} points at the retired adapter dir`).not.toContain('adapters/cursor');
      expect(text, `${rel} still has a Cursor install row`).not.toMatch(/^\|\s*Cursor/m);
    }
  });
});

describe('the skill agrees with the engine', () => {
  it('quotes the real rule count', () => {
    const skill = read('skills/pitcheye/SKILL.md');
    const count = allRules().length;
    expect(count).toBe(66);
    // The description line is what a host shows in its skill list.
    expect(skill).toContain(`${count} deterministic`);
  });

  it('matches the package version everywhere the version appears', () => {
    const pkg = json<{ version: string }>('package.json');
    expect(pkg.version).toBe(VERSION);
    for (const rel of ['packages/core/package.json', 'packages/cli/package.json', 'packages/mcp/package.json']) {
      expect(json<{ version: string }>(rel).version, rel).toBe(VERSION);
    }
  });
});
