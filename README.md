# PitchEye NextGen (`pitcheye.dev`)

Cross-stack guardrail gate, MCP server, and agent-debugging visibility platform for the `Vercel + Supabase/Neon + Drizzle + Clerk + UploadThing + Inngest + Expo` ecosystem.

- **Approved Phase 1 Spec:** `docs/PHASE1-SPEC.md`
- **Rule catalog (58 rules, 9 packs):** `docs/RULE-CATALOG-V1-30.md` + Packs 7-9
- **Synthetic fixtures (122 cases / 9 packs):** `fixtures/manifest.json`
- **Packages:** `@pitcheye/core` (engine), `@pitcheye/check` (CLI), `@pitcheye/mcp` (stdio MCP server), `@pitcheye/web` (`pitcheye.dev`)
- **Plugins:** Claude Code, Grok Build, Hermes and Codex — this repo installs as a remote plugin on all four (`adapters/`), all over the same MCP server
- **CI:** `action.yml` (composite GitHub Action) + `.github/workflows/{ci,code-scanning}.yml`

## pitcheye.dev (`apps/web`)

Next.js 15 App Router, built from `docs/design/*`. Every number, slug, severity
and paragraph is read from the live `@pitcheye/core` registry at build time —
nothing is typed twice, so the docs cannot drift from the engine.

| Route | What it is |
| --- | --- |
| `/` | hero + install tabs for all four hosts, live diagnostic panel, filterable 58-rule catalog, open-core pricing |
| `/rules` | the catalog index, grouped by pack |
| `/rules/[slug]` | one statically generated page per rule — `whyItBreaks`, bad vs good, `suggestedFix`, copyable CLI + MCP JSON. Every `docsUrl` the engine emits resolves here |
| `/.well-known/search` | machine index: site, MCP install, all 58 rules. `?q=` filters; `Accept: text/markdown` returns Markdown; `QUERY` (RFC 10008) is translated to GET in middleware because Next 400s unknown methods before any route module runs |
| `/sitemap.xml`, `/robots.txt` | every rule URL plus `/` and `/rules` |

`Accept: text/markdown` on `/rules/<slug>` is negotiated in `src/middleware.ts`
and served by `/api/md/rules/<slug>` — a Next page cannot change its own content
type, and agents should not have to render React to read a rule.

## Status: all 58 rules, all 9 packs (v0.3.0)

| Pack | Rules | Rules ids |
| --- | --- | --- |
| `clerk` | 5 | `clerk/*` |
| `supabase-auth` | 5 | `supabase-auth/*` |
| `db` | 7 | `db/*` |
| `vercel` | 5 | `vercel/*`, `nextjs/*` |
| `webhooks` | 4 | `uploadthing/*`, `webhooks/*` |
| `inngest` | 4 | `inngest/*` |
| `expo` | 8 | `expo/*`, `monorepo/*` |
| `db-deep` | 10 | `db/*` |
| `nextjs-deep` | 10 | `nextjs/*` |

**58 rules, 122/122 synthetic cases: 62 positive caught on the exact declared line, 60 negative with zero findings.**
A rule id is namespaced by the VENDOR the defect lives in, not by the pack that owns
it — `nextjs/client-secret-leak` is a Vercel-platform problem and ships in the
`vercel` pack, and Pack 7 spans `expo/*` (mobile runtime) and `monorepo/*` (the
shared-code seam). `RULE_ID_PREFIXES` in `registry.ts` is the authority, and the
CLI's `--pack` list is derived from it — a hardcoded copy once made `--pack expo`
a usage error the day the pack shipped.

## MCP server

```bash
node packages/mcp/dist/index.js     # stdio, speaks MCP 2024-11-05
```

| Tool | Answers |
| --- | --- |
| `check_repo({ path, packs?, changedOnly? })` | full audit of a repo/subtree |
| `check_diff({ path, baseRef?, packs? })` | only files that differ from a ref, plus the file list it considered |
| `explain_rule({ ruleId })` | failure mode + bad/good code pair + docs link (no ruleId → the catalog) |
| `verify_fix({ path, ruleIds })` | **`{ passed: boolean }`** for the rules that were failing — the loop-closer before a commit |

Every tool delegates to `@pitcheye/core`; none re-implements a rule, so the CLI,
the GitHub Check and the MCP server cannot drift apart.

## Quick start

```bash
pnpm install
pnpm build          # tsc -b core/cli/mcp, then next build for apps/web
pnpm test           # vitest — 162 tests across 5 suites
pnpm typecheck      # strict, project references + apps/web
```

