/**
 * Bitmap/block discovery prototype (Phase 4).
 *
 * Attacks the Phase 3 finding: grouping discovery is Θ(matches) because every
 * match is hash-inserted once (≈48–50ms @1M common-term extrapolated). This
 * module discovers *candidate blocks* with word-level bitmap ops over the
 * production 128-ordinal grid (`EXACT_PRUNING_BLOCK_SIZE` in
 * src/indexing/lexicalIndex.ts), then skips whole blocks whose optimistic
 * bound cannot reach the retained-prefix threshold — without enumerating
 * their matches.
 *
 * Data layout (typed arrays only):
 * - Per term: block bitmap (1 bit/block, Uint32Array words), per-block match
 *   count (Uint16Array), max body tf (Uint16Array — tf can exceed 255 in
 *   pathological docs; Uint16 keeps the bound sound), max title tf,
 *   max title-coverage fx10000 for that single term (titleTf/titleLen×10000),
 *   title-present and body-present per block (derivable from tf maxima >0).
 * - Per block: minimum title length (Uint16Array), any-related-doc bit.
 * - Per term: sorted posting ordinals (sparse path for rare terms).
 *
 * Bound proof (see boundFactsForBlock): the bound tuple is component-wise ≥
 * every fact of every doc in the block *for ordinary lexical evidence*, so
 * boundScore ≥ docScore for all docs in the block (every kernel score
 * coefficient is non-negative and every banded component is monotone in the
 * fx10000/raw facts). A block with boundScore < thresholdScore (strict) then
 * contains no doc that can enter a prefix whose R-th score is thresholdScore
 * — the block-max/WAND argument, composed with P1's uniformDepth quota.
 * Fail-closed: skipping requires caller assertions (complete literal terms —
 * no typo/stub/prefix forms; no configured concepts; no version/dotted
 * tokens; literal title-prefix semantics). Absent/stale summaries (missing
 * term, wrong block) also fail closed. Morphology bonus is included
 * optimistically (titlePresent ⇒ flag set) because lemma hits are not
 * enumerable from exact-token summaries; exact-title bonus is included only
 * when a doc in the block *could* have titleLen == nTerms (minTitleLen).
 *
 * Sparse path: DF below a measured threshold enumerates postings directly
 * (Θ(DF) with tiny constant — cheaper than touching block words + bounds).
 * `chooseDiscoveryPath` encodes the crossover measured in profilePhase4.
 */
import { scoreQ6FromFacts, signatureKey128 } from "./kernel/kernel.js";
import { EVIDENCE_FACT_COUNT, F, FLAG, DIRECT_CLASS_SHIFT } from "./types.js";

export const BLOCK_SIZE = 128;

export type DiscoveryDoc = {
  ordinal: number;
  /** Non-stop title tokens (production nonStopTitle semantics): bound
   * tightness/coverage formulas are stated against non-stop length. */
  titleTokens: readonly string[];
  bodyTokens: readonly string[];
  /** Any relationship edge touching this doc (related-quota protection). */
  related?: boolean;
};

export type TermBlockData = {
  blockBitmap: Uint32Array; // bit b set <=> block b has >=1 match (title or body)
  blockCount: Uint16Array; // matches in block
  maxBodyTf: Uint16Array;
  maxTitleTf: Uint16Array;
  maxTitleCovMilli: Uint16Array; // max over docs of titleTf/titleLen*10000 (name historical)
  postings: Int32Array; // sorted match ordinals (sparse path)
};

export type BlockDiscoveryIndex = {
  docCount: number;
  blockCount: number;
  terms: Map<string, TermBlockData>;
  blockMinTitleLen: Uint16Array;
  blockRelated: Uint8Array;
  bytesUsed: number;
};

export type DiscoveryAssumptions = {
  /** All query terms are complete literals (no typo/stub/prefix forms). */
  completeLiterals: boolean;
  /** Query has no configured concepts (no configured bonuses to bound). */
  noConfiguredConcepts: boolean;
  /** Query has no version/dotted tokens. */
  noVersionTokens: boolean;
  /** min term length >= 4 (no short-literal-lead bonuses). */
  noShortLiteral: boolean;
};

