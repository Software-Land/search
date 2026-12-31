/**
 * Generalized representative-proof skipping (Phase 3).
 *
 * Phase 2 proved a weak-pack-only skip over (rejected) evidence runs. The
 * coordinator's Phase 3 ask: generalize the proof to ALL query shapes
 * (title-match, multi-token, phrase) with a correctness argument per proof
 * and fail-closed behaviour for anything unproven.
 *
 * Two proof families:
 *
 * P1 — Retain-first-R per signature (the general proof; subsumes weak-pack).
 *   Claim: under the true within-signature order, only the first R_sig
 *   members of each signature can appear in the required output prefix
 *   (first `limit` primary-eligible rows + first `relatedLimit` related
 *   rows of the global order), where R_sig is computed from the *actual*
 *   global order (uniform-depth worst case: R_sig = min(size, uniformDepth)
 *   with uniformDepth = deepest required rank). Everything beyond R_sig in
 *   the signature may be skipped for materialization: it cannot enter the
 *   prefix because output emission is a prefix of the global order and the
 *   signature contributes at most uniformDepth rows to any prefix.
 *   This needs NO weak-pack assumption — it is a counting argument over the
 *   global order, exactly the argument behind production
 *   `representativeDepthForOutput` / per-signature depths. P1 is therefore
 *   sound for title-match, multi-token, and phrase cases alike, provided
 *   the within-order used to pick the retained head matches the ranking
 *   order (see `withinOrder` below).
 *
 * P2 — Bulk-segment emission (certified depth, ranking.ts; experimental).
 *   Inside one signature, feature-set segments are totally ordered by
 *   (score, bp, ordinal). If a segment's worst member beats every competing
 *   head, the whole segment can be counted without materializing members
 *   past the required prefix. Soundness = the segment is a contiguous run
 *   of the global order. Experimental per coordinator decision (c): behind
 *   an explicit flag only, never the default.
 *
 * Within-order caveat (the subtle part): production compare applies the
 * bodyPhraseCount tie-break only when BOTH candidates are weak-pack
 * eligible. `withinOrder: "bp-always"` (our bucket order) is what
 * rankGroups/rankGroupsCertified use today; `withinOrder: "bp-conditional"`
 * with weakPackEligible=false orders by (score, ordinal) only. A proof
 * computed under one order does NOT transfer to the other when scores tie
 * and bodyPhraseCounts differ. `computeRetainProof` therefore takes the
 * order explicitly and fails closed (`sound: false`) when the caller cannot
 * state one. The randomized counterexample search (selftest, 300 trials)
 * asserts P1-retained sets against a brute-force member-wise oracle under
 * both orders.
 *
 * Discovery honesty: P1/P2 skip MATERIALIZATION (scoring/signature/output
 * work per skipped member), not DISCOVERY. Finding the groups still touches
 * every match once (hash insertion). Reported counters keep the three
 * quantities separate: totalMatches (discovery), groupingTouches (hash
 * probes ≈ matches), materializationTouches (Σ retained).
 */
import { forEachMember, type GroupTable } from "./queryGroups.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";

export type RetainStrategy = "hybrid" | "separate" | "none";
export type WithinOrder = "bp-always" | "bp-conditional";

export type RetainProofInput = {
  limit: number;
  relatedLimit: number;
  strategy?: RetainStrategy;
  /** Required: which within-order the ranking will use. */
  withinOrder: WithinOrder;
  /** Required when withinOrder === "bp-conditional": pair-gate state. */
  weakPackEligible?: boolean;
};

export type SignatureRetain = {
  sigId: number;
  size: number;
  related: boolean;
  /** R_sig: members that must be retained (head of the within-order). */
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
  return strategy === "none" || strategy === "hybrid" || !related;
}

/**
 * Members of one signature under the stated within-order.
 * bp tie-break applies iff order is bp-always, or bp-conditional with the
 * weak-pack gate on for every compared pair (caller-asserted).
 */
