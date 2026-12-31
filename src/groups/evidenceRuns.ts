/**
 * Build-time evidence runs (Phase 2 critical-path experiment).
 *
 * A posting list for one (field, term) is a sequence of entries
 * (ordinal asc, tf). Two run compressions are measured:
 *
 * - Ordinal runs: maximal sequences of CONSECUTIVE ordinals (o, o+1, …)
 *   with identical tf. Packed as (startOrdinal, length, tf) — the ordinal
 *   stream can be REPLACED by headers (positions stream unchanged).
 *   Enables range membership and partial expansion without per-doc decode.
 *
 * - Sequence runs: maximal sequences of consecutive POSTING ENTRIES with
 *   identical tf (ordinal gaps allowed). Headers are an ADDITIVE index
 *   over the unchanged ordinal/tf stream (12 B/run): skipping a run saves
 *   decode work but not bytes. Expansion of a partial run still decodes
 *   its first k ordinals.
 *
 * Representative-proof skipping (weak single-token body pack): for a
 * one-token ordinary query, every body-only candidate has the same score
 * (bodyLexical 0.25 class) and signatures distinguished only by
 * (bodyPhraseCount band, directBodyOccurrence band). Under the prototype
 * assumption directBodyOccurrenceCount == tf for a single ordinary term
 * (documented simplification; production must use the real count), both
 * bands are functions of tf: tf=1 → (1,1), tf≥2 → (2,2). Within-order is
 * tf desc, ordinal asc. Keeping the first R members per signature (the
 * existing selectTopPerBuiltinSignature theorem) is exact; all later
 * members of a signature can be skipped unread. This is the same proof
 * shape as feature block pruning, applied at run granularity.
 */

export type PostingList = {
  term: string;
  field: "title" | "body";
  /** Document ordinals, strictly ascending, unique. */
  ordinals: Int32Array;
  /** Exact term frequency per entry (parallel to ordinals). */
  tfs: Uint32Array;
};

export type EvidenceRun = {
  /** Index of first entry in the posting list. */
  startIdx: number;
  /** Ordinal of first entry. */
  startOrdinal: number;
  length: number;
  tf: number;
};

export type RunStats = {
  entries: number;
  runs: number;
  meanRunLength: number;
  largestRun: number;
  /** Baseline doc+tf stream bytes: 8 B/entry (positions excluded everywhere). */
  baselineDocTfBytes: number;
  /** Ordinal-run packed header bytes: 12 B/run, REPLACES doc+tf stream. */
  ordinalRunHeaderBytes: number;
  /** Sequence-run header bytes: 12 B/run, ADDED to doc+tf stream. */
  sequenceRunHeaderBytes: number;
  compressionVsBaselineOrdinalRuns: number; // baseline / ordinalRunHeaderBytes
};

export function buildOrdinalRuns(p: PostingList): EvidenceRun[] {
  const runs: EvidenceRun[] = [];
  for (let i = 0; i < p.ordinals.length; i++) {
    const ord = p.ordinals[i] as number;
    const tf = p.tfs[i] as number;
    const last = runs[runs.length - 1];
    if (last && last.tf === tf && ord === last.startOrdinal + last.length) {
      last.length++;
    } else {
      runs.push({ startIdx: i, startOrdinal: ord, length: 1, tf });
    }
  }
  return runs;
}

export function buildSequenceRuns(p: PostingList): EvidenceRun[] {
  const runs: EvidenceRun[] = [];
  for (let i = 0; i < p.ordinals.length; i++) {
    const tf = p.tfs[i] as number;
    const last = runs[runs.length - 1];
    if (last && last.tf === tf) {
      last.length++;
    } else {
      runs.push({ startIdx: i, startOrdinal: p.ordinals[i] as number, length: 1, tf });
    }
  }
  return runs;
}

