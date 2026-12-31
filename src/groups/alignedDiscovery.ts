/**
 * Analyzer-aligned block summaries (Phase 5, task 2 — DESIGN + prototype;
 * discovery skipping stays fail-closed until independently re-reviewed).
 *
 * Phase 4-C measured the literal-token bound unsound on real text
 * (56/300 sampled violations for "search index"): production
 * `extractFeatures` matches morphology/lemma/canonical forms that literal
 * string summaries cannot see, so a literal bound can sit BELOW a doc's
 * true score. This module builds block summaries from PRODUCTION ANALYZED
 * forms instead — the exact token/lemma streams on IndexedDocument
 * (`titleTokens`/`titleLemmas`/`bodyTokens`/`bodyLemmas`, stopword-aware
 * `nonStopTitle` counts) — keyed by analyzed token AND lemma strings.
 *
 * Query side mirrors production concept matching: a concept (from
 * AnalyzedQuery.concepts[].forms, the recall bag of surface/lemma/
 * canonical forms) is "present" for a doc when any of its forms appears
 * in the doc's analyzed token-or-lemma evidence. Bound facts are
 * component-wise upper bounds over the block under that semantics, using
 * the same optimistic formulas as retrievalDiscovery but with analyzed
 * counts and analyzed denominators (nonStopTitle). Soundness condition:
 * production concept matching must not see evidence outside
 * token∪lemma sets. Morphology-variant generation at query time (forms
 * bag) is inside the analyzed sets by construction; any residual
 * production-only matching path will show up as bound violations in the
 * self-test trials (block 14) — that measurement is the point.
 *
 * Round-3 re-review (report §16) falsified the bound on configured-key,
 * typo, and stub/prefix shapes. The bound API now takes EXPLICIT query
 * signals (`AlignedBoundSignals`, derived by `signalsFromAnalyzedQuery`
 * from production `AnalyzedQuery`): configured-class bound term, typo
 * tier (vocabulary widening + max typo bonus), and stub/prefix presence
 * (prefix widening over the index vocabulary). A null signal field (or a
 * missing signals object) fails closed — signals are never defaulted.
 *
 * Alignment is BY CONSTRUCTION (the builder consumes production analyzed
 * streams from a compiled index); there is no caller attestation. The
 * residual fail-closed rules are INTERNAL and derived from the query
 * forms themselves: version-like / dotted / very short forms (production
 * version/short-literal/dotted-span matching paths whose evidence is not
 * a plain analyzed-token presence) return a null bound (no skipping).
 * Configured-concept evidence is bounded optimistically (fact 21 at max)
 * when any form is present in the block. This module is NOT exported
 * from the barrel (index.ts) and must not be called from search paths
 * until independently re-reviewed; skipping stays unreachable.
 */
import { scoreQ6FromFacts, signatureKey128 } from "./kernel/kernel.js";
import { BLOCK_SIZE, type BlockBound } from "./retrievalDiscovery.js";
import { DIRECT_CLASS_SHIFT, EVIDENCE_FACT_COUNT, F, FLAG } from "./types.js";

export type AnalyzedDoc = {
  /** Dense unique document ordinal (0-based index into the corpus). */
  ordinal: number;
  titleTokens: readonly string[];
  titleLemmas: readonly string[];
  bodyTokens: readonly string[];
  bodyLemmas: readonly string[];
  /** Production summary streams (empty when the schema has no summary role). */
  summaryTokens?: readonly string[];
  summaryLemmas?: readonly string[];
  /** Production nonStopTitle length (titleCoverage/pq denominator). */
  nonStopTitleCount: number;
  related?: boolean;
};

type AlignedTerm = {
  blockBitmap: Uint32Array;
  blockCount: Uint32Array;
  maxTitleTf: Uint16Array;
  maxBodyTf: Uint16Array;
  maxSummaryTf: Uint16Array;
};

export type AlignedDiscoveryIndex = {
  docCount: number;
  blockCount: number;
  terms: Map<string, AlignedTerm>;
  blockMinNonStopTitle: Uint16Array;
  blockRelated: Uint8Array;
  bytesUsed: number;
  keyCount: number;
};

function newTerm(blockCount: number): AlignedTerm {
  return {
    blockBitmap: new Uint32Array(Math.ceil(blockCount / 32)),
    blockCount: new Uint32Array(blockCount),
    maxTitleTf: new Uint16Array(blockCount),
    maxBodyTf: new Uint16Array(blockCount),
    maxSummaryTf: new Uint16Array(blockCount),
  };
}

