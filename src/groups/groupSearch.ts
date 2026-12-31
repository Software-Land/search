/**
 * Group search facade (Phase 3): the sparse-path core as one call.
 *
 * Pipeline: plan (fail-closed gates) → typed-builder grouping (packed
 * membership, one allocation) → P1 retain proof → ranking (uniform depth
 * default; certified only behind explicit flag). Relationship facts are in
 * the tuple, so directs never merge with related neighbours; the split is
 * audited via verifyRelationshipSplit.
 *
 * Interface note for workstream K / Workstream B plug point
 * (`GROUP_SEARCH_INTERFACE`: search/searchDetailed/searchAsync/
 * searchDetailedAsync): this facade deliberately does NOT claim that
 * interface yet — it takes pre-packed facts + a signature comparator, not an
 * engine/index. When K wires SearchEngine, the adapter belongs there and can
 * delegate to `groupSearchOverFacts` unchanged.
 */
import { packEvidenceInputs, producerEligibility, type GroupEvidenceInput } from "./groupEvidence.js";
import { buildQueryGroups, type GroupTable } from "./queryGroups.js";
import { computeRetainProof, type RetainProof } from "./groupPruning.js";
import { rankGrouped, type GroupRankingResult } from "./groupRanking.js";
import { planGroupQuery, type GroupPlan, type GroupPlanInput } from "./groupPlan.js";
import { verifyRelationshipSplit } from "./groupRelationships.js";
import { tsKernel, type GroupKernel } from "./kernel/kernel.js";
import type { SignatureComparator } from "./ranking.js";

export type GroupSearchInput = {
  /** Per-candidate evidence inputs (directClass stamped or derivable). */
  evidences: readonly GroupEvidenceInput[];
  /** Per-candidate [titleConceptMask, bodyConceptMask]. */
  masks: readonly (readonly [number, number])[];
  /** Document ordinal per candidate (ascending id order in this engine). */
  ordinals: readonly number[];
  docCount: number;
  compareSignatures: SignatureComparator;
  plan: GroupPlanInput;
  kernel?: GroupKernel;
};

export type GroupSearchResult =
  | {
      mode: "grouped";
      plan: Extract<GroupPlan, { mode: "grouped" }>;
      table: GroupTable;
      proof: RetainProof;
      ranking: GroupRankingResult;
      /** false only if a future builder breaks split-by-fact (audit). */
      relationshipSplitOk: boolean;
      eligibleCount: number;
    }
  | { mode: "fail-closed"; reasons: string[] };

export function groupSearchOverFacts(input: GroupSearchInput): GroupSearchResult {
  const n = input.evidences.length;
  if (input.masks.length !== n || input.ordinals.length !== n) {
    return { mode: "fail-closed", reasons: ["candidate-count-mismatch"] };
  }
  // Producer eligibility over the whole candidate set (fail-closed batch).
  let unmodelled = false;
  let eligibleCount = 0;
  for (const ev of input.evidences) {
    const e = producerEligibility(ev);
    if (e.eligible) eligibleCount++;
    if (e.reasons.some((r) => r.startsWith("unmodelled-score-term"))) unmodelled = true;
  }
  const plan = planGroupQuery({ ...input.plan, unmodelledScoreTermsPresent: unmodelled });
  if (plan.mode === "fail-closed") return { mode: "fail-closed", reasons: plan.reasons };

  let facts: Int32Array;
  try {
    facts = packEvidenceInputs(input.evidences, input.masks);
  } catch (err) {
    return { mode: "fail-closed", reasons: [err instanceof Error ? err.message : String(err)] };
  }
  const ordinals = Int32Array.from(input.ordinals);
  const table = buildQueryGroups(facts, ordinals, input.docCount, input.kernel ?? tsKernel);
  const proof = computeRetainProof(table, {
    limit: plan.limit,
    relatedLimit: plan.relatedLimit,
    strategy: plan.strategy,
    withinOrder: plan.withinOrder,
    weakPackEligible: plan.weakPackEligible,
  });
  if (!proof.sound) return { mode: "fail-closed", reasons: [proof.failReason ?? "proof-unsound"] };
  const ranking = rankGrouped(table, input.compareSignatures, input.plan);
  return {
    mode: "grouped",
    plan,
    table,
    proof,
    ranking,
    relationshipSplitOk: verifyRelationshipSplit(table).ok,
    eligibleCount,
  };
}
