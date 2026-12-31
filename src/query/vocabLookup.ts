/**
 * Per-index reusable vocabulary lookups for query analysis.
 *
 * Replaces the per-query `new Set(vocabulary)` clones and linear
 * prefix/typo scans in `analyze.ts` / `SearchEngine.ts` with sorted term
 * arrays + binary search, plus a 3-disjoint-segment index for bounded
 * (<= 2 edit) candidate generation. One `VocabLookup` is built per distinct
 * vocabulary scope and reused across queries. Scopes whose contents are
 * identical share a single `VocabLookup` (and its lazily built segment
 * indexes); scopes are invalidated as follows, so mutation cannot leave
 * stale results behind:
 *
 * - Plugin `lexicon()` / `lemmaTableKeys()` contributions are
 *   content-fingerprinted per query with a 128-bit commutative hash
 *   (see `strongWordHash`), at any plugin size.
 * - Direct `analyzeQuery` caller collections (Set/Map/Array) are likewise
 *   content-fingerprinted at any size: correctness first for caller-owned
 *   collections. Hashing a 500k-term caller lexicon costs ~30 ms per call
 *   (measured); the direct API is not the hot engine path.
 * - Engine-internal index sets (`titleTokenSet` / `surfaceVocabulary`)
 *   are build-time snapshots owned by the index: replaced wholesale on
 *   re-index, never mutated in place by the engine. Small sets (<= 4096)
 *   are content-hashed per query as well; large sets validate by set
 *   identity + size + generation tag, i.e. replace-don't-mutate — an
 *   in-place same-size swap of a large index set after `index()` is not
 *   detected; replace the set or bump `vocabGeneration`/`generation`.
 *
 * Memory budget (retained per distinct-content scope, strings shared with
 * the source collections): sorted words + length buckets ~16 bytes/word;
 * the <= 2-edit segment index ~300 bytes/word measured at 500k words
 * (149 MB), built lazily on first typo generation; the <= 3-edit repair
 * index ~350 bytes/word (174 MB at 500k), built only when unknown-token
 * repair is actually invoked. Scopes with identical contents share one
 * lookup, so a profile with N distinct scope contents retains at most N
 * segment indexes. Vocabularies above `VocabLookup.segmentIndexWordCap`
 * (1,000,000 words) skip segment indexes entirely and fall back to exact
 * length-band scans, bounding retained segment memory regardless of
 * vocabulary size.
 *
 * Distinct scopes preserved from the pre-index implementation:
 * - `lex`       title/prefix base words union plugin `lexicon()` (all lengths)
 * - `prefix`    surface words union plugin `lexicon()` (all lengths)
 * - `spelling`  `lex` union plugin `lemmaTableKeys()` of length >= 5
 * - `typo`      title words union plugin `lexicon()`/`lemmaTableKeys()` >= 5
 * - `surface`   raw surface vocabulary, no plugin union (engine attach check)
 *
 * Internal. Not a public root export.
 */

import {
  allowPrefixMatch,
  DEFAULT_STOP,
  levenshteinAtMost,
} from "../text/text.js";
import { isAllDigitToken } from "../text/versionForms.js";
import { throwIfAborted } from "../cancel.js";
import type { SearchIndex, SearchPlugin } from "../types.js";

/** Minimum length for lemma-table keys to join typo generation (legacy rule). */
export const MIN_SPELLING_KEY_LENGTH = 5;
/** Legacy final-token prefix gates, unchanged. */
const MIN_FINAL_PREFIX_LEN = 4;
const MAX_PREFIX_COMPLETIONS = 48;
/** Queries shorter than this use an exact length-band scan (segments would be length 1). */
const SEGMENT_MIN_QUERY_LENGTH = 6;
const MAX_UNSORTED_CACHE_ENTRIES = 8;

function isDigitOnly(word: string): boolean {
  return /^\d+$/.test(word);
}

function isPlausibleCompletionToken(word: unknown): boolean {
  return typeof word === "string" && /^[a-z]+$/.test(word);
}

/**
 * 32-bit FNV-1a over the `len` code units of `text` starting at `start`.
 * Used ONLY for segment-index bucket keys, where collisions are harmless:
 * every generated candidate is verified with bounded exact Levenshtein.
 * Never use it for invalidation fingerprints (32-bit birthday collisions
 * are findable in ~260k tries — e.g. "qorzyq"/"jppzye" collide).
 */
