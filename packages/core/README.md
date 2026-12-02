# `@pitcheye/core`

Deterministic cross-stack rule engine (TypeScript AST + SQL + JSON + `.env`) powering [PitchEye](https://pitcheye.dev).

Catches **30 cross-vendor failure modes across 6 stack packs** (`clerk`, `supabase-auth`, `db`, `vercel`, `webhooks`, `inngest`) in `<3s` locally with zero production credentials and zero native dependencies.

## Install

```bash
npm install @pitcheye/core
# or run the CLI directly:
npx @pitcheye/check
```

## Usage

```ts
import { scan, catalog, toSarif } from '@pitcheye/core';

const result = scan({ rootDir: process.cwd() });
console.log(result.summary, result.findings);
```

## Links
- **Docs & 30 Rule Catalog:** https://pitcheye.dev/rules
- **CLI:** `@pitcheye/check`
- **MCP Server:** `@pitcheye/mcp`
- **Source:** https://github.com/travisbiegun/pitcheye
- **License:** MIT