/** Per-field evidence counts: positions where token OR lemma equals key. */
function evidenceCounts(
  tokens: readonly string[],
  lemmas: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const n = Math.max(tokens.length, lemmas.length);
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const l = lemmas[i];
    if (t !== undefined) counts.set(t, (counts.get(t) ?? 0) + 1);
    if (l !== undefined && l !== t) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  return counts;
}

export function buildAlignedBlockDiscovery(docs: readonly AnalyzedDoc[]): AlignedDiscoveryIndex {
  const docCount = docs.length;
  // Size blocks from the maximum ORDINAL (not docs.length): sparse/offset
  // ordinals must not write past the typed arrays and silently drop docs.
  // Ordinals are contracted dense+unique; negative ordinals are skipped.
  let maxOrdinal = -1;
  for (const doc of docs) if (doc.ordinal > maxOrdinal) maxOrdinal = doc.ordinal;
  const blockCount = Math.max(1, Math.ceil((maxOrdinal + 1) / BLOCK_SIZE));
  const blockMinNonStopTitle = new Uint16Array(blockCount).fill(0xffff);
  const blockRelated = new Uint8Array(blockCount);
  const terms = new Map<string, AlignedTerm>();
  for (const doc of docs) {
    if (doc.ordinal < 0) continue;
    const b = Math.floor(doc.ordinal / BLOCK_SIZE);
    const nst = Math.max(1, doc.nonStopTitleCount);
    if (nst < (blockMinNonStopTitle[b] as number)) blockMinNonStopTitle[b] = nst;
    if (doc.related) blockRelated[b] = 1;
    const titleCounts = evidenceCounts(doc.titleTokens, doc.titleLemmas);
    const bodyCounts = evidenceCounts(doc.bodyTokens, doc.bodyLemmas);
    const summaryCounts = evidenceCounts(doc.summaryTokens ?? [], doc.summaryLemmas ?? []);
    const keys = new Set([...titleCounts.keys(), ...bodyCounts.keys(), ...summaryCounts.keys()]);
    for (const key of keys) {
      let td = terms.get(key);
      if (!td) { td = newTerm(blockCount); terms.set(key, td); }
      td.blockCount[b] = (td.blockCount[b] as number) + 1;
      td.blockBitmap[(b / 32) | 0] = (td.blockBitmap[(b / 32) | 0] as number) | (1 << (b % 32));
      const tt = titleCounts.get(key) ?? 0;
      const bt = bodyCounts.get(key) ?? 0;
      const st = summaryCounts.get(key) ?? 0;
      if (tt > (td.maxTitleTf[b] as number)) td.maxTitleTf[b] = tt;
      if (bt > (td.maxBodyTf[b] as number)) td.maxBodyTf[b] = bt;
      if (st > (td.maxSummaryTf[b] as number)) td.maxSummaryTf[b] = st;
    }
  }
  let bytes = blockMinNonStopTitle.byteLength + blockRelated.byteLength;
  for (const td of terms.values()) {
    bytes += td.blockBitmap.byteLength + td.blockCount.byteLength + td.maxTitleTf.byteLength + td.maxBodyTf.byteLength + td.maxSummaryTf.byteLength;
  }
  return { docCount, blockCount, terms, blockMinNonStopTitle, blockRelated, bytesUsed: bytes, keyCount: terms.size };
}

// Internal fail-closed rules derived from the QUERY FORMS (no caller
// attestation): production matching paths whose evidence is not plain
// analyzed-token presence — version tokens (digit + separator), dotted
// spans, and very short literals — make the bound unsound, so refuse.
function internalFormRisk(form: string): boolean {
  if (form.length <= 2) return true;
  if (form.includes(".")) return true;
  if (/\d/.test(form) && /[._-]/.test(form)) return true;
  return false;
}


export type AlignedBoundSignals = {
  /** Max configured-class bonus applicable to this query (0 = none possible,
   *  2 = key-in-title possible). Null = unknown → fail-closed. */
  configuredClass: 0 | 1 | 2 | null;
  /** Max production typo tier (fv units: 2 = edit-1, 1 = edit-2/repeat). Null → fail-closed. */
  typoTier: 0 | 1 | 2 | null;
  /** Any stub/prefix-form token in the query. Null → fail-closed. */
  stubPresent: boolean | null;
};

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = new Array<number>(n + 1);
    cur[0] = i;
    let rowMin = cur[0] as number;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
      if ((cur[j] as number) < rowMin) rowMin = cur[j] as number;
    }
    if (rowMin > 2) return 3;
    prev = cur;
  }
  return prev[n] as number;
}

