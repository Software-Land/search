/**
 * Generalized representative-proof skipping (Phase 3; order model corrected
 * Phase 4-A per independent review §1c/1d/2c).
 *
 * P1 — Retain-first-R per signature (the general proof). Claim: under the
 * true within-signature order, only the first R_sig members of each
 * signature can appear in the required output prefix (first `limit`
 * primary-eligible rows + first `relatedLimit` related rows of the global
 * order), where R_sig is computed from the actual depth accounting
 * (uniform-depth worst case: R_sig = min(size, deepest required rank)).
 * Everything beyond R_sig may be skipped for materialization: output
 * emission is a prefix of the global order and one signature contributes
 * at most the required depth to any prefix. This is the counting argument
 * behind production representativeDepthForOutput / per-signature depths.
 *
 * ORDER MODEL (corrected): the retained head is taken under the PRODUCTION
 * pairwise comparator — rounded score desc, bodyPhraseCount desc iff BOTH
 * candidates are weak-pack eligible (per-candidate fact 25), then
 * equivalentRecallBodyOccurrenceCount desc iff BOTH are equivalent-body-only
 * (facts 26/24), then ordinal asc. There is NO global weak-pack boolean:
 * review §1d showed no single boolean reproduces production pairwise logic
 * (16/1200 violations each way). The previous `withinOrder`/`weakPackEligible`
 * API is retired; a proof computed under a simplified order does not
 * transfer. The retained head is additionally intersected with the exact
 * pairwise-sorted member list of the signature (production sorts each
 * signature group with the pairwise comparator from ordinal-asc order).
 *
 * STRATEGY "none" (unified, production semantics): primaryEligible =
 * (separate||none) ? !related : true — exactly representativeDepthForOutput.
 * The proof FAILS CLOSED when related rows exist under "none" (production
 * precondition), instead of silently reinterpreting "none" as all-primary
 * (the old third definition, review §2c).
 *
 * P2 — bulk-segment emission lives in ranking.ts (certified depth,
 * experimental, explicit flag only).
 *
 * Discovery honesty: P1 skips MATERIALIZATION, not DISCOVERY. Finding the
 * groups still touches every match once. Counters keep the three
 * quantities separate: totalMatches (discovery), discoveryTouches (hash
 * probes ≈ matches), materializationTouches (Σ retained).
 */
import { throwIfAborted } from "../cancel.js";
import { forEachMember, type GroupTable } from "./queryGroups.js";
import { ordinalOrderTables, pairwiseOrdinalCmp } from "./ranking.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";

export type RetainStrategy = "hybrid" | "separate" | "none";

export type RetainProofInput = {
  limit: number;
  relatedLimit: number;
  strategy?: RetainStrategy;
  signal?: AbortSignal;
};

export type SignatureRetain = {
  sigId: number;
  size: number;
  related: boolean;
  /** R_sig: members that must be retained (head of the pairwise order). */
  retain: number;
  retainedOrdinals: number[];
  skipped: number;
};

export type RetainProof = {
  sound: boolean;
  /** Present iff !sound (fail-closed reason tag). */
  failReason?: string;
  perSignature: SignatureRetain[];
  totalMatches: number;
  /** Members whose feature facts must be read to form groups (discovery). */
  discoveryTouches: number;
  /** Σ R_sig — members materialized/scoring/output-touched under P1. */
  materializationTouches: number;
  skippedTotal: number;
  /** Worst-case uniform depth used for R (deepest required rank, 1-based count). */
  uniformDepth: number;
  signatureCount: number;
  /** Header touches for the per-band index variant: one header per signature. */
  perBandHeaders: number;
};

function primaryEligible(related: boolean, strategy: RetainStrategy): boolean {
  // Production representativeDepthForOutput: (separate||none) ? !related : true.
  return strategy === "hybrid" || !related;
}

/**
 * Members of one signature under the production pairwise order (fact tables
 * broadcast). Starts from ENCOUNTER order (builder slot order; N2 —
 * the comparator is non-transitive, so the stable base must be the
 * production candidate-array order) and stable-sorts pairwise.
 */
export function orderMembersWithinSignature(table: GroupTable, sigId: number): number[] {
  const ot = ordinalOrderTables(table);
  const entries: number[] = [];
  for (let g = 0; g < table.groupCount; g++) {
    if ((table.groupSignature[g] as number) !== sigId) continue;
    forEachMember(table, g, (ord) => entries.push(ord));
  }
  entries.sort((a, b) => (ot.encounter[a] as number) - (ot.encounter[b] as number));
  entries.sort((a, b) => pairwiseOrdinalCmp(ot, a, b));
  return entries;
}