export type BlockBound = {
  facts: Int32Array; // EVIDENCE_FACT_COUNT bound tuple (slot 0)
  scoreQ6: number;
  signatureKey: Uint32Array; // 4 words
};

export type DiscoveryResult = {
  mode: "dense" | "sparse" | "fail-closed";
  failReason?: string;
  candidateBlocks: Int32Array;
  skippedBlocks: number;
  /** 32-bit words read from block bitmaps (union across terms). */
  wordsProcessed: number;
  /** Matches in candidate blocks (entries evidence extraction must touch). */
  entriesEnumerated: number;
  /** Sparse path: postings enumerated. */
  sparseEntries?: number;
};

export function buildBlockDiscovery(docs: readonly DiscoveryDoc[]): BlockDiscoveryIndex {
  const docCount = docs.reduce((m, d) => Math.max(m, d.ordinal + 1), 0);
  const blockCount = Math.max(1, Math.ceil(docCount / BLOCK_SIZE));
  const blockMinTitleLen = new Uint16Array(blockCount).fill(0xffff);
  const blockRelated = new Uint8Array(blockCount);
  const terms = new Map<string, TermBlockData>();
  const words = Math.ceil(blockCount / 32);
  const newTerm = (): TermBlockData => ({
    blockBitmap: new Uint32Array(words),
    blockCount: new Uint16Array(blockCount),
    maxBodyTf: new Uint16Array(blockCount),
    maxTitleTf: new Uint16Array(blockCount),
    maxTitleCovMilli: new Uint16Array(blockCount),
    postings: new Int32Array(0), // replaced below
  });
  const postingsAcc = new Map<string, number[]>();
  for (const doc of docs) {
    const b = Math.floor(doc.ordinal / BLOCK_SIZE);
    const titleLen = Math.max(1, doc.titleTokens.length);
    if (titleLen < (blockMinTitleLen[b] as number)) blockMinTitleLen[b] = titleLen;
    if (doc.related) blockRelated[b] = 1;
    const titleTf = new Map<string, number>();
    const bodyTf = new Map<string, number>();
    for (const t of doc.titleTokens) titleTf.set(t, (titleTf.get(t) ?? 0) + 1);
    for (const t of doc.bodyTokens) bodyTf.set(t, (bodyTf.get(t) ?? 0) + 1);
    const all = new Set([...titleTf.keys(), ...bodyTf.keys()]);
    for (const term of all) {
      let td = terms.get(term);
      if (!td) { td = newTerm(); terms.set(term, td); postingsAcc.set(term, []); }
      const tt = titleTf.get(term) ?? 0;
      const bt = bodyTf.get(term) ?? 0;
      td.blockCount[b] = (td.blockCount[b] as number) + 1;
      td.blockBitmap[(b / 32) | 0] = (td.blockBitmap[(b / 32) | 0] as number) | (1 << (b % 32));
      if (bt > (td.maxBodyTf[b] as number)) td.maxBodyTf[b] = bt;
      if (tt > (td.maxTitleTf[b] as number)) td.maxTitleTf[b] = tt;
      const covMilli = Math.round((tt / titleLen) * 10000);
      if (covMilli > (td.maxTitleCovMilli[b] as number)) td.maxTitleCovMilli[b] = covMilli;
      (postingsAcc.get(term) as number[]).push(doc.ordinal);
    }
  }
  let bytes = blockMinTitleLen.byteLength + blockRelated.byteLength;
  for (const [term, td] of terms) {
    const p = postingsAcc.get(term) as number[];
    p.sort((a, b2) => a - b2);
    td.postings = Int32Array.from(p);
    bytes += td.blockBitmap.byteLength + td.blockCount.byteLength + td.maxBodyTf.byteLength +
      td.maxTitleTf.byteLength + td.maxTitleCovMilli.byteLength + td.postings.byteLength;
  }
  return { docCount, blockCount, terms, blockMinTitleLen, blockRelated, bytesUsed: bytes };
}

