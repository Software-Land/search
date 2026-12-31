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
import { throwIfAborted } from "../cancel.js";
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
      proof: RetainProof | null;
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
  // Producer eligibility over the whole candidate set (fail-closed batch):
  // ANY ineligible candidate fails the whole run closed with reasons —
  // grouping must never silently proceed on defaulted facts (review §3c).
  // (The old unmodelled-score-term scan was dead code: producerEligibility
  // no longer emits that tag, and score terms are modelled facts 18-23.)
  let eligibleCount = 0;
  const ineligibleReasons: string[] = [];
  for (const ev of input.evidences) {
    throwIfAborted(input.plan.signal);
    const e = producerEligibility(ev);
    if (e.eligible) eligibleCount++;
    else ineligibleReasons.push(...e.reasons);
  }
  if (ineligibleReasons.length > 0) {
    return { mode: "fail-closed", reasons: [...new Set(ineligibleReasons)] };
  }
  const plan = planGroupQuery(input.plan);
  if (plan.mode === "fail-closed") return { mode: "fail-closed", reasons: plan.reasons };

  let facts: Int32Array;
  try {
    facts = packEvidenceInputs(input.evidences, input.masks);
  } catch (err) {
    return { mode: "fail-closed", reasons: [err instanceof Error ? err.message : String(err)] };
  }
  const ordinals = Int32Array.from(input.ordinals);
  throwIfAborted(input.plan.signal);
  const table = buildQueryGroups(facts, ordinals, input.docCount, input.kernel ?? tsKernel, input.plan.signal);
  let proof: RetainProof | null = null;
  if (plan.retainProofEnabled) {
    proof = computeRetainProof(table, {
      limit: plan.limit,
      relatedLimit: plan.relatedLimit,
      strategy: plan.strategy,
      signal: input.plan.signal,
    });
    if (!proof.sound) return { mode: "fail-closed", reasons: [proof.failReason ?? "proof-unsound"] };
  }
  throwIfAborted(input.plan.signal);
  const ranking = rankGrouped(table, input.compareSignatures, input.plan);
  if (ranking.mode === "fail-closed") {
    return { mode: "fail-closed", reasons: ranking.reasons };
  }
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
