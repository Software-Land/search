/**
 * Group ranking facade (Phase 3).
 *
 * Default depth mode is UNIFORM (production `representativeDepthForOutput`
 * semantics, materialized through rankGroups). Certified depth
 * (rankGroupsCertified, coordinator decision (c): experimental, src/groups
 * only) runs ONLY when the caller passes depthMode:"certified" AND
 * allowCertifiedDepth:true — the plan layer (groupPlan) enforces the same
 * gate, so there is no path that certifies by accident.
 */
import { planGroupQuery, type GroupPlanInput } from "./groupPlan.js";
import {
  rankGroups,
  rankGroupsCertified,
  type CertifiedDepthResult,
  type RankedGroupOrder,
  type RankWithinOrder,
  type SignatureComparator,
} from "./ranking.js";
import { forEachMember, type GroupTable } from "./queryGroups.js";
import type { RetainStrategy } from "./groupPruning.js";

export type { SignatureComparator } from "./ranking.js";

export type GroupRankingResult =
  | { mode: "uniform"; order: RankedGroupOrder }
  | { mode: "certified"; certified: CertifiedDepthResult }
  | { mode: "fail-closed"; reasons: string[] };

export function rankGrouped(
  table: GroupTable,
  compareSignatures: SignatureComparator,
  input: GroupPlanInput,
): GroupRankingResult {
  const plan = planGroupQuery(input);
  if (plan.mode === "fail-closed") return { mode: "fail-closed", reasons: plan.reasons };
  const within: RankWithinOrder = { withinOrder: plan.withinOrder, weakPackEligible: plan.weakPackEligible };
  if (plan.depthMode === "certified") {
    return {
      mode: "certified",
      certified: rankGroupsCertified(table, compareSignatures, {
        limit: plan.limit,
        relatedLimit: plan.relatedLimit,
        strategy: plan.strategy,
        withinOrder: plan.withinOrder,
        weakPackEligible: plan.weakPackEligible,
      }),
    };
  }
  if (plan.limit === 0 && plan.relatedLimit === 0) {
    return {
      mode: "uniform",
      order: rankGroups(table, compareSignatures, hintFor(table), 0, within),
    };
  }
  let memberCount = 0;
  for (let g = 0; g < table.groupCount; g++) memberCount += table.groupLength[g] as number;
  const full = rankGroups(table, compareSignatures, hintFor(table), memberCount, within);
  const depth = uniformOutputDepth(table, full.ordinals, plan.limit, plan.relatedLimit, plan.strategy);
  const order = depth >= full.ordinals.length
    ? full
    : rankGroups(table, compareSignatures, hintFor(table), depth, within);
  return { mode: "uniform", order };
}

export { perSignatureDepths, uniformDepthForDeepest } from "./ranking.js";

import { EVIDENCE_FACT_COUNT, F } from "./types.js";

/** Representative (score, bodyPhraseCount) per signature, derived from the
 * table's first feature set under that signature. rankGroups' ordering keys
 * are per-member from ordinal tables; the hint is retained for signature
 * param compatibility and now returns table-derived values, never stale. */
function hintFor(table: GroupTable): (sigId: number) => { scoreQ6: number; bodyPhraseCount: number } {
  const bySig = new Map<number, { scoreQ6: number; bodyPhraseCount: number }>();
  for (let g = 0; g < table.groupCount; g++) {
    const sid = table.groupSignature[g] as number;
    if (bySig.has(sid)) continue;
    const fid = table.groupFeatureSet[g] as number;
    bySig.set(sid, {
      scoreQ6: table.featureScoreQ6[fid] as number,
      bodyPhraseCount: table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.BODY_PHRASE_COUNT] as number,
    });
  }
  return (sigId) => bySig.get(sigId) ?? { scoreQ6: 0, bodyPhraseCount: 0 };
}

/** Production representativeDepthForOutput: prefix through the deepest required row. */
function uniformOutputDepth(
  table: GroupTable,
  ordinals: number[],
  limit: number,
  relatedLimit: number,
  strategy: RetainStrategy,
): number {
  let maxOrd = table.docCount;
  for (let g = 0; g < table.groupCount; g++) {
    forEachMember(table, g, (ord) => { if (ord + 1 > maxOrd) maxOrd = ord + 1; });
  }
  const relatedOf = new Uint8Array(maxOrd);
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    if ((table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) !== 1) continue;
    forEachMember(table, g, (ord) => { if (ord >= 0 && ord < maxOrd) relatedOf[ord] = 1; });
  }
  let prim = 0, rel = 0, lastRequired = -1;
  for (let i = 0; i < ordinals.length; i++) {
    const ord = ordinals[i] as number;
    const related = ord >= 0 && ord < maxOrd && relatedOf[ord] === 1;
    const primaryEligible = strategy === "none" || strategy === "hybrid" || !related;
    if (primaryEligible && prim < limit) { prim++; lastRequired = i; }
    if (related && rel < relatedLimit) { rel++; lastRequired = i; }
    if (prim >= limit && rel >= relatedLimit) break;
  }
  return lastRequired < 0 ? 0 : lastRequired + 1;
}
