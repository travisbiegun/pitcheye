/**
 * Output serializers.
 *
 * Three consumers, three shapes:
 *   - `--json`  → the agent contract (Finding[] + summary). Stable keys, no
 *                 prose, so a model can branch on `summary.failed`.
 *   - `--sarif` → SARIF v2.1.0 so GitHub code scanning can annotate the PR.
 *   - default   → terminal text a human reads in five seconds.
 */
import type { Finding, Severity } from './types.js';

export type JsonReport = {
  tool: string;
  version: string;
  root: string;
  filesScanned: number;
  durationMs: number;
  summary: {
    error: number;
    warn: number;
    info: number;
    total: number;
    failed: boolean;
  };
  findings: Finding[];
};

export const TOOL_NAME = 'pitcheye-check';
export const TOOL_VERSION = '0.4.0';

export function toJsonReport(input: {
  root: string;
  filesScanned: number;
  durationMs: number;
  findings: Finding[];
  summary: JsonReport['summary'];
}): JsonReport {
  return {
    tool: TOOL_NAME,
    version: TOOL_VERSION,
    root: input.root,
    filesScanned: input.filesScanned,
    durationMs: input.durationMs,
    summary: input.summary,
    findings: input.findings,
  };
}

/* ------------------------------------------------------------------ SARIF -- */

export type SarifLevel = 'error' | 'warning' | 'note' | 'none';

export type SarifRule = {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  help: { text: string; markdown: string };
  helpUri: string;
  defaultConfiguration: { level: SarifLevel };
  properties: { pack: string; tags: string[] };
};

export type SarifResult = {
  ruleId: string;
  ruleIndex: number;
  level: SarifLevel;
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string; uriBaseId?: string };
      region: { startLine: number };
    };
  }>;
  properties: { pack: string; whyItBreaks: string; suggestedFix: string };
};

export type SarifLog = {
  $schema: string;
  version: '2.1.0';
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: SarifRule[];
      };
    };
    results: SarifResult[];
    properties: { filesScanned: number; durationMs: number };
  }>;
};

export function sarifLevel(severity: Severity): SarifLevel {
  switch (severity) {
    case 'error':
      return 'error';
    case 'warn':
      return 'warning';
    default:
      return 'note';
  }
}

/**
 * Build a SARIF v2.1.0 log.
 *
 * `rules` is deduplicated and its order defines `ruleIndex`, so a consumer that
 * groups by rule gets a stable taxonomy — GitHub uses exactly that to build the
 * "Rules" sidebar of a code-scanning run.
 */
export function toSarif(input: {
  findings: Finding[];
  filesScanned: number;
  durationMs: number;
  /** Full rule catalogue so clean runs still publish their taxonomy. */
  catalog?: Array<{
    ruleId: string;
    pack: string;
    severity: Severity;
    title: string;
    whyItBreaks: string;
    suggestedFix: string;
    docsUrl: string;
  }>;
}): SarifLog {
  const catalogEntries = input.catalog ?? [];
  const byId = new Map<string, SarifRule>();
  const order: string[] = [];

  const register = (f: {
    ruleId: string;
    pack: string;
    severity: Severity;
    title?: string;
    whyItBreaks: string;
    suggestedFix: string;
    docsUrl: string;
  }): void => {
    if (byId.has(f.ruleId)) return;
    order.push(f.ruleId);
    byId.set(f.ruleId, {
      id: f.ruleId,
      name: f.ruleId.replace(/[/-]/g, '_'),
      shortDescription: { text: f.title ?? f.ruleId },
      fullDescription: { text: f.whyItBreaks },
      help: {
        text: `${f.whyItBreaks}\n\nFix: ${f.suggestedFix}`,
        markdown: `**Why it breaks:** ${f.whyItBreaks}\n\n**Fix:** ${f.suggestedFix}\n\n[Rule docs](${f.docsUrl})`,
      },
      helpUri: f.docsUrl,
      defaultConfiguration: { level: sarifLevel(f.severity) },
      properties: { pack: f.pack, tags: ['security', f.pack] },
    });
  };

  for (const entry of catalogEntries) register(entry);
  for (const f of input.findings) register(f);

  const indexOf = new Map(order.map((id, i) => [id, i] as const));

  const results: SarifResult[] = input.findings.map((f) => ({
    ruleId: f.ruleId,
    ruleIndex: indexOf.get(f.ruleId) ?? 0,
    level: sarifLevel(f.severity),
    message: { text: `${f.message}\n\nWhy: ${f.whyItBreaks}\nFix: ${f.suggestedFix}` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: f.file, uriBaseId: '%SRCROOT%' },
          region: { startLine: f.line },
        },
      },
    ],
    properties: { pack: f.pack, whyItBreaks: f.whyItBreaks, suggestedFix: f.suggestedFix },
  }));

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'PitchEye',
            version: TOOL_VERSION,
            informationUri: 'https://pitcheye.dev',
            rules: order.map((id) => byId.get(id) as SarifRule),
          },
        },
        results,
        properties: { filesScanned: input.filesScanned, durationMs: input.durationMs },
      },
    ],
  };
}

/* ------------------------------------------------------------------ text --- */

const SEV_LABEL: Record<Severity, string> = {
  error: 'error',
  warn: 'warn',
  info: 'info',
};

export function toText(input: {
  findings: Finding[];
  filesScanned: number;
  durationMs: number;
  summary: { error: number; warn: number; info: number; total: number; failed: boolean };
}): string {
  const lines: string[] = [];
  for (const f of input.findings) {
    lines.push(`${f.file}:${f.line}  ${SEV_LABEL[f.severity].padEnd(5)}  ${f.ruleId}`);
    lines.push(`  ↳ ${f.message}`);
    lines.push(`  fix: ${f.suggestedFix}`);
    lines.push('');
  }
  const { error, warn, info, total } = input.summary;
  lines.push(
    `${total} finding${total === 1 ? '' : 's'} (${error} error, ${warn} warn, ${info} info) across ${input.filesScanned} files in ${input.durationMs}ms`,
  );
  if (total === 0) lines.push('PitchEye: clean.');
  return lines.join('\n');
}