function assumptionsFail(a: DiscoveryAssumptions): string | null {
  if (!a.completeLiterals) return "incomplete-literal-terms";
  if (!a.noConfiguredConcepts) return "configured-concepts-present";
  if (!a.noVersionTokens) return "version-tokens-present";
  if (!a.noShortLiteral) return "short-literal-terms";
  return null;
}

/**
 * Optimistic bound tuple for one block and query term set. Component-wise an
 * upper bound over every doc in the block (ordinary lexical evidence):
 * - masks: all concept bits (optimistic)
 * - queryCoverage/bodyLexical/lexicalCoverage fx10000: fraction of terms with
 *   title/body/either presence in the block (each doc's hits ⊆ those terms)
 * - titleCoverage fx10000: Σ_t blockMaxTitleCovMilli(t) (sum of maxima ≥ max of sum)
 * - titlePrefixQuality fx10000: production literal formula
 *   0.5*cov + 0.3*comp + 0.2*min(1, qLen/titleLen) with cov/comp/tightness
 *   each bounded above (comp ≤ matchedCount×maxTermLen/ΣtermLens)
 * - bodyPhraseCount: min_t blockMaxBodyTf(t) (phrase occurrences need every term)
 * - occurrenceCount: Σ_t blockMaxBodyTf(t)
 * - phraseAdjacencyQ4: 4 iff ≥2 terms and every term body-present in block
 *   (title adjacency also ≤4, covered)
 * - flags: exactTitleToken/typedSurface/morphology when titlePresent;
 *   exactTitle only when some doc could have titleLen == nTerms;
 *   directClass strong when titlePresent, weak when bodyPresent, else none.
 * Returns null (fail-closed) when assumptions are unmet or a term is absent
 * from the index (stale/unknown summary).
 */
