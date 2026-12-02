---
name: pitcheye
description: "Catch cross-stack bugs before claiming a change is done: 66 deterministic rules for Next.js, Drizzle, Supabase, Clerk, Stripe, Resend, UploadThing, Inngest and Expo."
version: 0.4.0
author: PitchEye LLC
license: MIT
platforms: [macos, linux]
metadata:
  hermes:
    tags: [guardrails, static-analysis, nextjs, supabase, clerk, stripe, expo]
    install: npx skills add travisbiegun/pitcheye
---

# PitchEye

66 deterministic rules over one local CLI. No credentials, no network, no
telemetry: the analysis is a static pass over your working tree, so it is safe to
run on any checkout, in any agent, at any time.

Works identically in Hermes, Claude Code, Codex and Grok Build — this skill is
the workflow; the CLI (optionally with an MCP server) is the tool.

## When to use

Before you say a change is complete, and specifically when the diff touches:

- auth, sessions, or a role/permission check
- a database client, query, migration, or RLS policy
- a webhook, cron, `maxDuration`, or an Inngest function
- Stripe (amounts, transfers, idempotency), Resend (sender domain), the AI SDK
  (token/step ceilings, prompt construction), UploadThing
- the Expo app, or code shared between it and the web app

## The loop

```bash
npx -y @pitcheye/check --changed-only --json
```

1. Run it. `--changed-only` scopes to your diff; drop the flag for the whole repo
   (still under 4s on a 500-file monorepo). Exit `1` means at least one `error`.
2. For each finding, read `whyItBreaks` and `suggestedFix`. They are complete —
   you should not need the docs. For the bad/good pair, `explain_rule({ ruleId })`
   returns the same content plus a code example of each.
3. Fix the shape the rule names: connection lifetime, trust boundary, tenant
   predicate, awaited Promise, server-side price. Not the symptom.
4. Re-run the same command. **Do not report success until it exits 0**, or the
   only remaining findings are ones you annotated deliberately.

Optional, when the MCP server is available
(`claude mcp add pitcheye -- npx -y @pitcheye/mcp`):

- `check_repo({ path, changedOnly })` — the same scan, structured.
- `check_diff({ path, baseRef })` — what a PR gate sees.
- `explain_rule({ ruleId })` — failure mode + bad/good pair + docs link.
- `verify_fix({ path, ruleIds })` → `{ passed }` — the boolean that closes the loop.

Without MCP the CLI is enough: `--json` returns the same findings.

## Reading a finding

```json
{
  "ruleId": "db/per-request-client",
  "pack": "db",
  "severity": "error",
  "file": "apps/web/src/app/api/x/route.ts",
  "line": 6,
  "message": "…",
  "whyItBreaks": "the production failure",
  "suggestedFix": "the edit",
  "docsUrl": "https://pitcheye.dev/rules/db-per-request-client"
}
```

## Suppressing

`// pitcheye-allow: <ruleId>` on the finding line or the line above, **with a
reason**. `// pitcheye-allow-file: <pack>` in the first five lines.

An intentionally public endpoint (a waitlist form, a referral submission) is a
true positive — annotate it and continue. Never weaken or disable a rule to make
a gate pass.

## Scope it when the repo is not one of these stacks

`--pack clerk,db` limits the run. Packs: `clerk`, `supabase-auth`, `db`,
`vercel`, `webhooks`, `inngest`, `expo`, `db-deep`, `nextjs-deep`,
`integrations`. An unknown pack name exits `2` rather than silently running the
defaults.