/**
 * Derive bound signals from a production AnalyzedQuery (structural subset).
 * Total derivation or null per field — never a defaulted guess: a field is
 * determinable only when the analyzed-query shape actually carries the
 * evidence (tokens/concepts arrays, configured-span fields).
 */
export function signalsFromAnalyzedQuery(aq: {
  tokens?: readonly { surface?: string; surfaceNormalized?: string; completedToken?: string; sources?: readonly string[] }[] | null;
  concepts?: readonly { kind?: string }[] | null;
  configuredSequenceIntent?: unknown;
  configuredSpans?: readonly unknown[] | null;
  configuredPrefixSpans?: readonly unknown[] | null;
  prefixCompletion?: { completedToken?: string | null } | null;
}, vocab?: ReadonlySet<string> | Iterable<string>): AlignedBoundSignals {
  const tokens = aq?.tokens;
  if (!Array.isArray(tokens)) return { configuredClass: null, typoTier: null, stubPresent: null };
  const concepts = aq.concepts;
  const confFieldsPresent =
    aq.configuredSequenceIntent !== undefined || aq.configuredSpans !== undefined || aq.configuredPrefixSpans !== undefined;
  const confEvidence =
    aq.configuredSequenceIntent != null ||
    (Array.isArray(aq.configuredSpans) && aq.configuredSpans.length > 0) ||
    (Array.isArray(aq.configuredPrefixSpans) && aq.configuredPrefixSpans.length > 0) ||
    (Array.isArray(concepts) && concepts.some((c) => c?.kind === "configured-concept"));
  const configuredClass: 0 | 1 | 2 | null = confEvidence ? 2 : confFieldsPresent || Array.isArray(concepts) ? 0 : null;
  let typoTier: 0 | 1 | 2 = 0;
  let typoDeterminable = Array.isArray(tokens);
  let stubPresent: boolean | null = aq.prefixCompletion != null && aq.prefixCompletion.completedToken != null;
  const vocabSet: ReadonlySet<string> | null =
    vocab == null ? null : vocab instanceof Set ? vocab : new Set(vocab);
  for (const t of tokens) {
    const surf = t?.surface;
    const norm = t?.surfaceNormalized;
    if (typeof surf === "string" && typeof norm === "string" && norm !== surf && surf.length > 0) {
      const d = levenshtein(surf, norm);
      typoTier = Math.max(typoTier, d <= 1 ? 2 : 1) as 0 | 1 | 2;
    }
    if (Array.isArray(t?.sources) && t.sources.includes("repeat-collapse")) typoTier = Math.max(typoTier, 1) as 0 | 1 | 2;
    const comp = t?.completedToken;
    if (typeof surf === "string" && typeof comp === "string" && comp.length > surf.length && comp.startsWith(surf)) stubPresent = true;
  }
  if (stubPresent === false && vocabSet !== null) {
    // A stub token is a surface that is not itself a vocabulary word but
    // prefixes one (production prefix-form matching credits such tokens
    // regardless of unique completion). Without vocab this is undetectable
    // → null (fail-closed) rather than a defaulted false.
    stubPresent = false;
    for (const t of tokens) {
      const surf = t?.surface;
      if (typeof surf !== "string" || surf.length < 3 || vocabSet.has(surf)) continue;
      for (const w of vocabSet) if (w.length > surf.length && w.startsWith(surf)) { stubPresent = true; break; }
      if (stubPresent) break;
    }
  } else if (stubPresent === false && vocabSet === null) {
    stubPresent = null;
  }
  // Production typo bonus is DOC-dependent: any title token within edit
  // distance 2 of a query token earns it (fv tier 2 = lev1, 1 = lev2).
  // The sound signal is therefore the max tier ACHIEVABLE against the
  // corpus vocabulary. Without vocab, only repair evidence is
  // determinable; no-repair + no-vocab → unknown (null), never 0.
  if (vocabSet !== null) {
    const seenTok = new Set<string>();
    for (const t of tokens) {
      const tok = t?.normalized ?? t?.surfaceNormalized ?? t?.surface;
      if (typeof tok !== "string" || tok.length === 0 || seenTok.has(tok)) continue;
      seenTok.add(tok);
      for (const w of vocabSet) {
        if (w === tok || Math.abs(w.length - tok.length) > 2) continue;
        const d = levenshtein(w, tok);
        if (d === 1) { typoTier = 2; break; }
        if (d === 2) typoTier = Math.max(typoTier, 1) as 0 | 1 | 2;
      }
      if (typoTier === 2) break;
    }
  } else if (typoTier === 0) {
    typoDeterminable = false;
  }
  return { configuredClass, typoTier: typoDeterminable ? typoTier : null, stubPresent };
}