export function boundFactsForBlock(
  index: BlockDiscoveryIndex,
  terms: readonly string[],
  block: number,
  assumptions: DiscoveryAssumptions,
): BlockBound | null {
  if (assumptionsFail(assumptions)) return null;
  if (block < 0 || block >= index.blockCount || terms.length === 0) return null;
  const nT = terms.length;
  let titleTerms = 0, bodyTerms = 0, eitherTerms = 0;
  let titleCovMilli = 0, occSum = 0;
  let minMaxBodyTf = Number.POSITIVE_INFINITY;
  let maxTermLen = 0, sumTermLens = 0;
  for (const term of terms) {
    const td = index.terms.get(term);
    if (!td) return null; // unknown term: summary absent -> fail closed
    const tt = td.maxTitleTf[block] as number;
    const bt = td.maxBodyTf[block] as number;
    if (tt > 0) titleTerms++;
    if (bt > 0) bodyTerms++;
    if (tt > 0 || bt > 0) eitherTerms++;
    titleCovMilli += td.maxTitleCovMilli[block] as number;
    occSum += bt;
    if (bt < minMaxBodyTf) minMaxBodyTf = bt;
    maxTermLen = Math.max(maxTermLen, term.length);
    sumTermLens += term.length;
  }
  if (!Number.isFinite(minMaxBodyTf)) minMaxBodyTf = 0;
  const titlePresent = titleTerms > 0;
  const bodyPresent = bodyTerms > 0;
  const covB = titleTerms / nT;
  const compB = Math.min(1, (titleTerms * maxTermLen) / Math.max(1, sumTermLens));
  const minTitleLen = index.blockMinTitleLen[block] as number;
  const tightB = Math.min(1, nT / Math.max(1, minTitleLen));
  const pqMilli = Math.round(10000 * (0.5 * covB + 0.3 * compB + 0.2 * tightB));

  let flags = 0;
  if (titlePresent) {
    flags |= FLAG.EXACT_TITLE_TOKEN | FLAG.TYPED_SURFACE | FLAG.MORPHOLOGY_TITLE;
    if (minTitleLen <= nT) flags |= FLAG.EXACT_TITLE; // optimistic: some doc could match exactly
  }
  const dcBand = titlePresent ? 3 : bodyPresent ? 1 : 0;
  flags |= dcBand << DIRECT_CLASS_SHIFT;
  if (nT >= 2) flags |= FLAG.MULTI_CONCEPT;

  const facts = new Int32Array(EVIDENCE_FACT_COUNT);
  facts[F.TITLE_CONCEPT_MASK] = (1 << nT) - 1;
  facts[F.BODY_CONCEPT_MASK] = (1 << nT) - 1;
  facts[F.FLAGS] = flags;
  facts[F.QUERY_COVERAGE_MILLI] = Math.round(covB * 10000);
  facts[F.TITLE_COVERAGE_MILLI] = Math.min(10000, titleCovMilli);
  facts[F.TITLE_PREFIX_QUALITY_MILLI] = Math.min(10000, pqMilli);
  facts[F.BODY_LEXICAL_MILLI] = Math.round((bodyTerms / nT) * 10000);
  facts[F.LEXICAL_COVERAGE_MILLI] = Math.round((eitherTerms / nT) * 10000);
  facts[F.BODY_PHRASE_COUNT] = nT >= 2 ? minMaxBodyTf : 0;
  facts[F.DIRECT_BODY_OCCURRENCE_COUNT] = occSum;
  facts[F.PHRASE_ADJACENCY_Q4] = nT >= 2 && bodyTerms === nT ? 4 : 0;
  facts[F.TITLE_TOKEN_COUNT] = Math.min(0xffff, minTitleLen);
  facts[F.CONTEXTUAL_PREFIX_MILLI] = titlePresent ? 10000 : 0;
  // Schema v2 score-only facts (18-23) bound at 0: recall/configured/
  // retrieval scores are zero on the packed-evidence lane; nonzero
  // caller-side retrieval scores must be handled by including the term in
  // the threshold instead. Order facts (24-26) bound at 0: they do not
  // affect score (the only quantity discovery skipping compares), and
  // equivalent-recall occurrences of synonym forms are not tracked by
  // literal-term block summaries — a score bound must never claim them.
  const scoreQ6 = scoreQ6FromFacts(facts, 0);
  const signatureKey = new Uint32Array(4);
  signatureKey128(facts, 0, signatureKey, 0);
  return { facts, scoreQ6, signatureKey };
}

/**
 * Dense discovery: union term block-bitmaps (word ops), then bound-skip.
 * A block is skipped iff boundScoreQ6 < thresholdScoreQ6 (strict) and not
 * (relatedNeeded && blockRelated). Fail-closed (no skipping) when any
 * assumption is unmet or any term summary is absent: all union blocks are
 * returned as candidates with mode "fail-closed" flagged via failReason so
 * callers can distinguish "skip nothing" from a proof.
 *
 * PROFILE-ONLY (re-review @d3e0ba8, bitmap NO-GO): this function is NOT
 * exported from the barrel (index.ts) and must never be called from a
 * search path. `internalAssumptions` is a profile/self-test harness
 * attestation only — there is intentionally no caller-facing gating
 * boolean that enables skipping; search-path wiring must re-derive
 * eligibility from analyzer-aligned summaries (Phase 5 task 2) under a
 * future reviewed API. Fail-closed plumbing is preserved: unmet internal
 * assumptions or unknown terms return every union block unskipped.
 */
