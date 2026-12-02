# `@pitcheye/check`

Zero-config pre-merge guardrail CLI for the `Next.js + Vercel + Supabase / Neon + Drizzle + Clerk + UploadThing + Inngest` stack.

Catches **30 cross-vendor bugs across 6 packs** in `<3s` locally — zero production credentials, zero native dependencies, SARIF v2.1.0 + agent-first JSON output.

## Quickstart

```bash
# Scan the current repo
npx @pitcheye/check

# JSON output for coding agents
npx @pitcheye/check --json

# SARIF v2.1.0 for GitHub Code Scanning
npx @pitcheye/check --sarif > pitcheye.sarif

# Scan only git-changed files
npx @pitcheye/check --changed-only

# List all 30 rules
npx @pitcheye/check --list-rules
```

## Links
- **Docs & 30 Rule Catalog:** https://pitcheye.dev/rules
- **MCP Server (Claude Code, Hermes, Codex, Cursor):** `npx -y @pitcheye/mcp`
- **Source:** https://github.com/travisbiegun/pitcheye
- **License:** MIT
