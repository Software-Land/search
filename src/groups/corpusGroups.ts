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
  lexicalFrequency?: unknown;
};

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

function canonicalFreq(v: unknown): string {
  if (v == null) return "";
  if (Array.isArray(v)) return `[${v.map((x) => canonicalFreq(x)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalFreq(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

function mixString(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i) + 1; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

/** FNV hash over title ids, separator, body ids, and lexical-frequency facts. Verified by equality. */
export function hashSequence(titleIds: readonly number[], bodyIds: readonly number[], lexicalFrequency?: unknown): number {
  let h = 0x811c9dc5;
  for (const id of titleIds) { h ^= id + 1; h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= 0x27d4eb2f; h = Math.imul(h, 0x01000193) >>> 0;
  for (const id of bodyIds) { h ^= id + 1; h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= 0x85ebca6b; h = Math.imul(h, 0x01000193) >>> 0;
  h = mixString(h, canonicalFreq(lexicalFrequency));
  return h >>> 0;
}

function seqEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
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
      if (seqEqual(d.titleIds, rep.titleIds) && seqEqual(d.bodyIds, rep.bodyIds) && canonicalFreq(d.lexicalFrequency) === canonicalFreq(rep.lexicalFrequency)) { found = gid; break; }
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
