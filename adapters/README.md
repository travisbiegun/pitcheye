# PitchEye adapters

Four thin distribution manifests that all wrap the SAME MCP server
(`@pitcheye/mcp`). There is no forked rule logic anywhere in this directory — an
adapter is configuration, and if an adapter needed code the answer would be to
fix the server instead.

| Adapter | Directory | Installs as |
| --- | --- | --- |
| Claude Code | `adapters/claude-code/` | plugin (`.claude-plugin/plugin.json`) + `/pitcheye` slash command + pre-commit hook |
| Hermes | `adapters/hermes/` | Hub Skill/Plugin (`SKILL.md` + MCP config) |
| Codex CLI | `adapters/codex/` | Skill (`SKILL.md`) + `config.toml` MCP snippet |
| Cursor / Windsurf | `adapters/cursor/` | 1-click MCP deep-link + `.cursorrules` |

## The one command all four reduce to

```bash
npx -y @pitcheye/mcp
```

That is the whole integration. Everything else in these directories is the
per-host spelling of "run this stdio server and give the model its four tools".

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

Each adapter's MCP snippet is checked by `apps/web/src/__tests__/agent-readiness.test.ts`,
which asserts the command string in every config matches `MCP_INSTALL` in
`apps/web/src/lib/catalog.ts` — the same constant the landing page renders. An
adapter that drifts from the landing page is a support ticket, so the test fails
instead.