```bash
node packages/cli/dist/index.js . --pack clerk,db
node packages/cli/dist/index.js . --json                  # agent contract
node packages/cli/dist/index.js . --sarif > out.sarif      # GitHub code scanning
node packages/cli/dist/index.js . --changed-only --ci      # PR gate
node packages/cli/dist/index.js --list-rules
```

Exit codes are the product: `0` no `error` findings, `1` at least one, `2` usage
error. An unknown `--pack` name exits `2` — a typo must never let a gate pass
that ran none of the packs anyone asked for.

## Output contract

Every finding carries the four things an agent needs to repair it in one turn:

```json
{
  "ruleId": "db/per-request-client",
  "pack": "db",
  "severity": "error",
  "file": "apps/web/src/app/api/x/route.ts",
  "line": 6,
  "message": "`createDb()` is constructed inside a request-path function …",
  "whyItBreaks": "Every request opens a new TCP connection that is never …",
  "suggestedFix": "Hoist one module-level client and hand it out through …",
  "docsUrl": "https://pitcheye.dev/rules/db-per-request-client"
}
```

## Design rules that keep this a gate instead of noise

1. **Deterministic, zero native deps.** Parsing is `ts.createSourceFile` per file
   (no `Program`, no type-checking); SQL/config rules are line scanners. Same
   input ⇒ same findings, every run.
2. **Signals are a per-FILE pre-filter.** A file is admitted only if some
   applicable rule's trigger token appears in its raw text; once admitted, every
   applicable rule runs. A stale signal can only cost speed — never hide a finding.
3. **Suppressions are inline and explicit:**
   `// pitcheye-allow: <ruleId|pack|alias>` on the finding line or the line above;
   `// pitcheye-allow-file: <pack>` in the first five lines.
4. **The false-positive floor is tested.** `fixtures.test.ts` asserts every
   `shouldTrigger: false` case produces ZERO findings, and that the whole fixture
   tree reports exactly one finding per positive case — nothing else.
5. **Real-repo regressions are pinned.** `regressions.test.ts` holds what the
   dogfood runs taught: `FOR ALL TO postgres USING (true)` is Supabase's own
   owner-access policy and is NOT exposure; a webhook verifies a signature and is
   NOT an unprotected mutation; a singleton factory calling `postgres()` is the
   fix, not the defect; a client inside `unstable_cache` is once per window, not
   once per request; a guard that returns a 5xx IS fail-fast; and a webhook update
   that writes absolute values (a tombstone) is idempotent by construction.

## Dogfood benchmark

Read-only scan of a 509-file production Next.js 15 + Expo 54 Turborepo, all 58 rules:

```
node packages/cli/dist/index.js <repo> --json
```

- **509 files, 2.16–2.77 s wall clock** (internal 2.43 s), 3 consecutive runs
- **6 findings, 0 false positives:**
  - 2 × `clerk/unprotected-mutation` — `waitlistJoin` and `referrals.submit` are
    `publicProcedure.mutation()` endpoints (intentional public signup forms)
  - 4 × `webhooks/payment-update-missing-idempotency` — signature-verified Stripe
    handlers that transition a state column with only the row id in the `WHERE`
    (an out-of-order replay of `customer.subscription.deleted`/`past_due` can
    clobber a newer subscription state)
- The first 30-rule run produced 12 findings; 6 were noise and each class is now
  fixed and pinned: `return new Response(…, { status: 500 })` read as a silent
  env skip, `identityStatus` missed by a `\bstatus\b` predicate test, and
  absolute-value tombstone writes reported as non-idempotent.
- Sprint-1 baseline for comparison: the first 17-rule run produced 155 findings,
  153 of them noise (hidden scratch dirs, one-off scripts, the singleton factory's
  own body, ISR `unstable_cache` callbacks, owner-role RLS policies).

## GitHub Action

```yaml
permissions:
  contents: read

jobs:
  pitcheye:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./
        with:
          packs: 'clerk,db'          # optional; empty runs all 58 rules
          changed-only: 'true'       # default
          sarif-file: pitcheye.sarif # optional, for code scanning
```

The action writes a job summary with every finding's `whyItBreaks` and
`suggestedFix`, fails on an `error` unless `fail-on-error: false`, and can emit
SARIF v2.1.0 for `github/codeql-action/upload-sarif`. Its own
`changed-only` fetch is what makes a shallow CI clone meaningful.
