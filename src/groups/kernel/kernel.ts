/**
 * Kernel boundary (contract proposal): the smallest pure functions a
 * TS/WASM kernel must implement. Inputs/outputs are typed-array views and
 * integer offsets only — no JS objects, strings, Maps, or promises cross
 * this boundary, so the same signatures map 1:1 onto a WASM export taking
 * (ptr, len) pairs into the single packed allocation (see layout.ts).
 *
 * Reference implementation below is plain TS over Int32Array facts.
 * It mirrors — for measurement purposes — the banding in
 * src/ranking/rankSignature.ts (FULL=0.999, TWO_THIRDS=2/3,
 * MODERATE_PREFIX=0.5, REPEATED_PHRASE_MIN=2) and the score coefficients
 * in src/ranking/rank.ts scoreFeatures, in fixed point. It does NOT claim
 * bit-identity with the production FeatureVector extractor; group
 * equivalence only requires: equal facts => equal score + signature.
 */
import { EVIDENCE_FACT_COUNT, F, FLAG } from "../types.js";

export type ScoreWeightsQ6 = {
  exactTitle: number;
  exactTitleToken: number;
  queryCoveragePerMilli: number;
  titleCoveragePerMilli: number;
  titlePrefixQualityPerMilli: number;
  configuredFormMilli: number;
  configuredKeyMilli: number;
  canonicalKey: number;
  morphology: number;
  typoPerUnit: number;
  versionWeak: number;
  versionStrong: number;
  shortLiteralLead: number;
  dottedSpan: number;
  phraseAdjacencyPerQ4: number;
  bodyLexicalPerMilli: number;
  relationshipPerMilli: number;
};

/** Fixed-point mirror of scoreFeatures coefficients (x1e6 where integral). */
export const DEFAULT_WEIGHTS_Q6: ScoreWeightsQ6 = {
  exactTitle: 5_000_000,
  exactTitleToken: 1_600_000,
  queryCoveragePerMilli: 240, // 2.4 * fx / 10000 * 1e6 = fx*240 (field name historical; unit is 1e4)
  titleCoveragePerMilli: 120,
  titlePrefixQualityPerMilli: 180,
  configuredFormMilli: 1_200_000, // 1.5 * 0.8 (was dormant at 1200 while score hardcoded 1200000)
  configuredKeyMilli: 1_500_000,
  canonicalKey: 1_300_000,
  morphology: 400_000,
  typoPerUnit: 350_000,
  versionWeak: 770_000, // 0.35 * 2.2
  versionStrong: 2_200_000,
  shortLiteralLead: 1_700_000,
  dottedSpan: 900_000,
  phraseAdjacencyPerQ4: 200_000, // 0.8 * (q4/4)
  bodyLexicalPerMilli: 25, // BODY_LEXICAL_SCORE_COEFFICIENT=0.25 per fx unit
  relationshipPerMilli: 45,
};

// Band thresholds in fx10000 units, matching production float bands on the
// 4dp grid exactly: FULL 0.999 -> 9990; TWO_THIRDS 2/3 -> smallest 4dp value
// >= 2/3 is 0.6667 -> 6667; MODERATE_PREFIX 0.5 -> 5000; TITLE_COV 0.8 -> 8000.
export const FULL_MILLI = 9990;
export const TWO_THIRDS_MILLI = 6667;
export const MODERATE_PREFIX_MILLI = 5000;
export const TITLE_COVERAGE_BAND_MILLI = 8000;

