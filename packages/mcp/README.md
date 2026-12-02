# `@pitcheye/mcp`

Native stdio MCP server for [PitchEye](https://pitcheye.dev) — gives Claude Code, Hermes, Codex, and Cursor direct access to PitchEye's 30 cross-stack guardrail rules (`clerk`, `supabase-auth`, `db`, `vercel`, `webhooks`, `inngest`).

## Quickstart

```bash
npx -y @pitcheye/mcp
```

### MCP Config (`.mcp.json` / Cursor / Claude Code / Codex / Hermes)

```json
{
  "mcpServers": {
    "pitcheye": {
      "command": "npx",
      "args": ["-y", "@pitcheye/mcp"]
    }
  }
}
```

## Tools Exposed
- `check_repo` — Scan a repository or pack subset and return structured findings with `whyItBreaks` + `suggestedFix`.
- `check_diff` — Scan only git-modified files against `HEAD` (or a base ref).
- `explain_rule` — Return full failure mode, bad/good code examples, and docs link for any rule ID.
- `verify_fix` — Targeted re-run on previously failing rules to confirm a repair before committing.

## Links
- **Docs & 30 Rule Catalog:** https://pitcheye.dev/rules
- **CLI:** `npx @pitcheye/check`
- **Source:** https://github.com/travisbiegun/pitcheye
- **License:** MIT
