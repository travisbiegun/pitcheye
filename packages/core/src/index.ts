/**
 * `@pitcheye/core` public surface.
 *
 * Everything downstream (CLI today; MCP server and GitHub Check next) imports
 * from here and nowhere else, so the engine can be refactored without breaking
 * a consumer.
 */
export type {
  Finding,
  FindingDraft,
  PackId,
  RepoFacts,
  Rule,
  RuleMeta,
  ScanOptions,
  ScanResult,
  Severity,
} from './types.js';

export {
  computeRepoFacts,
  discoverFiles,
  makeContext,
  scan,
  summarize,
  toPosix,
} from './engine.js';

export { allRules, catalog, IMPLEMENTED_PACKS, PACKS, ruleById, rulesForPacks } from './registry.js';

export {
  toJsonReport,
  toSarif,
  toText,
  sarifLevel,
  TOOL_NAME,
  TOOL_VERSION,
} from './serializer.js';
export type { JsonReport, SarifLevel, SarifLog, SarifResult, SarifRule } from './serializer.js';

export { splitSqlStatements } from './rules/db.js';