/** FNV-1a style mix over the 16 facts. Integer-only, allocation-free. */
export function hashFacts(facts: Int32Array, slot: number): number {
  let h = 0x811c9dc5;
  const base = slot * EVIDENCE_FACT_COUNT;
  for (let i = 0; i < EVIDENCE_FACT_COUNT; i++) {
    h ^= facts[base + i] | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Retrieval-only hash: title/body concept masks + flags recall bits subset.
 *  Demonstrates that retrieval groups are coarser than feature sets. */
export function hashRetrieval(facts: Int32Array, slot: number): number {
  const base = slot * EVIDENCE_FACT_COUNT;
  let h = 0x9e3779b9;
  h ^= facts[base + F.TITLE_CONCEPT_MASK] | 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= facts[base + F.BODY_CONCEPT_MASK] | 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= (facts[base + F.FLAGS] | 0) & RETRIEVAL_FLAG_MASK;
  return (Math.imul(h, 0x85ebca6b) >>> 0) >>> 0;
}

/** FLAGS bits that belong to *retrieval* evidence: which recall paths fired
 * (standalone/topical/equivalent) and their title/phrase match bits.
 * Score-only bits (exactTitle, morphologyTitle, typo, directClass) excluded:
 * hashing the whole FLAGS word would split retrieval groups by score
 * evidence. (Merged form: Bugbot autofix masked to recall bits; the
 * title/phrase match bits are also retrieval-source evidence.) */
export const RETRIEVAL_FLAG_MASK =
  FLAG.STANDALONE_RECALL | FLAG.TOPICAL_RECALL | FLAG.EQUIVALENT_RECALL |
  FLAG.TOPICAL_RECALL_TITLE | FLAG.TOPICAL_PRIMARY_TITLE | FLAG.TOPICAL_RECALL_PHRASE |
  FLAG.EQUIVALENT_RECALL_TITLE | FLAG.EQUIVALENT_RECALL_BODY;

function coverageBand(milli: number): number {
  if (!(milli > 0)) return 0;
  if (milli < TWO_THIRDS_MILLI) return 1;
  if (milli < FULL_MILLI) return 2;
  return 3;
}

function phraseCountBand(n: number): number {
  if (!(n > 0)) return 0;
  if (n < 2) return 1;
  return 2;
}

function occurrenceBand(n: number): number {
  if (!(n > 0)) return 0;
  if (n === 1) return 1;
  return 2;
}

/**
 * Banded constraint-signature key packed into 4 u32 words (128-bit).
 * Word allocation is part of the contract: collisions require a full
 * 128-bit equality check; the builder still verifies full fact equality
 * before merging groups, so a hash collision can never merge distinct
 * feature sets incorrectly (it would only collide in the key table,
 * which the verifier resolves).
 */
export function signatureKey128(facts: Int32Array, slot: number, out: Uint32Array, outOff: number): void {
  const b = slot * EVIDENCE_FACT_COUNT;
  const flags = facts[b + F.FLAGS] | 0;
  const multiConcept = flags & 32768 ? 1 : 0;
  const qc = facts[b + F.QUERY_COVERAGE_MILLI] | 0;
  const tc = facts[b + F.TITLE_COVERAGE_MILLI] | 0;
  const exactish = qc >= FULL_MILLI && tc >= TITLE_COVERAGE_BAND_MILLI;
  const titleTokens = exactish ? facts[b + F.TITLE_TOKEN_COUNT] | 0 : 0;
  const contextual = flags & 1024 ? facts[b + F.CONTEXTUAL_PREFIX_MILLI] | 0 : 0;
  let w0 = 0;
  w0 |= (flags & 1) ? 1 : 0; // exactTitle
  w0 |= (flags & 2) ? 2 : 0; // exactTitleToken
  w0 |= (flags & 4) ? 4 : 0; // typedSurface
  w0 |= coverageBand(qc) << 3;
  w0 |= (tc >= TITLE_COVERAGE_BAND_MILLI ? 1 : 0) << 5;
  const pq = facts[b + F.TITLE_PREFIX_QUALITY_MILLI] | 0;
  const pqBand = pq <= 0 ? 0 : pq < MODERATE_PREFIX_MILLI ? 1 : 2;
  w0 |= pqBand << 6;
  w0 |= (flags & 1024 ? 1 : 0) << 8; // contextual
  w0 |= (facts[b + F.CONFIGURED_CLASS] | 0) << 9;
  w0 |= (facts[b + F.VERSION_BAND] | 0) << 11;
  w0 |= (flags & 64 ? 1 : 0) << 13; // shortLiteralLead
  w0 |= (flags & 128 ? 1 : 0) << 14; // dottedSpan
  w0 |= (flags & 32 ? 1 : 0) << 15; // canonicalKeyTitle
  w0 |= phraseCountBand(facts[b + F.BODY_PHRASE_COUNT] | 0) << 16;
  w0 |= occurrenceBand(facts[b + F.DIRECT_BODY_OCCURRENCE_COUNT] | 0) << 18;
  w0 |= (flags & 256 ? 1 : 0) << 20; // exactTitleOrSummaryPhrase
  w0 |= (flags & 512 ? 1 : 0) << 21; // ordinaryEquivalenceBody
  w0 |= multiConcept << 22;
  if (multiConcept) {
    w0 |= (facts[b + F.BODY_LEXICAL_MILLI] >= FULL_MILLI ? 1 : 0) << 23;
    w0 |= (facts[b + F.LEXICAL_COVERAGE_MILLI] >= FULL_MILLI ? 1 : 0) << 24;
  }
  let w1 = facts[b + F.RELEVANCE_KIND] | 0;
  w1 |= (facts[b + F.RELATIONSHIP_STRENGTH_MILLI] | 0) << 8;
  w1 |= (flags & 2048 ? 1 : 0) << 28; // standaloneRecall
  w1 |= (flags & 4096 ? 1 : 0) << 29; // topicalRecall
  w1 |= (flags & 8192 ? 1 : 0) << 30; // equivalentRecall
  // morphologyTitle (bit 14) is SCORE-ONLY and ratified EXCLUDED from the
  // signature key (§5.3): production constraintSignature does not band it,
  // and including it would split signature groups that compare identically.
  out[outOff] = w0 >>> 0;
  out[outOff + 1] = w1 >>> 0;
  out[outOff + 2] = (titleTokens & 0xffff) | ((contextual & 0xffff) << 16);
  let w3 = 0;
  w3 |= flags & 65536 ? 1 : 0; // topicalRecallTitleMatch
  w3 |= flags & 131072 ? 2 : 0; // topicalPrimaryTitleMatch
  w3 |= flags & 262144 ? 4 : 0; // topicalRecallPhraseMatch
  w3 |= flags & 524288 ? 8 : 0; // equivalentRecallTitleMatch
  w3 |= flags & 1048576 ? 16 : 0; // equivalentRecallBodyMatch
  w3 |= ((flags >>> 23) & 3) << 5; // directClass band
  out[outOff + 3] = w3 >>> 0;
}

/** Rounded score x1e6 from facts. Called once per distinct feature set. */
export function scoreQ6FromFacts(facts: Int32Array, slot: number, w: ScoreWeightsQ6 = DEFAULT_WEIGHTS_Q6): number {
  const b = slot * EVIDENCE_FACT_COUNT;
  const flags = facts[b + F.FLAGS] | 0;
  let s = 0;
  if (flags & 1) s += w.exactTitle;
  if (flags & 2) s += w.exactTitleToken;
  s += (facts[b + F.QUERY_COVERAGE_MILLI] | 0) * w.queryCoveragePerMilli;
  s += (facts[b + F.TITLE_COVERAGE_MILLI] | 0) * w.titleCoveragePerMilli;
  s += (facts[b + F.TITLE_PREFIX_QUALITY_MILLI] | 0) * w.titlePrefixQualityPerMilli;
  const cc = facts[b + F.CONFIGURED_CLASS] | 0;
  // equivNum(form)=0.8 × 1.5 = 1.2 (Phase 1 had a ×800 bug here; fixed Phase 2, caught by score conformance).
  if (cc === 1) s += w.configuredFormMilli;
  else if (cc === 2) s += w.configuredKeyMilli;
  if (flags & 32) s += w.canonicalKey;
  if (flags & 16384) s += w.morphology;
  const typoUnits = Math.min(Math.floor(((facts[b + F.TYPO_PACKED] | 0) % 1000) / 10), 2);
  s += typoUnits * w.typoPerUnit;
  const vb = facts[b + F.VERSION_BAND] | 0;
  if (vb === 1) s += w.versionWeak;
  else if (vb >= 2) s += w.versionStrong;
  if (flags & 64) s += w.shortLiteralLead;
  if (flags & 128) s += w.dottedSpan;
  s += (facts[b + F.PHRASE_ADJACENCY_Q4] | 0) * w.phraseAdjacencyPerQ4;
  s += (facts[b + F.BODY_LEXICAL_MILLI] | 0) * w.bodyLexicalPerMilli;
  s += (facts[b + F.RELATIONSHIP_STRENGTH_MILLI] | 0) * w.relationshipPerMilli;
  s += (facts[b + F.STANDALONE_RECALL_SCORE_MILLI] | 0) * 100;
  s += (facts[b + F.TOPICAL_RECALL_SCORE_MILLI] | 0) * 100;
  s += (facts[b + F.EQUIVALENT_RECALL_SCORE_MILLI] | 0) * 100;
  s += (facts[b + F.CONFIGURED_FORM_EVIDENCE_MILLI] | 0) * 80;
  s += (facts[b + F.CONFIGURED_PREFIX_RECALL_MILLI] | 0) * w.bodyLexicalPerMilli;
  s += (facts[b + F.RETRIEVAL_SCORE_MILLI] | 0) * 100;
  return s | 0;
}

/**
 * Production within-signature pairwise order (rankTieBreak.ts
 * compareScoreThenWeakBodyThenId, exactly): rounded score desc; then
 * bodyPhraseCount desc ONLY when BOTH candidates are weak-pack eligible
 * (per-candidate fact 25, producer-computed via the production predicate —
 * no global boolean exists); then equivalentRecallBodyOccurrenceCount desc
 * ONLY when BOTH are equivalent-body-only (facts 26/24); then ordinal asc
 * (ordinals follow sorted ids in this engine, so ordinal asc == id asc).
 * Returns <0 iff a ranks above b. This is a PAIRWISE comparator, not a sort
 * key: callers must Array.sort with it (as production does), never precompute
 * a transitive key.
 */
export function compareWithinScore(
  factsA: Int32Array, slotA: number, scoreA: number, ordA: number,
  factsB: Int32Array, slotB: number, scoreB: number, ordB: number,
): number {
  if (scoreB !== scoreA) return scoreB - scoreA;
  const aBase = slotA * EVIDENCE_FACT_COUNT;
  const bBase = slotB * EVIDENCE_FACT_COUNT;
  if ((factsA[aBase + F.WEAK_PACK_ELIGIBLE] | 0) !== 0 && (factsB[bBase + F.WEAK_PACK_ELIGIBLE] | 0) !== 0) {
    const ca = factsA[aBase + F.BODY_PHRASE_COUNT] | 0;
    const cb = factsB[bBase + F.BODY_PHRASE_COUNT] | 0;
    if (cb !== ca) return cb - ca;
  }
  if ((factsA[aBase + F.EQUIVALENT_BODY_ONLY] | 0) !== 0 && (factsB[bBase + F.EQUIVALENT_BODY_ONLY] | 0) !== 0) {
    const ca = factsA[aBase + F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] | 0;
    const cb = factsB[bBase + F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] | 0;
    if (cb !== ca) return cb - ca;
  }
  return ordA - ordB;
}

export type GroupKernel = {
  hashFacts: typeof hashFacts;
  hashRetrieval: typeof hashRetrieval;
  signatureKey128: typeof signatureKey128;
  scoreQ6FromFacts: typeof scoreQ6FromFacts;
  compareWithinScore: typeof compareWithinScore;
  /** Optional chunked WASM builder (Phase 5). Absent => TS loop in queryGroups. */
  beginBuild?: (facts: Int32Array) => WasmBuildSession;
  /** Optional WASM bitmap word ops (discovery scaffolding). Absent => TS loops. */
  wordsOrInto?: (dst: Uint32Array, dstOffWords: number, src: Uint32Array, srcOffWords: number, wordCount: number) => void;
  wordsPopcount?: (words: Uint32Array, startWord: number, wordCount: number) => number;
  wordsFirstSet?: (words: Uint32Array, wordCount: number, startBit: number) => number;
};

/** Chunked builder session (WASM). chunk() returns the next unprocessed slot. */
export type WasmBuildSession = {
  chunk: (slots: number) => number;
  finish: () => {
    slotFeature: Int32Array;
    reps: number[];
    featureCount: number;
    probes: number;
    retrievalHashes: Uint32Array;
  };
};

export const tsKernel: GroupKernel = {
  hashFacts,
  hashRetrieval,
  signatureKey128,
  scoreQ6FromFacts,
  compareWithinScore,
};
