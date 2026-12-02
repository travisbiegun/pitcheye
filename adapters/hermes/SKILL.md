---
name: pitcheye-guardrails
description: "Use before claiming a cross-stack change is complete: 30 deterministic guardrails for Next.js, Drizzle, Supabase, Clerk, UploadThing and Inngest."
version: 0.1.0
author: PitchEye LLC
license: MIT
platforms: [macos, linux]
metadata:
  hermes:
    tags: [guardrails, static-analysis, nextjs, supabase, clerk, mcp]
---

# PitchEye guardrails

## When to use

Before saying a change is done, and whenever a PR touches auth, database
clients, RLS, webhooks, cron/`maxDuration`, or Inngest functions. Also load it
when an existing check reports something you believe is wrong — `explain_rule`
answers whether it is.

## The loop

1. `check_diff({ path: "." })` — only what you touched. `check_repo` for the whole tree.
2. `explain_rule({ ruleId })` — read `whyItBreaks` and the `bad`/`good` pair
   BEFORE editing. The pair is the fix.
3. Fix the shape the rule names (lifetime, auth boundary, state predicate).
4. `verify_fix({ path: ".", ruleIds: [...] })` — it returns `{ passed }`.
   Never report success without `passed: true`.
5. `check_repo` once more: a fix for one rule must not trip another.

## Rules that are usually the real bug

- `db/per-request-client` — a client built in a request path leaks a pooler slot.
- `clerk/unprotected-mutation` — a write reachable without a session.
- `webhooks/unverified-signature` — a webhook that trusts the body.
- `inngest/non-deterministic-outside-step` — work that re-runs on every replay.

## Suppressing

`// pitcheye-allow: <ruleId>` on the finding line or the line above, with a
reason. `// pitcheye-allow-file: <pack>` in the first five lines. An intentional
public endpoint is a true positive — annotate it rather than weakening the rule.
