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
    order: rankGroups(table, compareSignatures, undefined, Math.max(plan.limit, plan.relatedLimit)),
  };
}

export { perSignatureDepths, uniformDepthForDeepest } from "./ranking.js";
