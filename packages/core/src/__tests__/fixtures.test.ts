/**
 * The fixture harness.
 *
 * `fixtures/manifest.json` is the contract with the rule catalog: every case
 * declares a file, the rule it must be caught by, and (usually) the exact line.
 * This suite is data-driven — adding a case to the JSON adds a test here, with
 * no code change — and it scans the fixture tree as ONE repo, because several
 * rules are cross-file (Supabase session refresh is only a bug in a repo that
 * uses @supabase/ssr).
 *
 * The two things it proves, which no amount of source-shape assertion can:
 *   1. every `shouldTrigger` case is caught, on the declared line, by the
 *      declared rule (no "something fired" credit);
 *   2. every `shouldTrigger: false` case produces ZERO findings for that rule —
 *      that is the false-positive floor.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../engine.js';
import { allRules, packOfRuleId, ruleById } from '../registry.js';
import type { Finding, PackId, ScanResult } from '../types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const FIXTURES_DIR = resolve(REPO_ROOT, 'fixtures');

type ManifestCase = {
  id?: string;
  ruleId: string;
  file: string;
  shouldTrigger: boolean;
  expectedLine?: number | null;
  expectedSnippet?: string | null;
  note?: string;
};

type Manifest = {
  version?: string;
  cases: ManifestCase[];
};

// All six packs, all 30 rules — the complete v1.0 catalog.
const SPRINT_PACKS: PackId[] = [
  'clerk',
  'supabase-auth',
  'db',
  'vercel',
  'webhooks',
  'inngest',
  'expo',
  'db-deep',
  'nextjs-deep',
  'integrations',
];
const manifest = JSON.parse(readFileSync(resolve(FIXTURES_DIR, 'manifest.json'), 'utf8')) as Manifest;

/** Cases for the packs this sprint implements. */
const sprintCases = manifest.cases.filter((c) => SPRINT_PACKS.includes(packOf(c.ruleId)));

/**
 * The pack that OWNS a rule, resolved the way the registry resolves it.
 *
 * A rule id is namespaced by the vendor the defect lives in (`nextjs/*`,
 * `uploadthing/*`), not by its pack, so reading the first path segment would
 * assert the wrong pack for 4 of the 30 rules.
 */
function packOf(ruleId: string): PackId {
  const pack = packOfRuleId(ruleId);
  if (!pack) throw new Error(`no pack owns rule ${ruleId}`);
  return pack;
}

let result: ScanResult;
let byFileRule: Map<string, Finding[]>;

beforeAll(async () => {
  result = await scan({ root: FIXTURES_DIR, packs: SPRINT_PACKS });
  byFileRule = new Map();
  for (const f of result.findings) {
    const key = `${f.file}::${f.ruleId}`;
    const list = byFileRule.get(key) ?? [];
    list.push(f);
    byFileRule.set(key, list);
  }
});

function hitsFor(c: ManifestCase): Finding[] {
  return byFileRule.get(`${c.file}::${c.ruleId}`) ?? [];
}

describe('fixture manifest integrity', () => {
  it('covers all 66 rules of the v0.4.0 catalog', () => {
    const covered = new Set(sprintCases.map((c) => c.ruleId));
    expect(covered.size).toBe(66);
    for (const ruleId of covered) {
      const group = sprintCases.filter((c) => c.ruleId === ruleId);
      expect(group.some((c) => c.shouldTrigger), `${ruleId} has no positive case`).toBe(true);
      // Every rule but `vercel/env-parity-drift` ships a negative fixture too.
      // The gap is real and disclosed: that rule's false-positive floor is
      // pinned in `regressions.test.ts` instead of here.
      if (ruleId !== 'vercel/env-parity-drift') {
        expect(group.some((c) => !c.shouldTrigger), `${ruleId} has no negative case`).toBe(true);
      }
    }
  });

  it('has the full 138-case catalog', () => {
    expect(sprintCases.length).toBe(138);
    expect(manifest.cases.length).toBe(138);
  });

  it('the engine registers exactly the rules the manifest describes', () => {
    const registered = new Set(allRules().map((r) => r.meta.ruleId));
    const covered = new Set(manifest.cases.map((c) => c.ruleId));
    expect([...covered].sort()).toEqual([...registered].sort());
  });
});

