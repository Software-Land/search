/**
 * Group query plan (Phase 3): decides grouped vs fail-closed BEFORE any
 * grouping work, mirroring the production philosophy (evidenceDiff fail-closed
 * reasons, exactPruning ineligibility). Reasons are stable tags.
 *
 * Fail-closed when:
 * - no candidates can be required (limit and relatedLimit both 0 is fine —
 *   nothing to rank — but negative/non-finite is a caller bug: fail closed);
 * - within-order unstated (the P1 proof needs it; see groupPruning);
 * - caller reports unmodelled score terms present in the candidate set;
 * - certified depth requested without the explicit flag (coordinator
 *   decision (c): experimental, uniform depth is the default);
 * - occurrence counts not always-computed (ratified contract).
 */
import type { RetainStrategy, WithinOrder } from "./groupPruning.js";

export type GroupPlanInput = {
  limit: number;
  relatedLimit: number;
  strategy?: RetainStrategy;
  withinOrder?: WithinOrder;
  weakPackEligible?: boolean;
  /** Producer saw unmodelled score terms (any candidate). */
  unmodelledScoreTermsPresent?: boolean;
  /** Occurrence counts computed for every candidate (ratified always). */
  occurrenceAlwaysComputed?: boolean;
  /** Explicit opt-in for experimental certified depth. Default false. */
  allowCertifiedDepth?: boolean;
  depthMode?: "uniform" | "certified";
};

export type GroupPlan =
  | {
      mode: "grouped";
      limit: number;
      relatedLimit: number;
      strategy: RetainStrategy;
      withinOrder: WithinOrder;
      weakPackEligible: boolean;
      depthMode: "uniform" | "certified";
    }
  | { mode: "fail-closed"; reasons: string[] };

export function planGroupQuery(input: GroupPlanInput): GroupPlan {
  const reasons: string[] = [];
  if (!Number.isFinite(input.limit) || input.limit < 0) reasons.push("invalid-limit");
  if (!Number.isFinite(input.relatedLimit) || input.relatedLimit < 0) reasons.push("invalid-related-limit");
  if (!input.withinOrder) reasons.push("unstated-within-order");
  if (input.withinOrder === "bp-conditional" && typeof input.weakPackEligible !== "boolean") {
    reasons.push("unstated-weak-pack-gate");
  }
  if (input.unmodelledScoreTermsPresent) reasons.push("unmodelled-score-terms-present");
  if (input.occurrenceAlwaysComputed === false) reasons.push("occurrence-not-always-computed");
  const depthMode = input.depthMode ?? "uniform";
  if (depthMode === "certified" && input.allowCertifiedDepth !== true) {
    reasons.push("certified-depth-requires-explicit-flag");
  }
  if (depthMode !== "uniform" && depthMode !== "certified") reasons.push("invalid-depth-mode");
  if (reasons.length) return { mode: "fail-closed", reasons };
  return {
    mode: "grouped",
    limit: input.limit | 0,
    relatedLimit: input.relatedLimit | 0,
    strategy: input.strategy ?? "separate",
    withinOrder: input.withinOrder as WithinOrder,
    weakPackEligible: input.weakPackEligible ?? false,
    depthMode,
  };
}