/** Per-candidate weak-pack eligibility outcome (fact 25). */
export function weakPackEligibleForFact(facts: Int32Array, slot: number): boolean {
  return (facts[slot * EVIDENCE_FACT_COUNT + F.WEAK_PACK_ELIGIBLE] as number) !== 0;
}

/**
 * P1 retain proof. Fail-closed (sound:false, no retained sets) when:
 * - related rows exist under strategy "none" (production precondition);
 * - negative/invalid limits; unknown strategy; aborted signal propagates.
 * R_sig = min(size, max(uniformDepth, relevant quota)) where the retained
 * head is the first R_sig members under the production pairwise order.
 */
export function computeRetainProof(table: GroupTable, input: RetainProofInput): RetainProof {
  const fail = (failReason: string): RetainProof => ({
    sound: false, failReason, perSignature: [],
    totalMatches: 0, discoveryTouches: 0, materializationTouches: 0,
    skippedTotal: 0, uniformDepth: 0, signatureCount: 0, perBandHeaders: 0,
  });
  const strategy = input.strategy ?? "separate";
  if (!Number.isFinite(input.limit) || !Number.isFinite(input.relatedLimit) || input.limit < 0 || input.relatedLimit < 0) {
    return fail("invalid-limits");
  }
  if (strategy !== "hybrid" && strategy !== "separate" && strategy !== "none") return fail("invalid-strategy");

  // Signature inventory (size, related). Kind is uniform per signature
  // (asserted structurally by groupRelationships.verifyRelationshipSplit).
  const bySig = new Map<number, { size: number; related: boolean }>();
  let totalMatches = 0;
  let anyRelated = false;
  for (let g = 0; g < table.groupCount; g++) {
    throwIfAborted(input.signal);
    const sid = table.groupSignature[g] as number;
    const fid = table.groupFeatureSet[g] as number;
    const related = (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
    if (related) anyRelated = true;
    const cur = bySig.get(sid) ?? { size: 0, related };
    cur.size += table.groupLength[g] as number;
    bySig.set(sid, cur);
    totalMatches += table.groupLength[g] as number;
  }
  if (strategy === "none" && anyRelated) return fail("related-rows-under-none");

  // Deepest required rank: worst case every required row comes from one
  // signature. Primary depth counts primary-eligible rows; related depth
  // counts related rows. A signature is either related or not, so its
  // worst-case draw is bounded by the larger relevant quota.
  const relatedOnlySigs = [...bySig.values()].filter((s) => s.related);
  const primarySigs = [...bySig.values()].filter((s) => primaryEligible(s.related, strategy));
  const totalPrimary = primarySigs.reduce((a, s) => a + s.size, 0);
  const totalRelated = relatedOnlySigs.reduce((a, s) => a + s.size, 0);
  const needPrimary = Math.min(input.limit, totalPrimary);
  const needRelated = Math.min(input.relatedLimit, totalRelated);
  const uniformDepth = Math.max(
    needPrimary > 0 ? needPrimary : 0,
    needRelated > 0 ? needRelated : 0,
  );

  const ot = ordinalOrderTables(table);
  const perSignature: SignatureRetain[] = [];
  let materializationTouches = 0;
  for (const [sigId, info] of bySig) {
    throwIfAborted(input.signal);
    const quota = info.related ? needRelated : (primaryEligible(info.related, strategy) ? needPrimary : 0);
    const retain = Math.min(info.size, Math.max(uniformDepth, quota));
    const entries: number[] = [];
    for (let g = 0; g < table.groupCount; g++) {
      if ((table.groupSignature[g] as number) !== sigId) continue;
      forEachMember(table, g, (ord) => entries.push(ord));
    }
    entries.sort((a, b) => (ot.encounter[a] as number) - (ot.encounter[b] as number));
    entries.sort((a, b) => pairwiseOrdinalCmp(ot, a, b, input.signal));
    const retainedOrdinals = entries.slice(0, retain);
    materializationTouches += retainedOrdinals.length;
    perSignature.push({
      sigId, size: info.size, related: info.related, retain,
      retainedOrdinals, skipped: info.size - retainedOrdinals.length,
    });
  }

  return {
    sound: true,
    perSignature,
    totalMatches,
    discoveryTouches: totalMatches,
    materializationTouches,
    skippedTotal: totalMatches - materializationTouches,
    uniformDepth,
    signatureCount: bySig.size,
    perBandHeaders: bySig.size,
  };
}
