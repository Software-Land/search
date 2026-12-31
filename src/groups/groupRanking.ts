/**
 * Group ranking facade (Phase 3; deep-related fix Phase 4-A, review §2d).
 *
 * Default depth mode is UNIFORM (production representativeDepthForOutput
 * semantics). The old facade truncated the global order at
 * max(limit, relatedLimit) BEFORE applying the required-prefix rule, which
 * silently dropped a related neighbour sitting below the truncation point
 * (review S5: related at global rank 51 with limit 10 / relatedLimit 1 was
 * lost). Fixed semantics: compute the FULL global order, then select the
 * required prefix with production accounting (required = first `limit`
 * primary-eligible rows + first `relatedLimit` related rows; depth =
 * deepest required index + 1). Uniform retention then materializes
 * min(depth, size) per signature — reported honestly, never truncated
 * silently.
 *
 * Certified depth (rankGroupsCertified, experimental) runs ONLY with
 * depthMode:"certified" AND allowCertifiedDepth:true (plan-enforced).
 * Strategy "none" is production separate-like accounting and FAILS CLOSED
 * when related rows are present (production precondition).
 */
import { throwIfAborted } from "../cancel.js";
import { planGroupQuery, type GroupPlanInput } from "./groupPlan.js";
import {
  rankGroups,
  rankGroupsCertified,
  type CertifiedDepthResult,
  type RankedGroupOrder,
  type SignatureComparator,
} from "./ranking.js";
import { forEachMember, type GroupTable } from "./queryGroups.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";

export type { SignatureComparator } from "./ranking.js";

export type GroupRankingResult =
  | { mode: "uniform"; order: RankedGroupOrder; requiredOrdinals: number[]; uniformDepth: number }
  | { mode: "certified"; certified: CertifiedDepthResult }
  | { mode: "fail-closed"; reasons: string[] };

/** related-fit per ordinal and any-related scan from the group table. */
function relatedByOrdinal(table: GroupTable): { byOrdinal: Map<number, boolean>; anyRelated: boolean } {
  const byOrdinal = new Map<number, boolean>();
  let anyRelated = false;
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    const related = (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
    if (related) anyRelated = true;
    forEachMember(table, g, (ord) => byOrdinal.set(ord, related));
  }
  return { byOrdinal, anyRelated };
}

export function rankGrouped(
  table: GroupTable,
  compareSignatures: SignatureComparator,
  input: GroupPlanInput,
): GroupRankingResult {
  throwIfAborted(input.signal);
  const plan = planGroupQuery(input);
  if (plan.mode === "fail-closed") return { mode: "fail-closed", reasons: plan.reasons };
  const { byOrdinal, anyRelated } = relatedByOrdinal(table);
  if (plan.strategy === "none" && anyRelated) {
    return { mode: "fail-closed", reasons: ["related-rows-under-none"] };
  }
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
  // Uniform: FULL order first (no truncation), then required-prefix scan
  // with production accounting — deep related rows survive.
  const total = table.docCount > 0 ? countMembers(table) : 0;
  const order = rankGroups(table, compareSignatures, hintFor(table), Math.max(total, 1));
  throwIfAborted(input.signal);
  const primaryEligible = (related: boolean) => plan.strategy === "hybrid" || !related;
  const requiredOrdinals: number[] = [];
  let prim = 0;
  let rel = 0;
  let deepest = -1;
  for (let i = 0; i < order.ordinals.length; i++) {
    const ord = order.ordinals[i] as number;
    const related = byOrdinal.get(ord) === true;
    let required = false;
    if (primaryEligible(related) && prim < plan.limit) { prim++; required = true; }
    if (related && rel < plan.relatedLimit) { rel++; required = true; }
    if (required) {
      requiredOrdinals.push(ord);
      deepest = i;
    }
    if (prim >= plan.limit && rel >= plan.relatedLimit) break;
  }
  return { mode: "uniform", order, requiredOrdinals, uniformDepth: deepest + 1 };
}

function countMembers(table: GroupTable): number {
  let n = 0;
  for (let g = 0; g < table.groupCount; g++) n += table.groupLength[g] as number;
  return n;
}

export { perSignatureDepths, uniformDepthForDeepest } from "./ranking.js";

/** Representative (score, bodyPhraseCount) per signature (hint compat). */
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
