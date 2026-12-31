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
  type SignatureComparator,
} from "./ranking.js";
import type { GroupTable } from "./queryGroups.js";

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
  if (plan.depthMode === "certified") {
    return {
      mode: "certified",
      certified: rankGroupsCertified(table, compareSignatures, {
        limit: plan.limit,
        relatedLimit: plan.relatedLimit,
        strategy: plan.strategy,
      }),
    };
  }
  return {
    mode: "uniform",
    order: rankGroups(table, compareSignatures, hintFor(table), Math.max(plan.limit, plan.relatedLimit)),
  };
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
