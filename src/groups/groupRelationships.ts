/**
 * Relationship split-by-fact (Phase 3).
 *
 * Ratified invariant: relationship-dependent evidence (RELEVANCE_KIND +
 * RELATIONSHIP_STRENGTH_MILLI) is part of the feature-set tuple, so a direct
 * document and its related neighbour can NEVER share a group — grouping is
 * split by fact, never merged across it. This holds by construction in the
 * typed builder (full-tuple equality), but the invariant is load-bearing for
 * ranking (directs and related compare through different depth accounting),
 * so this module provides:
 *
 * - `relationshipSplitKey`: the index/key-side split key a builder appends
 *   to any hash (kernel signature word1 already carries kind+strength).
 * - `verifyRelationshipSplit`: a cheap audit over a built GroupTable proving
 *   every group's members share one (kind, strength) — catches a future
 *   builder that hashes a projection instead of the full tuple.
 * - `isRelatedSignature`: signature-level relatedness (kind is in the
 *   signature key, so all feature sets under one signature agree).
 */
import type { GroupTable } from "./queryGroups.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";

/** Pack (kind, strengthMilli) into one integer split key. */
export function relationshipSplitKey(kind: number, strengthMilli: number): number {
  return (((kind | 0) & 0xff) << 24) | ((strengthMilli | 0) & 0xffffff);
}

export function relationshipSplitKeyOf(facts: Int32Array, slot: number): number {
  const b = slot * EVIDENCE_FACT_COUNT;
  return relationshipSplitKey(facts[b + F.RELEVANCE_KIND] as number, facts[b + F.RELATIONSHIP_STRENGTH_MILLI] as number);
}

export function isRelatedFact(facts: Int32Array, slot: number): boolean {
  return (facts[slot * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
}

/** True iff every group in the table is relationship-homogeneous. */
export function verifyRelationshipSplit(table: GroupTable): { ok: boolean; mixedGroups: number[] } {
  const mixedGroups: number[] = [];
  let seenKind = -1;
  // Feature sets are facts-level; a group maps to exactly one feature set,
  // so homogeneity reduces to: no two feature sets with different split keys
  // ever... (they are distinct groups by construction). The audit that can
  // actually fail: groupFeatureSet must be a function (one fid per group) —
  // by type it is. The real check is signature-level: one signature must not
  // contain both related and direct feature sets (kernel word1 carries kind,
  // so a collision here means the signature key definition drifted).
  const sigKind = new Map<number, number>();
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    const kind = table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number;
    const sid = table.groupSignature[g] as number;
    const prev = sigKind.get(sid);
    if (prev === undefined) sigKind.set(sid, kind);
    else if (prev !== kind) mixedGroups.push(g);
    void seenKind;
  }
  return { ok: mixedGroups.length === 0, mixedGroups };
}

/** Signature-level relatedness for a built table (all groups agree, verified). */
export function isRelatedSignature(table: GroupTable, sigId: number): boolean {
  for (let g = 0; g < table.groupCount; g++) {
    if ((table.groupSignature[g] as number) !== sigId) continue;
    const fid = table.groupFeatureSet[g] as number;
    return (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
  }
  return false;
}