function hashSubstring(text: string, start: number, len: number): number {
  let h = 0x811c9dc5;
  for (let i = start; i < start + len; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Strong 128-bit content hash of one word (cyrb128 algorithm): four
 * independent 32-bit lanes with full avalanche finalization. Used for all
 * invalidation fingerprints (plugin contributions and caller/index
 * collection contents). Birthday collision work factor is ~2^64 — the
 * demonstrated 32-bit FNV collision pair separates, and finding a swap
 * that preserves a 128-bit commutative fingerprint is infeasible.
 * Measured ~29 ms per 500k short words in node (faster than the FNV-1a
 * it replaces); per-word SHA-256 measured ~868 ms at the same size and
 * was rejected for the per-query plugin path.
 */
function strongWordHash(word: unknown): [number, number, number, number] {
  const str = typeof word === "string" ? word : `${typeof word}:${String(word)}`;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  let h3 = 0x9e3779b9;
  let h4 = 0x85ebca6b;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h3 = Math.imul(h3 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h1 = Math.imul(h1 ^ ch, 668265263);
    h4 = Math.imul(h4 ^ ch, 974634211);
    h4 ^= h3 >> 2;
    h3 ^= h4;
    h1 ^= h2 >> 2;
    h2 ^= h1;
    h1 ^= h4 >> 2;
    h4 ^= h1;
    h2 ^= h3 >> 2;
    h3 ^= h2;
  }
  const len = str.length;
  h1 ^= len;
  h2 ^= len;
  h3 ^= len;
  h4 ^= len;
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  h3 = Math.imul(h3 ^ (h3 >>> 16), 2246822507);
  h3 ^= Math.imul(h4 ^ (h4 >>> 13), 3266489909);
  h4 = Math.imul(h4 ^ (h4 >>> 16), 2246822507);
  h4 ^= Math.imul(h3 ^ (h3 >>> 13), 3266489909);
  return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}

/**
 * Balanced 3-way partition sizes for a token of length `m`: contiguous,
 * covering, differing by at most one, larger segments first.
 */
function partitionSizes(m: number): [number, number, number] {
  const base = Math.floor(m / 3);
  const rem = m - base * 3;
  return [base + (rem > 0 ? 1 : 0), base + (rem > 1 ? 1 : 0), base];
}

interface QuerySegment {
  text: string;
  start: number;
}

function partitionToken(token: string): QuerySegment[] {
  const sizes = partitionSizes(token.length);
  const out: QuerySegment[] = [];
  let start = 0;
  for (const size of sizes) {
    out.push({ text: token.slice(start, start + size), start });
    start += size;
  }
  return out;
}

/**
 * Segment lengths a candidate of length `n` must be indexed under so every
 * query of length `m` with |m - n| <= 2 and m >= SEGMENT_MIN_QUERY_LENGTH
 * can probe it. Only lengths >= 2 occur for m >= 6.
 */
function segmentLengthsForCandidateLength(n: number): number[] {
  const out = new Set<number>();
  const lo = Math.max(SEGMENT_MIN_QUERY_LENGTH, n - 2);
  for (let m = lo; m <= n + 2; m++) {
    for (const size of partitionSizes(m)) {
      if (size >= 2) out.add(size);
    }
  }
  return [...out];
}

/** Balanced 4-way partition sizes (for the independent <= 3-edit near check). */
function partition4Sizes(m: number): [number, number, number, number] {
  const base = Math.floor(m / 4);
  const rem = m - base * 4;
  return [
    base + (rem > 0 ? 1 : 0),
    base + (rem > 1 ? 1 : 0),
    base + (rem > 2 ? 1 : 0),
    base,
  ];
}

function partition4Token(token: string): QuerySegment[] {
  const sizes = partition4Sizes(token.length);
  const out: QuerySegment[] = [];
  let start = 0;
  for (const size of sizes) {
    out.push({ text: token.slice(start, start + size), start });
    start += size;
  }
  return out;
}

/** Segment lengths for the <= 3-edit index: queries of length >= 8 (segments >= 2), candidate band +-3. */
function nearSegmentLengthsForCandidateLength(n: number): number[] {
  const out = new Set<number>();
  const lo = Math.max(8, n - 3);
  for (let m = lo; m <= n + 3; m++) {
    for (const size of partition4Sizes(m)) {
      if (size >= 2) out.add(size);
    }
  }
  return [...out];
}

interface SegmentBucket {
  hashes: Uint32Array;
  ids: Uint32Array;
  poss: Uint32Array;
}

/** In-place 2-pass 16-bit radix sort of bucket entries by hash ascending. */
function sortBucketByHash(bucket: SegmentBucket): void {
  const count = bucket.hashes.length;
  if (count < 2) return;
  const auxH = new Uint32Array(count);
  const auxI = new Uint32Array(count);
  const auxP = new Uint32Array(count);
  const counts = new Uint32Array(65536);
  const passes: Array<{
    srcH: Uint32Array; srcI: Uint32Array; srcP: Uint32Array;
    dstH: Uint32Array; dstI: Uint32Array; dstP: Uint32Array;
    shift: number;
  }> = [
    { srcH: bucket.hashes, srcI: bucket.ids, srcP: bucket.poss, dstH: auxH, dstI: auxI, dstP: auxP, shift: 0 },
    { srcH: auxH, srcI: auxI, srcP: auxP, dstH: bucket.hashes, dstI: bucket.ids, dstP: bucket.poss, shift: 16 },
  ];
  for (const pass of passes) {
    counts.fill(0);
    for (let i = 0; i < count; i++) counts[(pass.srcH[i] >>> pass.shift) & 0xffff]++;
    let offset = 0;
    for (let b = 0; b < 65536; b++) {
      const c = counts[b];
      counts[b] = offset;
      offset += c;
    }
    for (let i = 0; i < count; i++) {
      const dest = counts[(pass.srcH[i] >>> pass.shift) & 0xffff]++;
      pass.dstH[dest] = pass.srcH[i];
      pass.dstI[dest] = pass.srcI[i];
      pass.dstP[dest] = pass.srcP[i];
    }
  }
}

function equalRange(hashes: Uint32Array, hash: number): [number, number] {
  let lo = 0;
  let hi = hashes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (hashes[mid] < hash) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  hi = hashes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (hashes[mid] <= hash) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo];
}

/**
 * Sorted-array vocabulary with binary-search membership/prefix queries,
 * length-bucket word lists, and a lazily built segment index for
 * bounded-edit candidate generation. Words are deduplicated strings in
 * code-unit order (the same order as the legacy `Array.sort()`), which is
 * what keeps every tie-break identical to the Set-based implementation.
 */
export class VocabLookup {
  /**
   * Vocabularies larger than this skip segment indexes (which retain
   * ~300 bytes/word) and use exact length-band scans instead, bounding
   * retained segment memory for gigantic vocabularies. Results are
   * identical; only generation strategy changes. Tests may lower it.
   */
  static segmentIndexWordCap = 1_000_000;

  readonly words: string[];
  private readonly byLengthWords = new Map<number, string[]>();
  private readonly byLengthIds = new Map<number, number[]>();
  private segmentBuckets: Map<string, SegmentBucket> | null = null;
  private nearSegmentBuckets: Map<string, SegmentBucket> | null = null;
  private segmentIndexDisabled = false;
  private nearSegmentIndexDisabled = false;
  private readonly seenStamp: Int32Array;
  private seenGeneration = 0;

  constructor(source: Iterable<unknown> | null | undefined) {
    const unique = new Set<string>();
    if (source) {
      for (const word of source) {
        if (typeof word === "string") unique.add(word);
      }
    }
    this.words = [...unique].sort();
    for (let id = 0; id < this.words.length; id++) {
      const word = this.words[id];
      const len = word.length;
      let list = this.byLengthWords.get(len);
      if (!list) {
        list = [];
        this.byLengthWords.set(len, list);
        this.byLengthIds.set(len, []);
      }
      list.push(word);
      this.byLengthIds.get(len)!.push(id);
    }
    this.seenStamp = new Int32Array(this.words.length);
  }

  get size(): number {
    return this.words.length;
  }

  private lowerBound(target: string): number {
    let lo = 0;
    let hi = this.words.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.words[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Exact membership. Non-strings are never members (legacy Set semantics). */
  has(word: unknown): boolean {
    if (typeof word !== "string") return false;
    const i = this.lowerBound(word);
    return i < this.words.length && this.words[i] === word;
  }

  /**
   * Legacy `isPrefixOfVocabulary`: token length >= 4 and some strictly
   * longer vocabulary word starts with it.
   */
  hasVocabularyPrefix(token: unknown): boolean {
    const t = typeof token === "string" ? token : String(token || "");
    if (t.length < 4) return false;
    let i = this.lowerBound(t);
    if (this.words[i] === t) i += 1;
    const next = this.words[i];
    return next !== undefined && next.length > t.length && next.startsWith(t);
  }

  /** Any vocabulary word (including an exact equal) starting with `prefix`. */
  hasWordWithPrefix(prefix: string): boolean {
    const i = this.lowerBound(prefix);
    const next = this.words[i];
    return next !== undefined && next.startsWith(prefix);
  }

  /** Half-open index range `[lo, hi)` of words starting with `prefix`. */
  private prefixRange(prefix: string): [number, number] {
    const lo = this.lowerBound(prefix);
    let left = lo;
    let right = this.words.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      const word = this.words[mid];
      if (word < prefix || word.startsWith(prefix)) left = mid + 1;
      else right = mid;
    }
    return [lo, left];
  }

  /**
   * Legacy `prefixCompletions` semantics, unchanged: length/digit/stopword
   * gates, plausible `[a-z]+` words strictly longer than the prefix passing
   * `allowPrefixMatch`, code-unit sorted, and `[]` once more than
   * MAX_PREFIX_COMPLETIONS candidates prove the prefix too ambiguous.
   * Only the contiguous sorted range can match, so this stops at overflow
   * instead of scanning the whole vocabulary.
   */
  prefixCompletions(prefix: string): string[] {
    const t = String(prefix || "");
    if (t.length < MIN_FINAL_PREFIX_LEN) return [];
    if (isAllDigitToken(t) || /\d/.test(t)) return [];
    if (DEFAULT_STOP.has(t)) return [];
    const [lo, hi] = this.prefixRange(t);
    const out: string[] = [];
    for (let i = lo; i < hi; i++) {
      const w = this.words[i];
      if (!isPlausibleCompletionToken(w)) continue;
      if (w.length <= t.length) continue;
      if (!allowPrefixMatch(t, w)) continue;
      out.push(w);
      if (out.length > MAX_PREFIX_COMPLETIONS) return [];
    }
    return out;
  }

  /** Vocabulary words of exactly `length`, in code-unit order. */
  wordsOfLength(length: number): string[] {
    return this.byLengthWords.get(length) ?? [];
  }

  /**
   * Legacy `lexiconWords` ordering over this scope: length in `[min, max]`,
   * non-digit-only, sorted by length descending then code-unit ascending,
   * capped at `cap` entries when `cap > 0`. Length buckets are already in
   * code-unit order, so emitting longest-first reproduces the legacy sort.
   */
  lexiconWords({ min = 5, max = 18, cap = 400 }: { min?: number; max?: number; cap?: number } = {}): string[] {
    const out: string[] = [];
    for (let len = max; len >= min; len--) {
      const list = this.byLengthWords.get(len);
      if (!list) continue;
      for (const w of list) {
        if (isDigitOnly(w)) continue;
        out.push(w);
        if (cap > 0 && out.length >= cap) return out;
      }
    }
    return out;
  }

  private buildSegmentBuckets(
    minWordLength: number,
    lengthsFor: (candidateLength: number) => number[],
    signal?: AbortSignal
  ): Map<string, SegmentBucket> {
    const buckets = new Map<string, SegmentBucket>();
    for (const [len, ids] of this.byLengthIds) {
      if (len < minWordLength) continue;
      throwIfAborted(signal);
      const wordsOfLen = this.byLengthWords.get(len)!;
      for (const segLen of lengthsFor(len)) {
        if (segLen > len) continue;
        const positions = len - segLen + 1;
        const total = ids.length * positions;
        const hashes = new Uint32Array(total);
        const entryIds = new Uint32Array(total);
        const poss = new Uint32Array(total);
        let cursor = 0;
        for (let k = 0; k < ids.length; k++) {
          const word = wordsOfLen[k];
          const id = ids[k];
          for (let pos = 0; pos < positions; pos++) {
            hashes[cursor] = hashSubstring(word, pos, segLen);
            entryIds[cursor] = id;
            poss[cursor] = pos;
            cursor++;
          }
        }
        const bucket: SegmentBucket = { hashes, ids: entryIds, poss };
        sortBucketByHash(bucket);
        buckets.set(`${len}:${segLen}`, bucket);
      }
    }
    return buckets;
  }

  /** Null when the vocabulary exceeds the segment-index cap (exact-scan fallback). */
  private ensureSegmentIndex(signal?: AbortSignal): Map<string, SegmentBucket> | null {
    if (this.segmentBuckets) return this.segmentBuckets;
    if (this.segmentIndexDisabled) return null;
    if (this.words.length > VocabLookup.segmentIndexWordCap) {
      this.segmentIndexDisabled = true;
      return null;
    }
    this.segmentBuckets = this.buildSegmentBuckets(4, segmentLengthsForCandidateLength, signal);
    return this.segmentBuckets;
  }

  /** Null when capped; built lazily only when repair actually probes it. */
  private ensureNearSegmentIndex(signal?: AbortSignal): Map<string, SegmentBucket> | null {
    if (this.nearSegmentBuckets) return this.nearSegmentBuckets;
    if (this.nearSegmentIndexDisabled) return null;
    if (this.words.length > VocabLookup.segmentIndexWordCap) {
      this.nearSegmentIndexDisabled = true;
      return null;
    }
    this.nearSegmentBuckets = this.buildSegmentBuckets(6, nearSegmentLengthsForCandidateLength, signal);
    return this.nearSegmentBuckets;
  }

  private nextGeneration(): number {
    this.seenGeneration++;
    if (this.seenGeneration >= 0x7fffffff) {
      this.seenStamp.fill(0);
      this.seenGeneration = 1;
    }
    return this.seenGeneration;
  }

  /**
   * Exact indexed equivalent of the legacy `isNearSingleLexiconWord` scan in
   * `analyzeRepair.ts` (<= 3 edits, independent of the <= 2 spelling path):
   * some word of length >= 6 starts with the token, the token starts with
   * the word (length diff <= 3), or a word within length +-3 and
   * shorter/longer >= 0.7 is within edit distance 3. The last condition is
   * generated by a 4-disjoint-segment index (with <= 3 edits assigned to
   * segments, one segment is always clean; probe positions tolerate the
   * <= 3 net shift) and verified with bounded exact Levenshtein 3, so the
   * boolean result is identical. Tokens shorter than 8 use an exact
   * length-band scan for that condition.
   */
  hasNearSingleWord(token: unknown, signal?: AbortSignal): boolean {
    const t = String(token || "");
    if (t.length < 6) return false;
    if (this.hasWordWithPrefix(t)) return true;
    for (let len = Math.max(6, t.length - 3); len <= t.length; len++) {
      if (this.has(t.slice(0, len))) return true;
    }
    const ratioOk = (len: number) => {
      const longer = Math.max(len, t.length);
      const shorter = Math.min(len, t.length);
      return shorter / longer >= 0.7;
    };
    const buckets = t.length >= 8 ? this.ensureNearSegmentIndex(signal) : null;
    if (!buckets) {
      // Short tokens and capped gigantic vocabularies: exact band scan.
      let checked = 0;
      for (let len = Math.max(6, t.length - 3); len <= t.length + 3; len++) {
        if (!ratioOk(len)) continue;
        for (const w of this.wordsOfLength(len)) {
          if ((checked++ & 4095) === 0) throwIfAborted(signal);
          if (levenshteinAtMost(t, w, 3) <= 3) return true;
        }
      }
      return false;
    }
    const generation = this.nextGeneration();
    let checked = 0;
    for (const segment of partition4Token(t)) {
      throwIfAborted(signal);
      const hash = hashSubstring(segment.text, 0, segment.text.length);
      for (let len = Math.max(6, t.length - 3); len <= t.length + 3; len++) {
        if (!ratioOk(len)) continue;
        const bucket = buckets.get(`${len}:${segment.text.length}`);
        if (!bucket) continue;
        const [rangeLo, rangeHi] = equalRange(bucket.hashes, hash);
        for (let i = rangeLo; i < rangeHi; i++) {
          const pos = bucket.poss[i];
          if (pos < segment.start - 3 || pos > segment.start + 3) continue;
          const id = bucket.ids[i];
          if (this.seenStamp[id] === generation) continue;
          this.seenStamp[id] = generation;
          if ((checked++ & 4095) === 0) throwIfAborted(signal);
          if (levenshteinAtMost(t, this.words[id], 3) <= 3) return true;
        }
      }
    }
    return false;
  }

  /**
   * Best vocabulary form at edit distance 1..2 from `collapsed` (already
   * trailing-repeat-collapsed by the caller), or null. Selection is the
   * legacy total order — distance ascending, then code-unit ascending — so
   * the result is independent of generation order.
   *
   * For `collapsed.length >= 6` candidates come from the 3-disjoint-segment
   * index (see `bestViaSegments`); shorter shapes use an exact scan of the
   * compatible length band only. Every generated candidate is verified with
   * bounded exact Levenshtein, so generation only needs to be a superset.
   */
  bestEditWithin2(collapsed: string, { signal }: { signal?: AbortSignal } = {}): { form: string; distance: number } | null {
    throwIfAborted(signal);
    if (collapsed.length >= SEGMENT_MIN_QUERY_LENGTH) {
      return this.bestViaSegments(collapsed, signal);
    }
    return this.bestViaLengthBand(collapsed, signal);
  }

  private bestViaLengthBand(collapsed: string, signal?: AbortSignal): { form: string; distance: number } | null {
    let best: { form: string; distance: number } | null = null;
    let checked = 0;
    for (let len = Math.max(0, collapsed.length - 2); len <= collapsed.length + 2; len++) {
      for (const cand of this.wordsOfLength(len)) {
        if ((checked++ & 1023) === 0) throwIfAborted(signal);
        const d = levenshteinAtMost(collapsed, cand, 2);
        if (d === 0 || d > 2) continue;
        if (!best || d < best.distance || (d === best.distance && cand < best.form)) {
          best = { form: cand, distance: d };
        }
      }
    }
    return best;
  }

  private bestViaSegments(collapsed: string, signal?: AbortSignal): { form: string; distance: number } | null {
    const buckets = this.ensureSegmentIndex(signal);
    if (!buckets) return this.bestViaLengthBand(collapsed, signal);
    const m = collapsed.length;
    this.seenGeneration++;
    if (this.seenGeneration >= 0x7fffffff) {
      this.seenStamp.fill(0);
      this.seenGeneration = 1;
    }
    const generation = this.seenGeneration;
    let best: { form: string; distance: number } | null = null;
    let verified = 0;
    const verify = (id: number) => {
      if (this.seenStamp[id] === generation) return;
      this.seenStamp[id] = generation;
      if ((verified++ & 1023) === 0) throwIfAborted(signal);
      const cand = this.words[id];
      const d = levenshteinAtMost(collapsed, cand, 2);
      if (d === 0 || d > 2) return;
      if (!best || d < best.distance || (d === best.distance && cand < best.form)) {
        best = { form: cand, distance: d };
      }
    };
    for (const segment of partitionToken(collapsed)) {
      throwIfAborted(signal);
      const hash = hashSubstring(segment.text, 0, segment.text.length);
      for (let len = m - 2; len <= m + 2; len++) {
        const bucket = buckets.get(`${len}:${segment.text.length}`);
        if (!bucket) continue;
        const [rangeLo, rangeHi] = equalRange(bucket.hashes, hash);
        for (let i = rangeLo; i < rangeHi; i++) {
          const pos = bucket.poss[i];
          if (pos < segment.start - 2 || pos > segment.start + 2) continue;
          verify(bucket.ids[i]);
        }
      }
    }
    return best;
  }
}

/** The five distinct vocabulary scopes query preparation consults. */
export interface QueryVocabScopes {
  /** Title (or caller `lexicon`) words union plugin `lexicon()`, all lengths. */
  lex: VocabLookup;
  /** Surface/prefix words union plugin `lexicon()`; identical to `lex` when no separate prefix source exists. */
  prefix: VocabLookup;
  /** `lex` union plugin `lemmaTableKeys()` of length >= MIN_SPELLING_KEY_LENGTH. */
  spelling: VocabLookup;
  /** Title words union plugin `lexicon()`/`lemmaTableKeys()` of length >= MIN_SPELLING_KEY_LENGTH. */
  typo: VocabLookup;
  /** Raw surface vocabulary with no plugin union (engine prefix check). */
  surface: VocabLookup;
}

interface CollectedPluginVocab {
  key: string;
  lexiconWords: unknown[];
  lemmaKeysGe5: string[];
}

const pluginObjectIds = new WeakMap<object, number>();
let nextPluginObjectId = 1;

function objectId(obj: object): number {
  let id = pluginObjectIds.get(obj);
  if (id === undefined) {
    id = nextPluginObjectId++;
    pluginObjectIds.set(obj, id);
  }
  return id;
}

function generationTag(owner: object): string {
  const bag = owner as unknown as Record<string, unknown>;
  const parts: string[] = [];
  for (const field of ["vocabGeneration", "generation", "indexIdentity", "version"]) {
    const value = bag[field];
    if (typeof value === "string" || typeof value === "number") parts.push(`${field}=${value}`);
  }
  return parts.join(",");
}

interface HookFingerprint {
  count: number;
  lenSum: number;
  sum0: number;
  sum1: number;
  xor0: number;
  xor1: number;
}

function newHookFingerprint(): HookFingerprint {
  return { count: 0, lenSum: 0, sum0: 0, sum1: 0, xor0: 0, xor1: 0 };
}

/**
 * Fold one word into a commutative 128-bit fingerprint (sum + xor over
 * independent strong-hash lanes, plus count and total length). Order does
 * not matter; any added, removed, or swapped word changes the result
 * with overwhelming probability.
 */
function visitHookWord(acc: HookFingerprint, what: unknown): void {
  const [h1, h2, h3, h4] = strongWordHash(what);
  acc.sum0 = (acc.sum0 + h1) >>> 0;
  acc.sum1 = (acc.sum1 + h2) >>> 0;
  acc.xor0 = (acc.xor0 ^ h3) >>> 0;
  acc.xor1 = (acc.xor1 ^ h4) >>> 0;
  acc.count++;
  acc.lenSum += typeof what === "string" ? what.length : String(what).length;
}

function hookFingerprintPart(acc: HookFingerprint): string {
  return [
    acc.count,
    acc.lenSum,
    acc.sum0.toString(16),
    acc.sum1.toString(16),
    acc.xor0.toString(16),
    acc.xor1.toString(16),
  ].join(":");
}

/**
 * Iterate plugin `lexicon()` / `lemmaTableKeys()` contributions once,
 * collecting the words and a content fingerprint (commutative 128-bit
 * strong hash plus counts; ~29 ms per 500k words — plugin-size
 * proportional, and still well under the legacy per-query plugin scans).
 * Calling the hooks per query matches the legacy cost model for
 * plugin-sized data while making invalidation content-addressed: any
 * added, removed, or swapped word changes the fingerprint. Plugins may
 * additionally expose a `vocabGeneration`/`generation` field, which is
 * folded into the key.
 */
function collectPluginVocab(plugins: SearchPlugin[]): CollectedPluginVocab {
  const lexiconWords: unknown[] = [];
  const lemmaKeysGe5: string[] = [];
  const keyParts: string[] = [];
  for (const plugin of plugins) {
    if (!plugin || typeof plugin !== "object") continue;
    // Hooks are fingerprinted separately: moving a word between lexicon()
    // and lemmaTableKeys() changes scope membership (lexicon words join
    // lex/prefix; lemma keys join spelling only) and must invalidate.
    const lexiconAcc = newHookFingerprint();
    const lemmaAcc = newHookFingerprint();
    if (typeof plugin.lexicon === "function") {
      for (const w of plugin.lexicon()) {
        lexiconWords.push(w);
        visitHookWord(lexiconAcc, w);
      }
    }
    if (typeof plugin.lemmaTableKeys === "function") {
      for (const k of plugin.lemmaTableKeys()) {
        if (typeof k === "string" && k.length >= MIN_SPELLING_KEY_LENGTH) {
          lemmaKeysGe5.push(k);
          visitHookWord(lemmaAcc, k);
        }
      }
    }
    keyParts.push(
      `${objectId(plugin)}:${generationTag(plugin)}:L${hookFingerprintPart(lexiconAcc)}:K${hookFingerprintPart(lemmaAcc)}`
    );
  }
  return { key: keyParts.join("|"), lexiconWords, lemmaKeysGe5 };
}

/** Exact sorted-contents equality (both arrays are code-unit sorted). */
function sameWords(a: VocabLookup, b: VocabLookup): boolean {
  const aw = a.words;
  const bw = b.words;
  if (aw.length !== bw.length) return false;
  for (let i = 0; i < aw.length; i++) {
    if (aw[i] !== bw[i]) return false;
  }
  return true;
}

function buildScopes(args: {
  lexBase: Iterable<unknown> | null | undefined;
  prefixBase: Iterable<unknown> | null | undefined;
  typoBase: Iterable<unknown> | null | undefined;
  surfaceBase: Iterable<unknown> | null | undefined;
  collected: CollectedPluginVocab;
}): QueryVocabScopes {
  const { collected } = args;
  const lexiconGe5 = collected.lexiconWords.filter(
    (w): w is string => typeof w === "string" && w.length >= MIN_SPELLING_KEY_LENGTH
  );
  // Intern lookups by exact contents within this build: scopes whose
  // contents coincide (e.g. a tiny plugin whose words are already in the
  // title vocabulary) share one object — and therefore one pair of
  // lazily built segment indexes — instead of duplicating ~300
  // bytes/word of segment tables per distinct scope object. Comparison
  // is build-time only (length pre-check, early exit); distinct-content
  // scopes are unaffected.
  const pool: VocabLookup[] = [];
  const intern = (candidate: VocabLookup): VocabLookup => {
    for (const existing of pool) {
      if (sameWords(existing, candidate)) return existing;
    }
    pool.push(candidate);
    return candidate;
  };
  const lex = intern(new VocabLookup(args.lexBase));
  // Plugin `lexicon()` words are few next to index vocabularies, but merging
  // them into the sorted array here keeps every scope a single binary search.
  const lexMerged = collected.lexiconWords.length
    ? intern(new VocabLookup([...lex.words, ...collected.lexiconWords]))
    : lex;
  const surface = intern(new VocabLookup(args.surfaceBase));
  const prefix = args.prefixBase == null
    ? lexMerged
    : collected.lexiconWords.length === 0 && args.prefixBase === args.surfaceBase
      ? surface
      : intern(new VocabLookup([...(args.prefixBase as Iterable<unknown>), ...collected.lexiconWords]));
  const spelling = collected.lemmaKeysGe5.length
    ? intern(new VocabLookup([...lexMerged.words, ...collected.lemmaKeysGe5]))
    : lexMerged;
  const typo = collected.lexiconWords.length === 0 &&
    collected.lemmaKeysGe5.length === 0 &&
    args.typoBase === args.lexBase
    ? lexMerged
    : intern(new VocabLookup([
        ...(args.typoBase ?? []),
        ...lexiconGe5,
        ...collected.lemmaKeysGe5,
      ]));
  return { lex: lexMerged, prefix, spelling, typo, surface };
}

/**
 * Engine (index-owned) collections at or below this size are
 * content-hashed per validation, so even same-size in-place swaps
 * invalidate. Above it, engine validation is identity + size +
 * generation tag: index vocabularies are build-time snapshots owned by
 * the index (replaced wholesale on re-index), so the contract is
 * replace-don't-mutate — owners that mutate a large index vocabulary in
 * place must replace the set or bump `vocabGeneration`/`generation`.
 * Fully hashing a 500k-term engine vocabulary per query (~29 ms strong
 * hash) would also re-impose a per-query cost this module exists to
 * eliminate from the hot engine path.
 *
 * Direct caller collections are always content-hashed regardless of
 * size (mode "direct"): they are caller-owned and may be mutated in
 * place between `analyzeQuery` calls; correctness first, cost (~29 ms
 * per 500k words) documented on the direct API.
 */
const SMALL_COLLECTION_HASH_LIMIT = 4096;

function collectionFingerprint(value: unknown, mode: "engine" | "direct"): string {
  if (value == null) return "none";
  if (typeof value === "string") {
    const [h1, h2, h3, h4] = strongWordHash(value);
    return `str:${value.length}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}:${h4.toString(16)}`;
  }
  if (typeof value !== "object") return `other:${++uncacheableCounter}`;
  const size = iterableSize(value);
  const isCollection = value instanceof Set || value instanceof Map || Array.isArray(value);
  const hashable =
    isCollection &&
    size >= 0 &&
    (mode === "direct" || size <= SMALL_COLLECTION_HASH_LIMIT);
  if (!hashable) return `obj:${objectId(value)}:${size}`;
  const acc = newHookFingerprint();
  for (const entry of value as Iterable<unknown>) visitHookWord(acc, entry);
  return `obj:${objectId(value)}:${size}:${hookFingerprintPart(acc)}`;
}

interface IndexScopeEntry {
  titleSet: SearchIndex["titleTokenSet"] | undefined;
  surfaceSet: SearchIndex["surfaceVocabulary"] | undefined;
  titleFingerprint: string;
  surfaceFingerprint: string;
  generation: string;
  key: string;
  scopes: QueryVocabScopes;
}

const indexScopeCache = new WeakMap<object, IndexScopeEntry>();

/**
 * Scopes for a built search index, cached on the index object itself and
 * validated per query by collection fingerprint (engine mode: content
 * hash for small collections, identity + size above
 * SMALL_COLLECTION_HASH_LIMIT — see the snapshot contract there), an
 * optional index generation tag, and the plugin content fingerprint.
 * Re-indexing replaces the index object (and its sets), which misses the
 * cache and rebuilds; plugin mutation rebuilds as well. The built
 * `VocabLookup`s copy the index strings at build time (snapshot), so
 * later in-place mutation of a large index set has no effect until the
 * set is replaced or the generation bumped.
 */
export function resolveIndexVocabScopes(index: SearchIndex, plugins: SearchPlugin[]): QueryVocabScopes {
  const titleSet = index.titleTokenSet;
  const surfaceSet = index.surfaceVocabulary || index.titleTokenSet;
  const collected = collectPluginVocab(plugins);
  const titleFingerprint = collectionFingerprint(titleSet, "engine");
  const surfaceFingerprint = collectionFingerprint(surfaceSet, "engine");
  const generation = generationTag(index);
  const cached = indexScopeCache.get(index);
  if (
    cached &&
    cached.titleSet === titleSet &&
    cached.surfaceSet === surfaceSet &&
    cached.titleFingerprint === titleFingerprint &&
    cached.surfaceFingerprint === surfaceFingerprint &&
    cached.generation === generation &&
    cached.key === collected.key
  ) {
    return cached.scopes;
  }
  const scopes = buildScopes({
    lexBase: titleSet,
    prefixBase: surfaceSet,
    typoBase: titleSet,
    surfaceBase: surfaceSet,
    collected,
  });
  indexScopeCache.set(index, {
    titleSet,
    surfaceSet,
    titleFingerprint,
    surfaceFingerprint,
    generation,
    key: collected.key,
    scopes,
  });
  return scopes;
}

function iterableSize(value: unknown): number {
  if (value instanceof Set || value instanceof Map) return value.size;
  if (Array.isArray(value)) return value.length;
  if (typeof value === "string") return value.length;
  return -1;
}

let uncacheableCounter = 0;

const analyzeScopeCache = new Map<string, QueryVocabScopes>();

/**
 * Scopes for a direct `analyzeQuery` call that did not supply prebuilt
 * scopes. Cached by base-collection fingerprint (direct mode: strong
 * content hash at any size, so same-size in-place swaps of caller-owned
 * Sets/Arrays invalidate at 500k words exactly as at 3) and the plugin
 * content fingerprint (bounded cache; fresh array literals with equal
 * contents hit the cache). Cost is one strong-hash pass over the caller
 * collections per call (~29 ms per 500k words, measured) — the direct
 * API is not the hot engine path (which passes prebuilt scopes).
 * Non-Set/Map/Array iterables (e.g. one-shot generators) are keyed by
 * identity: the first build drains them into the lookup snapshot, which
 * diverges from the legacy re-iteration semantics for one-shot inputs.
 * `prefixLexicon == null` keeps the legacy identity `prefix === lex`.
 */
export function resolveAnalyzeVocabScopes(args: {
  lexicon?: Iterable<string> | Set<string> | null;
  prefixLexicon?: Iterable<string> | Set<string> | null;
  plugins: SearchPlugin[];
}): QueryVocabScopes {
  const lexicon = args.lexicon ?? [];
  const hasPrefix = args.prefixLexicon != null;
  const collected = collectPluginVocab(args.plugins);
  const key = [
    collectionFingerprint(lexicon, "direct"),
    hasPrefix ? collectionFingerprint(args.prefixLexicon, "direct") : "self",
    collected.key,
  ].join("|");
  const cached = analyzeScopeCache.get(key);
  if (cached) return cached;
  const scopes = buildScopes({
    lexBase: lexicon,
    prefixBase: hasPrefix ? args.prefixLexicon : null,
    typoBase: lexicon,
    surfaceBase: hasPrefix ? args.prefixLexicon : lexicon,
    collected,
  });
  if (analyzeScopeCache.size >= MAX_UNSORTED_CACHE_ENTRIES) analyzeScopeCache.clear();
  analyzeScopeCache.set(key, scopes);
  return scopes;
}
