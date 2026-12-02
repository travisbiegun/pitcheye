---
description: Run the PitchEye cross-stack gate over this repo, fix every error, and prove the fix with verify_fix
allowed-tools: Bash, Read, Edit, Write, mcp__pitcheye__check_diff, mcp__pitcheye__check_repo, mcp__pitcheye__explain_rule, mcp__pitcheye__verify_fix
---

Run the PitchEye guardrails and repair every `error` finding.

1. `check_repo({ path: ".", changedOnly: true })`. If the user asked for the whole
   repo, drop `changedOnly`.
2. For EACH finding: `explain_rule({ ruleId })` and read `whyItBreaks`, `bad` and
   `good` before touching code. The bad → good pair is the intended edit.
3. Apply the fix. Repair the shape the rule names — connection lifetime, trust
   boundary, tenant predicate, awaited Promise — never the symptom.
4. `verify_fix({ path: ".", ruleIds: [...] })` with the ids you fixed. If it
   returns `passed: false`, the fix did not land: iterate, do not report success.
5. `check_repo` once more. A fix for one rule must not introduce another.

A suppression (`// pitcheye-allow: <ruleId>`) is only acceptable when the code is
deliberately public, and it must carry a written reason.

Finish by listing: rules fixed, rules deliberately not fixed, and why.
