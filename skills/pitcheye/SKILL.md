---
name: pitcheye
description: "Use before claiming a cross-stack change is complete: 58 deterministic guardrails for Next.js, Drizzle, Supabase, Clerk, UploadThing, Inngest and Expo."
version: 0.3.0
author: PitchEye LLC
license: MIT
platforms: [macos, linux]
metadata:
  hermes:
    tags: [guardrails, static-analysis, nextjs, supabase, clerk, expo, mcp]
---

# PitchEye guardrails

Shared by every host that loads this repo as a plugin (Grok Build, Hermes,
Codex). The tools come from the `pitcheye` MCP server (`npx -y @pitcheye/mcp`);
this skill is the workflow around them.

## When to use

Before saying a change is done, and whenever a change touches: auth or session
state, a database client, RLS or a migration, a webhook, a cron or
`maxDuration`, an Inngest function, or the Expo app and its shared code.

## The loop — do not skip step 4

1. `check_diff({ path: "." })` — only what you touched.
   `check_repo({ path: "." })` when you need the whole tree (slower, still <4s).
2. `explain_rule({ ruleId })` — read `whyItBreaks` and the `bad`/`good` pair
   BEFORE editing. The pair is the fix; the message is not the fix.
3. Apply the change the code pair shows. Fix the shape (lifetime, trust
   boundary, state predicate), not the symptom.
4. `verify_fix({ path: ".", ruleIds: [...] })` → returns `{ passed }`.
   Never report success without `passed: true`.
5. Re-run `check_repo` once: a fix for one rule must not trip another.

## What each tool is for

| Tool | Use it when |
| --- | --- |
| `check_repo` | full audit of a repo or subtree |
| `check_diff` | a PR, or "what did I just change" |
| `explain_rule` | before editing; also with no `ruleId` for the 58-rule catalogue |
| `verify_fix` | immediately after a fix — the boolean that closes the loop |

## Suppressing a finding

`// pitcheye-allow: <ruleId>` on the finding line or the line above, **with a
reason**. `// pitcheye-allow-file: <pack>` in the first five lines.

An intentionally public endpoint (a waitlist form, a referral submission) is a
true positive: annotate it and move on. Never weaken a rule to make a gate pass.

## Reading a finding

Every finding carries `ruleId`, `pack`, `severity`, `file`, `line`, `message`,
`whyItBreaks`, `suggestedFix`, `docsUrl`. If you are about to open the docs,
call `explain_rule` instead — it returns the same content with a code pair.