const expansionCache = new WeakMap<AlignedDiscoveryIndex, Map<string, string[]>>();

/** Vocabulary-widened keys for one token: itself, plus (stub) keys it prefixes,
 *  plus (typo) keys within edit distance 2. Overestimate = sound for a bound. */
function expandedKeys(index: AlignedDiscoveryIndex, tok: string, stub: boolean, typoTier: number): string[] {
  if (!stub && typoTier === 0) return [tok];
  let perIndex = expansionCache.get(index);
  if (!perIndex) { perIndex = new Map(); expansionCache.set(index, perIndex); }
  const cacheKey = `${stub ? 1 : 0}:${typoTier}:${tok}`;
  const hit = perIndex.get(cacheKey);
  if (hit) return hit;
  const out = new Set<string>([tok]);
  for (const k of index.terms.keys()) {
    if (stub && k.length > tok.length && k.startsWith(tok)) out.add(k);
    else if (typoTier > 0 && k !== tok && Math.abs(k.length - tok.length) <= 2 && levenshtein(k, tok) <= 2) out.add(k);
  }
  const arr = [...out];
  perIndex.set(cacheKey, arr);
  return arr;
}

/**
 * Optimistic bound tuple for one block under analyzer-aligned semantics.
 * `concepts` = per-concept expanded form lists (production forms bag);
 * `queryTokenCount` = production non-stop query token count (pq tightness).
 * Component-wise >= every doc's packed-lane evidence (see module header
 * for the soundness condition). Returns null fail-closed.
 */
