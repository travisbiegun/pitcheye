#!/usr/bin/env node
/**
 * The stdio MCP server.
 *
 * Transport is `@modelcontextprotocol/sdk`'s stdio pair — the same one Claude
 * Code, Codex, Cursor and Hermes speak. Every tool delegates to `tools.ts`, so
 * the server has no logic of its own beyond schema binding.
 *
 * stdout is the PROTOCOL. Anything diagnostic goes to stderr, or it corrupts the
 * JSON-RPC stream and the client disconnects mid-session.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { TOOL_VERSION } from '@pitcheye/core';
import { checkDiff, checkRepo, explainFailure, explainRule, verifyFix, type ToolResult } from './tools.js';

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

/**
 * Schemas are hand-written rather than derived from zod: MCP clients display
 * `inputSchema` verbatim, so the descriptions are part of the user interface.
 */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'check_repo',
    description:
      'Run PitchEye rules over a repository (or a subtree) and return structured findings. Use before claiming a change is complete. Findings include whyItBreaks and suggestedFix so you can repair them without reading the docs.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative path to the repository root.' },
        packs: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['clerk', 'supabase-auth', 'db', 'vercel', 'webhooks', 'inngest'],
          },
          description: 'Restrict to these packs. Omit to run all 30 rules.',
        },
        changedOnly: {
          type: 'boolean',
          description: 'Only analyse files changed vs HEAD (plus untracked files).',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'check_diff',
    description:
      'Run PitchEye rules over only the files that differ from a base ref (default HEAD). This is the PR gate: fast, scoped, and it reports which files it considered.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the repository root.' },
        baseRef: { type: 'string', description: 'Git ref to diff against (default: HEAD).' },
        packs: { type: 'array', items: { type: 'string' }, description: 'Restrict to these packs.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'explain_rule',
    description:
      'Explain one rule: the production failure it prevents, a bad/good code pair, and the docs link. With no ruleId, returns the full 30-rule catalogue (optionally filtered by pack).',
    inputSchema: {
      type: 'object',
      properties: {
        ruleId: { type: 'string', description: 'e.g. "db/per-request-client". Omit for the catalogue.' },
        pack: { type: 'string', description: 'Filter the catalogue by pack.' },
      },
    },
  },
  {
    name: 'verify_fix',
    description:
      'Re-run only the named rules and return { passed }. Call this after applying a fix, before committing: it answers "are the rules that were failing now clear?" in one boolean.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the repository root.' },
        ruleIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'The rule ids that were previously failing.',
        },
      },
      required: ['path', 'ruleIds'],
    },
  },
  {
    name: 'explain_failure',
    description:
      'Explain a production failure that StackLens collected (Next.js/Vercel + Drizzle/Neon + Clerk + Stripe + Inngest). Returns the stitched cross-vendor timeline, the suspected @pitcheye/core rule, the catalogue fix, and a verify command. Needs PITCHEYE_API_KEY (pe_live_...); without it returns setup instructions instead of failing.',
    inputSchema: {
      type: 'object',
      properties: {
        route: { type: 'string', description: 'Normalized route, e.g. /api/webhooks/stripe' },
        requestId: { type: 'string', description: 'Vendor trace id, e.g. sfo1::9x8k2-1796150530112' },
        incidentId: { type: 'string', description: 'A specific incident id from the dashboard' },
        userIdentifier: {
          type: 'string',
          description: 'A user id or email; hashed server-side and never stored raw',
        },
        sinceMinutes: {
          type: 'number',
          description: 'Look-back window in minutes (1-10080, default 60)',
          minimum: 1,
          maximum: 10080,
        },
      },
      required: [],
    },
  },
];

type Handler = (args: Record<string, unknown>) => Promise<ToolResult<unknown>>;

const HANDLERS: Record<string, Handler> = {
  check_repo: (args) => checkRepo(args as never),
  check_diff: (args) => checkDiff(args as never),
  explain_rule: (args) => explainRule(args as never),
  verify_fix: (args) => verifyFix(args as never),
  explain_failure: (args) => explainFailure(args as never),
};

/** Dispatch one tool call. Exported so tests need no transport. */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult<unknown>> {
  // `Object.hasOwn`: a plain index would resolve `constructor` / `toString` /
  // `__proto__` to a prototype member and "handle" a tool that does not exist
  // (audit PE-PUB-010).
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
  if (!handler) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: `unknown tool: ${name}` }) }],
      data: { error: `unknown tool: ${name}` },
      isError: true,
    };
  }
  return handler(args ?? {});
}

export function createServer(): Server {
  const server = new Server(
    { name: 'pitcheye', version: TOOL_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_DEFINITIONS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const result = await callTool(name, (args ?? {}) as Record<string, unknown>);
    return {
      content: result.content,
      ...(result.isError ? { isError: true } : {}),
    };
  });

  return server;
}

export async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr only: stdout carries the JSON-RPC stream.
  process.stderr.write('pitcheye-mcp: ready (30 rules, 6 packs)\n');
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return /(^|\/)index\.(js|ts)$/.test(entry);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((err: unknown) => {
    process.stderr.write(`pitcheye-mcp: ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}
