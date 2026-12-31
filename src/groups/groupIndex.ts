/**
 * Group index (Phase 3): static corpus-group precomputation.
 *
 * Exact title+body token-sequence equality (plus authored lexical-frequency
 * equality when supplied — see corpusGroups) groups documents whose evidence
 * facts coincide for EVERY query; per-query feature-set grouping then
 * collapses whole corpus groups at once. This is the static half of the
 * sparse-path core; the dynamic half is groupSearch/groupSession.
 *
 * Near-dupes differing in one non-query token do not merge here (strict
 * equality by design); they merge per-query in the dynamic builder.
 */
import { buildCorpusGroups, type CorpusGroupDoc, type CorpusGroupStats } from "./corpusGroups.js";

export type { CorpusGroupDoc, CorpusGroupStats };

export type GroupIndex = {
  docCount: number;
  /** Corpus groups as ascending ordinal arrays. */
  groups: number[][];
  /** ordinal -> corpus group id */
  groupOfOrdinal: Int32Array;
  stats: CorpusGroupStats;
  /** Members whose corpus group is shared with ≥1 other doc. */
  docsInSharedGroups: number;
};

export function createGroupIndex(docs: readonly CorpusGroupDoc[]): GroupIndex {
  const { groups, stats } = buildCorpusGroups([...docs]);
  const width = docs.reduce((m, d) => Math.max(m, d.ordinal + 1), stats.docCount);
  const groupOfOrdinal = new Int32Array(width).fill(-1);
  let shared = 0;
  groups.forEach((members, gid) => {
    if (members.length > 1) shared += members.length;
    for (const ord of members) groupOfOrdinal[ord] = gid;
  });
  return { docCount: stats.docCount, groups, groupOfOrdinal, stats, docsInSharedGroups: shared };
}