export function boundAlignedFacts(
  index: AlignedDiscoveryIndex,
  concepts: readonly (readonly string[])[],
  queryTokenCount: number,
  block: number,
  signals: AlignedBoundSignals,
 ): BlockBound | null {
  // Explicit signals required: any unknown signal fails closed (never defaulted).
  if (!signals || signals.configuredClass === null || signals.typoTier === null || signals.stubPresent === null) return null;
  if (block < 0 || block >= index.blockCount || concepts.length === 0) return null;
  // Sub-token split (configured form-sequences like "transport layer security"
  // arrive as one forms-bag string; production credits the token sequence).
  const conceptForms: Array<Array<{ toks: string[]; len: number }>> = [];
  for (const forms of concepts) {
    if (forms.length === 0) return null;
    const perForm: Array<{ toks: string[]; len: number }> = [];
    for (const form of forms) {
      const toks = form.split(/\s+/).filter(Boolean);
      if (toks.length === 0) return null;
      for (const tok of toks) if (internalFormRisk(tok)) return null;
      perForm.push({ toks, len: form.length });
    }
    conceptForms.push(perForm);
  }
  const nC = concepts.length;
  const minNonStop = Math.max(1, index.blockMinNonStopTitle[block] as number);
  let titleConcepts = 0, bodyConcepts = 0, eitherConcepts = 0;
  let summaryPresent = false;
  let titleMatchUpper = 0; // Σ over forms of maxTitleTf (loose, sound)
  let occUpper = 0;
  let minMaxBodyTf = Number.POSITIVE_INFINITY;
  let matchedCharsUpper = 0, totalChars = 0;
  for (const forms of conceptForms) {
    let cTitle = false, cBody = false, cMaxBody = 0, cMaxLen = 0;
    for (const { toks, len } of forms) {
      if (len > cMaxLen) cMaxLen = len;
      let formTitle = true, formBody = false;
      for (const tok of toks) {
        let tMax = 0, bMax = 0;
        for (const k of expandedKeys(index, tok, signals.stubPresent, signals.typoTier)) {
          const td = index.terms.get(k);
          if (!td) continue;
          const tt = td.maxTitleTf[block] as number;
          const bt = td.maxBodyTf[block] as number;
          const st = td.maxSummaryTf[block] as number;
          if (st > 0) summaryPresent = true;
          if (tt > tMax) tMax = tt;
          if (bt > bMax) bMax = bt;
          titleMatchUpper += tt;
          occUpper += bt;
        }
        if (tMax === 0) formTitle = false;
        if (bMax > 0) formBody = true;
        if (bMax > cMaxBody) cMaxBody = bMax;
      }
      if (formTitle) cTitle = true;
      if (formBody) cBody = true;
    }
    totalChars += cMaxLen;
    if (cTitle) { titleConcepts++; matchedCharsUpper += cMaxLen; }
    if (cBody) bodyConcepts++;
    if (cTitle || cBody) eitherConcepts++;
    if (cMaxBody < minMaxBodyTf) minMaxBodyTf = cMaxBody;
  }
  if (!Number.isFinite(minMaxBodyTf)) minMaxBodyTf = 0;
  const titlePresent = titleConcepts > 0;
  const bodyPresent = bodyConcepts > 0;
  const covB = titleConcepts / nC;
  const compB = totalChars > 0 ? Math.min(1, matchedCharsUpper / totalChars) : 0;
  const tightB = Math.min(1, Math.max(0, queryTokenCount) / minNonStop);
  const pqFx = Math.round(10000 * (0.5 * covB + 0.3 * compB + 0.2 * tightB));
  const titleCovFx = Math.min(10000, Math.round(10000 * (titleMatchUpper / minNonStop)));

  let flags = 0;
  if (titlePresent) {
    flags |= FLAG.EXACT_TITLE_TOKEN | FLAG.TYPED_SURFACE | FLAG.MORPHOLOGY_TITLE;
    if (minNonStop <= Math.max(1, queryTokenCount)) flags |= FLAG.EXACT_TITLE;
  }
  if (summaryPresent) flags |= FLAG.EXACT_TITLE_OR_SUMMARY_PHRASE;
  const dcBand = titlePresent ? 3 : bodyPresent ? 1 : 0;
  flags |= dcBand << DIRECT_CLASS_SHIFT;
  if (nC >= 2) flags |= FLAG.MULTI_CONCEPT;

  const facts = new Int32Array(EVIDENCE_FACT_COUNT);
  facts[F.TITLE_CONCEPT_MASK] = (1 << Math.min(31, nC)) - 1;
  facts[F.BODY_CONCEPT_MASK] = facts[F.TITLE_CONCEPT_MASK];
  facts[F.FLAGS] = flags;
  facts[F.QUERY_COVERAGE_MILLI] = Math.round(covB * 10000);
  facts[F.TITLE_COVERAGE_MILLI] = titleCovFx;
  facts[F.TITLE_PREFIX_QUALITY_MILLI] = Math.min(10000, pqFx);
  facts[F.BODY_LEXICAL_MILLI] = Math.round((bodyConcepts / nC) * 10000);
  facts[F.LEXICAL_COVERAGE_MILLI] = Math.round((eitherConcepts / nC) * 10000);
  facts[F.BODY_PHRASE_COUNT] = nC >= 2 ? minMaxBodyTf : 0;
  facts[F.DIRECT_BODY_OCCURRENCE_COUNT] = occUpper;
  // Phrase adjacency credit can come from a title phrase match as well as
  // body coverage (production phraseAdjacency from titlePhraseFrequency).
  facts[F.PHRASE_ADJACENCY_Q4] =
    (nC >= 2 && (bodyConcepts === nC || titleConcepts === nC)) || (signals.configuredClass > 0 && titlePresent) ? 4 : 0;
  // Typo bonus bounded by the signal tier (fv units: tier*10 → +0.35M/tier).
  facts[F.TYPO_PACKED] = signals.typoTier > 0 ? signals.typoTier * 10 : 0;
  facts[F.TITLE_TOKEN_COUNT] = Math.min(0xffff, minNonStop);
  facts[F.CONTEXTUAL_PREFIX_MILLI] = titlePresent ? 10000 : 0;
  // Configured-form evidence (fact 21) bounded optimistically at max when
  // any form is present in the block (sound overestimate); other
  // score-only facts 18-20/22/23 bound at 0 (packed lane); order facts
  // 24-26 at 0 (score-irrelevant).
  // Configured-class bound term comes from the explicit signal (never
  // defaulted): fact = signal value; form evidence optimistic at max only
  // when a configured match is possible and some form is present.
  if (signals.configuredClass > 0 && (titlePresent || bodyPresent || summaryPresent)) {
    facts[F.CONFIGURED_CLASS] = signals.configuredClass;
    facts[F.CONFIGURED_FORM_EVIDENCE_MILLI] = 10000;
  }
  const scoreQ6 = scoreQ6FromFacts(facts, 0);
  const signatureKey = new Uint32Array(4);
  signatureKey128(facts, 0, signatureKey, 0);
  return { facts, scoreQ6, signatureKey };
}