export function orderMembersWithinSignature(
  table: GroupTable,
  sigId: number,
  withinOrder: WithinOrder,
  weakPackEligible: boolean,
): number[] {
  const useBp = withinOrder === "bp-always" || weakPackEligible;
  type E = { ord: number; score: number; bp: number };
  const entries: E[] = [];
  for (let g = 0; g < table.groupCount; g++) {
    if ((table.groupSignature[g] as number) !== sigId) continue;
    const fid = table.groupFeatureSet[g] as number;
    const score = table.featureScoreQ6[fid] as number;
    const bp = table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.BODY_PHRASE_COUNT] as number;
    forEachMember(table, g, (ord) => entries.push({ ord, score, bp }));
  }
  entries.sort((x, y) =>
    (y.score - x.score) || (useBp ? y.bp - x.bp : 0) || (x.ord - y.ord));
  return entries.map((e) => e.ord);
}

/** Per-fact weak-pack eligibility predicate (production gate mirror):
 * direct, weak direct class, body-only/phrase-weak evidence tier. */
export function weakPackEligibleForFact(facts: Int32Array, slot: number): boolean {
  const b = slot * EVIDENCE_FACT_COUNT;
  const flags = facts[b + F.FLAGS] as number;
  const directClass = (flags >>> 23) & 3;
  return (facts[b + F.RELEVANCE_KIND] as number) === 0 && directClass === 1;
}

/**
 * P1 retain proof. Fail-closed (sound:false, no retained sets) when:
 * - withinOrder missing/unknown, or bp-conditional without a stated gate;
 * - negative limits; strategy unknown.
 * Soundness argument: see module header (counting over the global order;
 * R_sig = min(size, deepest required primary/related rank) is a superset of
 * what any prefix emission can draw from this signature).
 */
export function computeRetainProof(table: GroupTable, input: RetainProofInput): RetainProof {
  const fail = (failReason: string): RetainProof => ({
    sound: false, failReason, perSignature: [],
    totalMatches: 0, discoveryTouches: 0, materializationTouches: 0,
    skippedTotal: 0, uniformDepth: 0, signatureCount: 0, perBandHeaders: 0,
  });
  const strategy = input.strategy ?? "separate";
  if (input.withinOrder !== "bp-always" && input.withinOrder !== "bp-conditional") {
    return fail("unstated-within-order");
  }
  if (input.withinOrder === "bp-conditional" && typeof input.weakPackEligible !== "boolean") {
    return fail("unstated-weak-pack-gate");
  }
  if (!Number.isFinite(input.limit) || !Number.isFinite(input.relatedLimit) || input.limit < 0 || input.relatedLimit < 0) {
    return fail("invalid-limits");
  }
  if (strategy !== "hybrid" && strategy !== "separate" && strategy !== "none") return fail("invalid-strategy");

  // Signature inventory (size, related). Kind is uniform per signature
  // (asserted structurally by groupRelationships.verifyRelationshipSplit).
  const bySig = new Map<number, { size: number; related: boolean }>();
  let totalMatches = 0;
  for (let g = 0; g < table.groupCount; g++) {
    const sid = table.groupSignature[g] as number;
    const fid = table.groupFeatureSet[g] as number;
    const related = (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
    const cur = bySig.get(sid) ?? { size: 0, related };
    cur.size += table.groupLength[g] as number;
    bySig.set(sid, cur);
    totalMatches += table.groupLength[g] as number;
  }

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

  const weakPack = input.withinOrder === "bp-conditional" ? (input.weakPackEligible as boolean) : true;
  const perSignature: SignatureRetain[] = [];
  let materializationTouches = 0;
  for (const [sigId, info] of bySig) {
    const quota = info.related ? needRelated : (primaryEligible(info.related, strategy) ? needPrimary : 0);
    const retain = Math.min(info.size, Math.max(uniformDepth, quota));
    const ordered = orderMembersWithinSignature(table, sigId, input.withinOrder, weakPack);
    const retainedOrdinals = ordered.slice(0, retain);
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
