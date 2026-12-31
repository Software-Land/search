/**
 * Packed-lane integration adapter (Phase 6, workstream K prep).
 *
 * Converts packed-lane evidence as produced today (FeatureVector-shaped
 * inputs from the ranking-evidence session) into the groups 27-fact
 * fx10000 tuple space, preserving ENCOUNTER ORDER end-to-end.
 *
 * Encounter-order contract (P1 GO condition, re-review §16): the builder
 * consumes candidates in encounter order — the production candidate-array
 * order, which today is retrieval order with related extras APPENDED after
 * primaries (packed lane). Encounter order is NOT ordinal order, and the
 * production pairwise comparator is non-transitive, so re-sorting by
 * ordinal anywhere between retrieval and grouping changes results.
 * This adapter therefore takes an explicit `encounter` index per
 * candidate and sorts by it; callers may pass candidates in any array
 * order, but must assign encounter indices equal to production candidate
 * positions (including appended related extras at their append positions).
 *
 * Stamping goes through the strict producer (`stampEvidenceFacts`):
 * directClass is stamped via production `classifyDirect` when absent,
 * occurrence counts are always-computed + attested by the caller
 * (`occurrenceComputed: true` — see groupEvidence.ts), and ANY ineligible
 * candidate fails the whole batch closed (GroupEvidenceError), matching
 * the producer's fail-closed batch semantics.
 */
import { stampEvidenceFacts, type GroupEvidenceInput } from "./groupEvidence.js";
import { EVIDENCE_FACT_COUNT } from "./types.js";

export type PackedLaneCandidate = {
  /** FeatureVector-shaped evidence (structural subset; see GroupEvidenceInput). */
  input: GroupEvidenceInput;
  /** Document ordinal (id-order position; final comparator tie-break proxy). */
  ordinal: number;
  /** Explicit encounter index: production candidate-array position. */
  encounter: number;
};

export type AdaptedPackedLane = {
  /** 27-fact tuples in ENCOUNTER order (slot i = encounter rank i). */
  facts: Int32Array;
  /** Ordinal per slot, in encounter order. */
  ordinals: Int32Array;
  /** Encounter index per slot (identity after adapter sort; kept for audit). */
  encounters: Int32Array;
  count: number;
};

export function adaptPackedLane(candidates: readonly PackedLaneCandidate[]): AdaptedPackedLane {
  const seenEncounter = new Set<number>();
  for (const c of candidates) {
    if (!Number.isInteger(c.encounter) || c.encounter < 0) {
      throw new Error(`packed adapter: encounter must be a non-negative integer, got ${String(c.encounter)}`);
    }
    if (!Number.isInteger(c.ordinal) || c.ordinal < 0) {
      throw new Error(`packed adapter: ordinal must be a non-negative integer, got ${String(c.ordinal)}`);
    }
    if (seenEncounter.has(c.encounter)) {
      throw new Error(`packed adapter: duplicate encounter index ${c.encounter}`);
    }
    seenEncounter.add(c.encounter);
  }
  const sorted = [...candidates].sort((a, b) => a.encounter - b.encounter);
  const facts = new Int32Array(sorted.length * EVIDENCE_FACT_COUNT);
  sorted.forEach((c, i) => {
    stampEvidenceFacts(c.input, facts, i);
  });
  return {
    facts,
    ordinals: Int32Array.from(sorted.map((c) => c.ordinal)),
    encounters: Int32Array.from(sorted.map((c) => c.encounter)),
    count: sorted.length,
  };
}
