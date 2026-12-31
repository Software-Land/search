/**
 * Static corpus groups (prototype): documents whose *entire relevant token
 * sequences* are identical. For any query, identical title+body token
 * sequences (and identical lexical-frequency facts) yield identical
 * evidence facts except relationship-dependent facts — so corpus groups are
 * a safe precomputation that makes per-query feature-set grouping collapse
 * whole corpus groups at once.
 *
 * This is intentionally strict (exact sequence equality). Near-duplicates
 * (templated docs differing in one token) do NOT merge here; they only
 * merge per-query when the differing token is not query-relevant. The
 * profiler measures both: corpus-group cardinality (static) and per-query
 * feature-set cardinality (dynamic, queryGroups.ts).
 */
export type CorpusGroupDoc = {
  ordinal: number;
  titleIds: readonly number[];
  bodyIds: readonly number[];
  /** Optional authored lexical-frequency entries (concept -> count). When
   * present on either side of a comparison it is part of equality: sorted
   * [concept, count] pairs are hashed and compared. `undefined` only equals
   * `undefined` (absence is itself evidence — authored frequency affects
   * occupancy facts, so unknown must never merge with known-absent docs
   * unless both are unknown). */
  lexicalFrequency?: Readonly<Record<string, number>>;
};

function freqEntries(d: CorpusGroupDoc): Array<[string, number]> | null {
  if (!d.lexicalFrequency) return null;
  return Object.entries(d.lexicalFrequency).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
}

export type CorpusGroupStats = {
  docCount: number;
  groups: number;
  docsInSharedGroups: number;
  largestGroup: number;
  meanSharedGroupSize: number;
  ranges: number;
  slices: number;
  membershipBytesSlice: number;
  membershipBytesChosen: number;
};

/** FNV hash over title ids, separator, body ids, then lexical-frequency
 * entries (sorted) when supplied. Verified by equality. */
export function hashSequence(titleIds: readonly number[], bodyIds: readonly number[], lexicalFrequency?: Readonly<Record<string, number>>): number {
  let h = 0x811c9dc5;
  for (const id of titleIds) { h ^= id + 1; h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= 0x27d4eb2f; h = Math.imul(h, 0x01000193) >>> 0;
  for (const id of bodyIds) { h ^= id + 1; h = Math.imul(h, 0x01000193) >>> 0; }
  if (lexicalFrequency) {
    h ^= 0x51ab3d19; h = Math.imul(h, 0x01000193) >>> 0;
    for (const [k, v] of Object.entries(lexicalFrequency).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i) + 1; h = Math.imul(h, 0x01000193) >>> 0; }
      h ^= (v | 0) + 0x9e37; h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}

function seqEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function freqEqual(a: Array<[string, number]> | null, b: Array<[string, number]> | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as [string, number]; const y = b[i] as [string, number];
    if (x[0] !== y[0] || x[1] !== y[1]) return false;
  }
  return true;
}

export function buildCorpusGroups(docs: CorpusGroupDoc[]): { groups: number[][]; stats: CorpusGroupStats } {
  const byHash = new Map<number, number[]>();
  const reps: CorpusGroupDoc[] = [];
  const docGroup = new Int32Array(docs.length);
  docs.forEach((d, i) => {
    const h = hashSequence(d.titleIds, d.bodyIds, d.lexicalFrequency);
    let bucket = byHash.get(h);
    if (!bucket) { bucket = []; byHash.set(h, bucket); }
    let found = -1;
    for (const gid of bucket) {
      const rep = reps[gid] as CorpusGroupDoc;
      if (seqEqual(d.titleIds, rep.titleIds) && seqEqual(d.bodyIds, rep.bodyIds) &&
          freqEqual(freqEntries(d), freqEntries(rep))) { found = gid; break; }
    }
    if (found < 0) { found = reps.length; reps.push(d); bucket.push(found); }
    docGroup[i] = found;
  });
  const groups: number[][] = Array.from({ length: reps.length }, () => []);
  docs.forEach((d, i) => (groups[docGroup[i] as number] as number[]).push(d.ordinal));
  let shared = 0, largest = 0, ranges = 0, slices = 0, chosenBytes = 0;
  for (const g of groups) {
    g.sort((a, b) => a - b);
    if (g.length > 1) shared += g.length;
    largest = Math.max(largest, g.length);
    const contiguous = g.length > 1 && g.every((v, i) => v === (g[0] as number) + i);
    if (contiguous) ranges++; else if (g.length > 1) { slices++; chosenBytes += g.length * 4; }
  }
  const sharedGroups = groups.filter((g) => g.length > 1).length;
  return {
    groups,
    stats: {
      docCount: docs.length,
      groups: groups.length,
      docsInSharedGroups: shared,
      largestGroup: largest,
      meanSharedGroupSize: sharedGroups ? shared / sharedGroups : 0,
      ranges, slices,
      membershipBytesSlice: docs.length * 4,
      membershipBytesChosen: chosenBytes,
    },
  };
}
