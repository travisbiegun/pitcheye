---
description: Run the PitchEye cross-stack gate and fix what it finds, then prove the fix with verify_fix
allowed-tools: Bash, Read, Edit, Write, mcp__pitcheye__check_diff, mcp__pitcheye__check_repo, mcp__pitcheye__explain_rule, mcp__pitcheye__verify_fix
---

Run the PitchEye guardrails over this repository and repair every `error`.

1. `check_repo({ path: ".", changedOnly: true })`.
2. For each finding, call `explain_rule({ ruleId })` and read `whyItBreaks`,
   `bad` and `good` before editing anything. The bad/good pair is the fix.
3. Apply the fix. Change the lifetime/auth/state shape the rule names — do not
   add a suppression comment unless the code is intentionally public (then use
   `// pitcheye-allow: <ruleId>` on the line above, with a reason).
4. Call `verify_fix({ path: ".", ruleIds: [...] })` with the rule ids you fixed.
   Do not report success unless it returns `passed: true`.
5. Re-run `check_repo` once at the end: a fix for one rule must not trip another.

Report the rules you fixed, the ones you deliberately did not, and why.