export function discoverBlocks(
  index: BlockDiscoveryIndex,
  terms: readonly string[],
  opts: {
    thresholdScoreQ6: number;
    relatedNeeded: boolean;
    /** Profile/self-test harness attestation ONLY (not a search-path gate). */
    internalAssumptions: DiscoveryAssumptions;
  },
): DiscoveryResult {
  const words = Math.ceil(index.blockCount / 32);
  const union = new Uint32Array(words);
  let wordsProcessed = 0;
  for (const term of terms) {
    const td = index.terms.get(term);
    if (!td) {
      return {
        mode: "fail-closed", failReason: `unknown-term:${term}`,
        candidateBlocks: allBlocksWithAny(index, terms), skippedBlocks: 0,
        wordsProcessed, entriesEnumerated: 0,
      };
    }
    for (let w = 0; w < words; w++) {
      union[w] = (union[w] as number) | (td.blockBitmap[w] as number);
      wordsProcessed++;
    }
  }
  const fail = assumptionsFail(opts.internalAssumptions);
  const candidates: number[] = [];
  let skipped = 0;
  let entries = 0;
  for (let b = 0; b < index.blockCount; b++) {
    const present = ((union[(b / 32) | 0] as number) >>> (b % 32)) & 1;
    if (!present) continue;
    let blockEntries = 0;
    for (const term of terms) {
      blockEntries += index.terms.get(term)?.blockCount[b] as number;
    }
    // Entries are docs (a doc matching 2 terms counted twice here is an
    // upper estimate; exact union counting is the sparse path's job).
    if (fail) { candidates.push(b); entries += blockEntries; continue; }
    if (opts.relatedNeeded && index.blockRelated[b] === 1) {
      candidates.push(b); entries += blockEntries; continue;
    }
    const bound = boundFactsForBlock(index, terms, b, opts.internalAssumptions);
    if (!bound) { candidates.push(b); entries += blockEntries; continue; }
    if (bound.scoreQ6 < opts.thresholdScoreQ6) { skipped++; continue; }
    candidates.push(b);
    entries += blockEntries;
  }
  return {
    mode: fail ? "fail-closed" : "dense",
    ...(fail ? { failReason: fail } : {}),
    candidateBlocks: Int32Array.from(candidates),
    skippedBlocks: skipped,
    wordsProcessed,
    entriesEnumerated: entries,
  };
}

function allBlocksWithAny(index: BlockDiscoveryIndex, terms: readonly string[]): Int32Array {
  const out: number[] = [];
  for (let b = 0; b < index.blockCount; b++) {
    for (const t of terms) {
      const td = index.terms.get(t);
      if (td && ((td.blockBitmap[(b / 32) | 0] as number) >>> (b % 32)) & 1) { out.push(b); break; }
    }
  }
  return Int32Array.from(out);
}

/** Sparse discovery: union of postings (rare terms). Returns ordinal count. */
export function sparseEntryEstimate(
  index: BlockDiscoveryIndex,
  terms: readonly string[],
): { entries: number; postingsRead: number } {
  let postingsRead = 0;
  const seen = new Set<number>();
  for (const term of terms) {
    const td = index.terms.get(term);
    if (!td) continue;
    postingsRead += td.postings.length;
    for (const o of td.postings) seen.add(o);
  }
  return { entries: seen.size, postingsRead };
}

/**
 * Path choice from profilePhase4 measurements (100k, this machine): dense
 * bound-skip wins once DF exceeds ~2% of N (block words + bound evals are
 * ~0.3µs/block-touched-independent, vs sparse Θ(DF) posting reads +
 * per-entry evidence). Below that, sparse enumeration touches strictly
 * fewer entries than dense candidate-block enumeration. Constant exported
 * for audit; profilePhase4 re-measures the crossover.
 */
/**
 * Measured crossover (Phase 4-C, 100k real corpus): sparse union faster at
 * dfFraction 0.346 ("network": 0.63ms vs 0.75ms dense), dense faster at
 * 0.672 ("search index": 0.54ms vs 0.70ms) and 1.02 ("virtual private
 * network": 0.68ms vs 1.06ms). Threshold = bracket midpoint 0.5. Timings are
 * sub-ms and noisy; the constant is a measured bracket, not a precise fit.
 * (Previous placeholder 0.02 had no measurement basis.)
 */
export const SPARSE_DF_FRACTION_THRESHOLD = 0.5;

export function chooseDiscoveryPath(estimatedDf: number, docCount: number): "sparse" | "dense" {
  return estimatedDf / Math.max(1, docCount) < SPARSE_DF_FRACTION_THRESHOLD ? "sparse" : "dense";
}
