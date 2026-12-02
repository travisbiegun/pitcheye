---
name: pitcheye-guardrails
description: Cross-stack guardrails for Next.js + Drizzle + Supabase + Clerk + UploadThing + Inngest. Use before reporting a change complete.
---

# PitchEye guardrails (Codex CLI)

PitchEye is an MCP server with four tools. Reach for it any time a change
touches auth, a database client, RLS, a webhook, a cron, or an Inngest function.

1. `check_diff` (or `check_repo`) → findings.
2. `explain_rule` → the production failure and a bad/good pair.
3. Fix the shape, not the symptom.
4. `verify_fix` → `{ passed }`. Do not claim success without it.

A finding carries `whyItBreaks` and `suggestedFix`: you should never need to
open the docs. If you do, `docsUrl` is on every finding.
