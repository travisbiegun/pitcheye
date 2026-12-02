# PitchEye adapters

Four thin distribution manifests that all wrap the SAME MCP server
(`@pitcheye/mcp`). There is no forked rule logic anywhere in this directory — an
adapter is configuration, and if an adapter needed code the answer would be to
fix the server instead.

| Adapter | Directory | Installs as |
| --- | --- | --- |
| Claude Code | `adapters/claude-code/` | plugin (`.claude-plugin/plugin.json`) + `/pitcheye` slash command + pre-commit hook, listed in the root `.claude-plugin/marketplace.json` |
| Grok Build | `adapters/grok-build/` | the repository itself: root `.grok-plugin/plugin.json` + `.mcp.json` + `skills/` + `commands/` |
| Hermes | `adapters/hermes/` | Hub Skill/Plugin (`SKILL.md` + MCP config) |
| Codex CLI | `adapters/codex/` | Skill (`SKILL.md`) + `config.toml` MCP snippet, listed in the root `.agents/plugins/marketplace.json` |

Cursor / Windsurf support was retired in v0.3.0: Grok Build reads the same MCP
server and the same skill, and a host that only needs a JSON snippet does not
need a maintained directory.

## The one command all four reduce to

```bash
npx -y @pitcheye/mcp
```

That is the whole integration. Everything else in these directories is the
per-host spelling of "run this stdio server and give the model its four tools".

## Root manifests (the repository as a remote plugin)

`https://github.com/travisbiegun/pitcheye.git` installs natively on every host
without cloning this directory by hand:

| File | Read by |
| --- | --- |
| `.grok-plugin/plugin.json` | Grok Build — plugin identity + licence |
| `.mcp.json` | any MCP host — starts `npx -y @pitcheye/mcp` |
| `skills/pitcheye/SKILL.md` | Grok Build, Hermes, Codex — the shared workflow |
| `commands/pitcheye.md` | Grok Build, Claude Code — the `/pitcheye` slash command |
| `.claude-plugin/marketplace.json` | Claude Code — marketplace entry → `adapters/claude-code` |
| `.agents/plugins/marketplace.json` | Codex — marketplace entry → `adapters/codex` |

## What the model gets

| Tool | Use it when |
| --- | --- |
| `check_repo` | before claiming a change is complete |
| `check_diff` | on a PR, or to see only what you touched |
| `explain_rule` | you need the failure mode and the bad/good pair before editing |
| `verify_fix` | immediately after a fix — it returns `{ passed }` |

`verify_fix` is the one that changes behaviour: it lets an agent prove its fix
landed instead of asserting it did.

## Keeping adapters honest

`packages/mcp/src/__tests__/plugin-manifests.test.ts` parses every root and
per-host manifest and asserts they agree: one MCP command (`npx -y
@pitcheye/mcp`), version `0.3.0` everywhere it appears, `MIT`, and a marketplace
`source` that points at a directory that exists. Six hand-written JSON files are
exactly the kind of thing that drifts one release after it is written, so a
mismatch fails the suite instead of confusing a user.
