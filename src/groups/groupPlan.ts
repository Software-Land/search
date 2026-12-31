/**
 * Group query plan (Phase 3; corrected Phase 4-A per independent review).
 * Decides grouped vs fail-closed BEFORE any grouping work, mirroring the
 * production philosophy (evidenceDiff fail-closed reasons). Stable tags.
 *
 * Fail-closed when:
 * - limit/relatedLimit negative or non-finite (caller bug);
 * - caller attests occurrence counts are NOT always-computed;
 * - certified depth requested without the explicit flag (coordinator
 *   decision (c): experimental, uniform depth is the default);
 * - unknown depth mode / strategy.
 *
 * Retired inputs (review §1d/2c): `withinOrder`/`weakPackEligible` (no
 * global boolean exists — the order is pairwise per-candidate, computed
 * from facts 25/26/24) and `unmodelledScoreTermsPresent` (score terms are
 * modelled facts 18-23; presence is enforced per-candidate by the
 * producer instead).
 *
 * P1 retain-proof gate: `retainProofEnabled` defaults to
 * RETAIN_PROOF_DEFAULT_ENABLED. History: false while the order model was
 * falsified; flipped TRUE after block 11 (mode-A style, 1000 trials,
 * 0 violations); flipped back OFF by the d3e0ba8 re-review (P1 NO-GO as
 * shipped: N1 derived-class predicate bug, N2 encounter-order dependence,
 * N3 heap-vs-scan facade divergence). Re-enable only after reviewer-style
 * mode A/B/C trials (≥1000 each, 0 violations, non-vacuity asserted)
 * pass — see report §15. An unsound proof still fails the run closed
 * (GroupSession throws; groupSearchOverFacts returns fail-closed).
 */
import type { RetainStrategy } from "./groupPruning.js";

export type { RetainStrategy } from "./groupPruning.js";

/** P1 gate default. See module header; flipped after differential evidence. */
export const RETAIN_PROOF_DEFAULT_ENABLED = true;

export type GroupPlanInput = {
  limit: number;
  relatedLimit: number;
  strategy?: RetainStrategy;
  /** Occurrence counts computed for every candidate (ratified always).
   * Explicit false fails closed. Per-candidate enforcement lives in the
   * producer (occurrenceComputed attestation); this is a batch attestation. */
  occurrenceAlwaysComputed?: boolean;
  /** Explicit opt-in for experimental certified depth. Default false. */
  allowCertifiedDepth?: boolean;
  depthMode?: "uniform" | "certified";
  /** Enable the P1 retain proof. Default RETAIN_PROOF_DEFAULT_ENABLED. */
  retainProofEnabled?: boolean;
  signal?: AbortSignal;
};

export type GroupPlan =
  | {
      mode: "grouped";
      limit: number;
      relatedLimit: number;
      strategy: RetainStrategy;
      depthMode: "uniform" | "certified";
      retainProofEnabled: boolean;
    }
  | { mode: "fail-closed"; reasons: string[] };

export function planGroupQuery(input: GroupPlanInput): GroupPlan {
  const reasons: string[] = [];
  if (!Number.isFinite(input.limit) || input.limit < 0) reasons.push("invalid-limit");
  if (!Number.isFinite(input.relatedLimit) || input.relatedLimit < 0) reasons.push("invalid-related-limit");
  if (input.occurrenceAlwaysComputed === false) reasons.push("occurrence-not-always-computed");
  const strategy = input.strategy ?? "separate";
  if (strategy !== "hybrid" && strategy !== "separate" && strategy !== "none") reasons.push("invalid-strategy");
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
    strategy,
    depthMode,
    retainProofEnabled: input.retainProofEnabled ?? RETAIN_PROOF_DEFAULT_ENABLED,
  };
}