describe('every positive case is caught, by the right rule, on the right line', () => {
  const positives = sprintCases.filter((c) => c.shouldTrigger);

  it(`has ${positives.length} positive cases`, () => {
    expect(positives.length).toBeGreaterThan(0);
  });

  for (const c of positives) {
    it(`${c.ruleId} → ${c.file}${c.expectedLine ? `:${c.expectedLine}` : ''}`, () => {
      const hits = hitsFor(c);
      expect(hits.length, `no finding for ${c.ruleId} in ${c.file}`).toBeGreaterThan(0);

      // Exactly one finding per positive case: a rule that reports the same
      // defect twice is as unusable as one that misses it.
      expect(hits.length, `duplicate findings: ${JSON.stringify(hits.map((h) => h.line))}`).toBe(1);

      const hit = hits[0] as Finding;
      // Severity comes from the RULE, so this asserts the finding carried the
      // rule's own severity rather than a hardcoded copy that rots.
      const declared = ruleById(c.ruleId);
      expect(declared, `rule not registered: ${c.ruleId}`).toBeDefined();
      expect(hit.severity).toBe(declared?.meta.severity);
      expect(hit.pack).toBe(packOf(c.ruleId));
      expect(hit.whyItBreaks.length).toBeGreaterThan(20);
      expect(hit.suggestedFix.length).toBeGreaterThan(20);
      expect(hit.docsUrl).toContain('pitcheye.dev');

      if (typeof c.expectedLine === 'number') {
        expect(hit.line, `expected line ${c.expectedLine}, got ${hit.line}`).toBe(c.expectedLine);
      }
      if (typeof c.expectedSnippet === 'string' && c.expectedSnippet.length > 0) {
        const lineText = readFileSync(resolve(FIXTURES_DIR, c.file), 'utf8').split('\n')[hit.line - 1] ?? '';
        expect(lineText, `line ${hit.line} does not contain ${JSON.stringify(c.expectedSnippet)}`).toContain(
          c.expectedSnippet,
        );
      }
    });
  }
});

describe('every negative case is clean — the false-positive floor', () => {
  const negatives = sprintCases.filter((c) => !c.shouldTrigger);

  it(`has ${negatives.length} negative cases`, () => {
    expect(negatives.length).toBeGreaterThan(0);
  });

  for (const c of negatives) {
    it(`${c.ruleId} must not fire on ${c.file}`, () => {
      const hits = hitsFor(c);
      expect(
        hits.map((h) => `${h.file}:${h.line} ${h.ruleId} ${h.message}`),
        `${c.ruleId} fired on a GOOD fixture`,
      ).toEqual([]);
    });
  }
});

describe('the whole fixture tree: zero cross-rule false positives', () => {
  it('reports exactly the expected findings (one per positive case)', () => {
    const positives = sprintCases.filter((c) => c.shouldTrigger);
    expect(result.findings.length).toBe(positives.length);
  });

  it('every reported finding maps back to a manifest positive case', () => {
    const expected = new Set(
      sprintCases.filter((c) => c.shouldTrigger).map((c) => `${c.file}::${c.ruleId}::${c.expectedLine ?? ''}`),
    );
    for (const f of result.findings) {
      const key = `${f.file}::${f.ruleId}::${f.line}`;
      expect(expected.has(key), `unexpected finding not in the manifest: ${key}`).toBe(true);
    }
  });

  it('scans the fixture tree quickly (deterministic engine, no native deps)', () => {
    expect(result.durationMs).toBeLessThan(5000);
    expect(result.filesScanned).toBeGreaterThan(20);
  });
});
