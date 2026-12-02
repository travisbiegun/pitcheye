/**
 * The rule registry.
 *
 * Ordering matters only for output stability: findings are sorted by
 * (file, line, ruleId) before serialization, so a rule's registration order can
 * never change a snapshot. Packs are registered explicitly (no filesystem
 * autoloading) so a published tarball cannot silently lose a pack.
 */
import type { PackId, Rule } from './types.js';
import { clerkRules } from './rules/clerk.js';
import { supabaseAuthRules } from './rules/supabase-auth.js';
import { dbRules } from './rules/db.js';
import { vercelRules } from './rules/vercel.js';
import { webhooksRules } from './rules/webhooks.js';
import { inngestRules } from './rules/inngest.js';
import { expoRules } from './rules/expo.js';
import { dbDeepRules } from './rules/db-deep.js';
import { nextjsDeepRules } from './rules/nextjs-deep.js';
import { integrationsRules } from './rules/integrations.js';

export const PACKS: readonly PackId[] = [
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
] as const;

/**
 * Packs implemented today — all ten, 66 rules (v0.4.0: the complete catalog).
 *
 * This list is what `pitcheye-check` runs by default. A pack id in `PACKS` with
 * no rules here is Planned and must stay visibly unimplemented rather than
 * reporting a clean gate for rules that never ran.
 */
export const IMPLEMENTED_PACKS: readonly PackId[] = [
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
] as const;

const ALL_RULES: Rule[] = [
  ...clerkRules,
  ...supabaseAuthRules,
  ...dbRules,
  ...vercelRules,
  ...webhooksRules,
  ...inngestRules,
  ...expoRules,
  ...dbDeepRules,
  ...nextjsDeepRules,
  ...integrationsRules,
];

/**
 * ruleId namespaces that belong to each pack.
 *
 * A rule's id is namespaced by the VENDOR the defect lives in (`nextjs/*`,
 * `uploadthing/*`), not by the pack that owns it — `nextjs/client-secret-leak`
 * is a Vercel-platform problem and ships in the `vercel` pack. Enforcing
 * `ruleId.startsWith(pack)` would have forced a misleading rename.
 */
export const RULE_ID_PREFIXES: Record<PackId, readonly string[]> = {
  clerk: ['clerk'],
  'supabase-auth': ['supabase-auth'],
  db: ['db'],
  vercel: ['vercel', 'nextjs'],
  webhooks: ['uploadthing', 'webhooks'],
  inngest: ['inngest'],
  // Pack 7 spans the mobile runtime (`expo/*`) and the shared-code seam
  // (`monorepo/*`): both are one defect family — the Expo app drifting from
  // the web app it shares a repository with.
  expo: ['expo', 'monorepo'],
  // Packs 8-9 keep the `db/*` and `nextjs/*` namespaces: they are deeper rules
  // about the same vendors, split into their own pack so a project can adopt
  // the shallow gate first and the deep one after.
  'db-deep': ['db'],
  'nextjs-deep': ['nextjs'],
  // Pack 10 spans five vendor namespaces, two of which (`inngest/`,
  // `uploadthing/`) already belong to packs 6 and 5. Exact rule ownership wins
  // (see `packOfRuleId`), so `inngest/event-payload-unvalidated` resolves here
  // while `inngest/nested-step-run` still resolves to `inngest`.
  integrations: ['resend', 'stripe', 'ai', 'inngest', 'uploadthing'],
};

/**
 * Pack that owns a rule id, or undefined when the namespace is unknown.
 *
 * EXACT rule ownership first, then the namespace as a fallback. Prefix-only
 * resolution broke the moment two packs shared a namespace: `db/*` belongs to
 * both `db` and `db-deep`, so whichever pack was listed first silently claimed
 * every rule in the other — and the import-time uniqueness assertion then threw
 * on a correct registration.
 */
export function packOfRuleId(ruleId: string): PackId | undefined {
  const exact = ALL_RULES.find((r) => r.meta.ruleId === ruleId);
  if (exact) return exact.meta.pack;

  const prefix = ruleId.split('/')[0] ?? '';
  for (const [pack, prefixes] of Object.entries(RULE_ID_PREFIXES) as Array<[PackId, readonly string[]]>) {
    if (prefixes.includes(prefix)) return pack;
  }
  return undefined;
}

/** Every registered rule, in pack order then registration order. */
export function allRules(): Rule[] {
  return ALL_RULES;
}

/** Rules for the requested packs (all implemented packs when omitted). */
export function rulesForPacks(packs?: PackId[]): Rule[] {
  const wanted = packs && packs.length > 0 ? packs : IMPLEMENTED_PACKS;
  const set = new Set<PackId>(wanted);
  return ALL_RULES.filter((r) => set.has(r.meta.pack));
}

export function ruleById(ruleId: string): Rule | undefined {
  return ALL_RULES.find((r) => r.meta.ruleId === ruleId);
}

/** Throws at import time if two rules claim the same id — a duplicate makes
 *  SARIF results ambiguous and the suppressions file meaningless. */
function assertUniqueRuleIds(rules: Rule[]): void {
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.meta.ruleId)) {
      throw new Error(`Duplicate ruleId registered: ${r.meta.ruleId}`);
    }
    seen.add(r.meta.ruleId);
    const owner = packOfRuleId(r.meta.ruleId);
    if (owner !== r.meta.pack) {
      throw new Error(
        `ruleId "${r.meta.ruleId}" is namespaced for pack "${owner ?? 'unknown'}", not "${r.meta.pack}"`,
      );
    }
  }
}
assertUniqueRuleIds(ALL_RULES);

/** Agent-facing catalogue for `explain_rule` / `pitcheye-check --list-rules`. */
export function catalog(): Array<{
  ruleId: string;
  pack: PackId;
  severity: string;
  title: string;
  whyItBreaks: string;
  suggestedFix: string;
  docsUrl: string;
  signal: string;
  exampleBad?: string;
  exampleGood?: string;
}> {
  return ALL_RULES.map((r) => ({
    ruleId: r.meta.ruleId,
    pack: r.meta.pack,
    severity: r.meta.severity,
    title: r.meta.title,
    whyItBreaks: r.meta.whyItBreaks,
    suggestedFix: r.meta.suggestedFix,
    docsUrl: r.meta.docsUrl,
    signal: r.meta.signal,
    exampleBad: r.meta.exampleBad,
    exampleGood: r.meta.exampleGood,
  }));
}