export function runStats(p: PostingList, ordinalRuns: EvidenceRun[], sequenceRuns: EvidenceRun[]): RunStats {
  const largest = (rs: EvidenceRun[]) => rs.reduce((m, r) => Math.max(m, r.length), 0);
  const baseline = p.ordinals.length * 8;
  const ordBytes = ordinalRuns.length * 12;
  return {
    entries: p.ordinals.length,
    runs: ordinalRuns.length,
    meanRunLength: ordinalRuns.length ? p.ordinals.length / ordinalRuns.length : 0,
    largestRun: largest(ordinalRuns),
    baselineDocTfBytes: baseline,
    ordinalRunHeaderBytes: ordBytes,
    sequenceRunHeaderBytes: sequenceRuns.length * 12,
    compressionVsBaselineOrdinalRuns: ordBytes ? baseline / ordBytes : 0,
  };
}

export type RepresentativeSkipResult = {
  depth: number;
  signatures: number;
  /** Entries whose ordinals were decoded/materialized. */
  touchedEntries: number;
  /** Entries skipped unread by the representative proof. */
  skippedEntries: number;
  runsTouched: number;
  runsSkippedWhole: number;
  /** Per-signature retained counts (tf=1 class, tf>=2 class). */
  retainedByBand: Record<string, number>;
  touchedFraction: number;
  /** Run headers examined until both bands reached depth, assuming a
   * per-band run index (runs bucketed by band at build time, each bucket
   * tf-desc): sum over bands of runs walked until R members reached.
   * Equals total runs when a band never fills. */
  headersExaminedUntilDone: number;
  /** Headers examined with a SINGLE tf-desc sorted run list (no per-band
   * index): position where the last band fills — includes phases where a
   * full band's runs are scanned and skipped. Shows why per-band indexes
   * are required. */
  headersExaminedSingleList: number;
};

/** Signature band key for the weak single-token body pack (see header). */
export function weakPackBand(tf: number): string {
  return tf >= 2 ? "tf>=2" : "tf=1";
}

/**
 * Simulate representative-proof skipping over runs sorted by within-order
 * (tf desc, first ordinal asc). `runs` may be ordinal or sequence runs;
 * touched/skipped entry counts are identical, only the byte model differs.
 */
export function representativeSkipOverRuns(runs: EvidenceRun[], depth: number): RepresentativeSkipResult {
  const sorted = runs.slice().sort((a, b) => (b.tf - a.tf) || (a.startOrdinal - b.startOrdinal));
  const retained: Record<string, number> = {};
  let touched = 0, skipped = 0, runsTouched = 0, runsSkippedWhole = 0;
  let totalEntries = 0;
  let headersExaminedUntilDone = sorted.length;
  let doneAt = -1;
  for (let hi = 0; hi < sorted.length; hi++) {
    const run = sorted[hi] as EvidenceRun;
    totalEntries += run.length;
    const band = weakPackBand(run.tf);
    const have = retained[band] ?? 0;
    if (have >= depth) {
      skipped += run.length;
      runsSkippedWhole++;
      continue;
    }
    const take = Math.min(run.length, depth - have);
    touched += take;
    skipped += run.length - take;
    runsTouched++;
    retained[band] = have + take;
    if (doneAt < 0 && Object.values(retained).every((v) => v >= depth) && Object.keys(retained).length >= 2) {
      doneAt = hi + 1;
    }
  }
  if (doneAt >= 0) headersExaminedUntilDone = doneAt;
  // Per-band index model: walk each band's runs tf-desc until depth met.
  let perBandHeaders = 0;
  const bands = new Map<string, EvidenceRun[]>();
  for (const run of sorted) {
    const b = weakPackBand(run.tf);
    let arr = bands.get(b);
    if (!arr) { arr = []; bands.set(b, arr); }
    arr.push(run);
  }
  for (const arr of bands.values()) {
    let cum = 0;
    for (const run of arr) {
      perBandHeaders++;
      cum += run.length;
      if (cum >= depth) break;
    }
  }
  return {
    depth,
    signatures: Object.keys(retained).length,
    touchedEntries: touched,
    skippedEntries: skipped,
    runsTouched,
    runsSkippedWhole,
    retainedByBand: retained,
    touchedFraction: totalEntries ? touched / totalEntries : 0,
    headersExaminedUntilDone: perBandHeaders,
    headersExaminedSingleList: headersExaminedUntilDone,
  };
}
