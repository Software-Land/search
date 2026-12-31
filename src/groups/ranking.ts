/**
 * Group ranking (prototype): mirrors builtin sparse-ranker semantics at
 * signature granularity, materializing documents only on demand.
 *
 * Pipeline (cf. src/ranking/rankSparse.ts):
 *   signature buckets -> representative pairwise compare (B^2, B = #signatures)
 *   -> SCCs over signatures -> supernodes
 *   -> Kahn frontier, keyed by next candidate under within-order
 * Cycle blocks (multi-signature SCCs) are emitted whole, sorted by
 * within-order, exactly as rankSparse does. Singleton signature groups
 * interleave one candidate at a time.
 *
 * Member order inside a signature group: feature sets sorted by
 * (scoreQ6 desc, bodyPhraseCount desc, minOrdinal asc), members ascending
 * by ordinal inside a feature set (all members share score/bodyPhrase, so
 * ordinal asc == id asc). This matches compareScoreThenWeakBodyThenId for
 * the facts carried here, except the conditional weak-pack gate, which a
 * production kernel evaluates from flags (see report).
 */
import { collectMembers, type GroupTable } from "./queryGroups.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";

export type SignatureComparator = (sigA: number, sigB: number) => number; // <0 A above B

export type RankedGroupOrder = {
  /** Ordinals in global rank order, up to limit (+ whole cycle block tail). */
  ordinals: number[];
  cycles: number[][]; // signature ids per cycle block
  signatureCount: number;
  bucketCompares: number;
  materialized: number;
};

type SigBucket = {
  sigId: number;
  membersSorted: number[]; // ordinals in within-order
  cursor: number;
};

function bodyPhraseOf(table: GroupTable, fid: number): number {
  return table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.BODY_PHRASE_COUNT] as number;
}

export function buildSignatureBuckets(table: GroupTable): SigBucket[] {
  const bySig = new Map<number, number[]>();
  for (let g = 0; g < table.groupCount; g++) {
    const sid = table.groupSignature[g] as number;
    let arr = bySig.get(sid);
    if (!arr) { arr = []; bySig.set(sid, arr); }
    arr.push(g);
  }
  const buckets: SigBucket[] = [];
  for (const [sigId, groups] of bySig) {
    const featSorted = groups.slice().sort((a, b) => {
      const sa = table.featureScoreQ6[a] as number;
      const sb = table.featureScoreQ6[b] as number;
      if (sb !== sa) return sb - sa;
      const pa = bodyPhraseOf(table, a);
      const pb = bodyPhraseOf(table, b);
      if (pb !== pa) return pb - pa;
      return (table.groupStart[a] as number) - (table.groupStart[b] as number);
    });
    const members: number[] = [];
    for (const g of featSorted) members.push(...collectMembers(table, g));
    buckets.push({ sigId, membersSorted: members, cursor: 0 });
  }
  return buckets;
}

/** Iterative Tarjan SCC over bucket graph. Returns groups of bucket indexes. */
export function tarjanScc(n: number, edges: Uint32Array, edgeCount: number): number[][] {
  // edges: 2*edgeCount packed (from,to)
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let e = 0; e < edgeCount; e++) (adj[edges[2 * e] as number] as number[]).push(edges[2 * e + 1] as number);
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const result: number[][] = [];
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    const work: Array<[number, number]> = [[root, 0]];
    while (work.length) {
      const frame = work[work.length - 1] as [number, number];
      const [v, ci] = frame;
      if (ci === 0) {
        index[v] = counter; low[v] = counter; counter++;
        stack.push(v); onStack[v] = 1;
      }
      const neighbors = adj[v] as number[];
      if (frame[1] < neighbors.length) {
        const w = neighbors[frame[1] as number] as number;
        frame[1]++;
        if (index[w] === -1) work.push([w, 0]);
        else if (onStack[w]) low[v] = Math.min(low[v] as number, index[w] as number);
      } else {
        work.pop();
        if (work.length) {
          const parent = (work[work.length - 1] as [number, number])[0];
          low[parent] = Math.min(low[parent] as number, low[v] as number);
        }
        if (low[v] === index[v]) {
          const comp: number[] = [];
          for (;;) {
            const w = stack.pop() as number;
            onStack[w] = 0; comp.push(w);
            if (w === v) break;
          }
          result.push(comp);
        }
      }
    }
  }
  return result;
}

export function rankGroups(
  table: GroupTable,
  compareSignatures: SignatureComparator,
  scoreOfOrdinalHint: (sigId: number) => { scoreQ6: number; bodyPhraseCount: number },
  limit: number,
): RankedGroupOrder {
  const buckets = buildSignatureBuckets(table);
  const B = buckets.length;
  const edges: number[] = [];
  let bucketCompares = 0;
  for (let p = 0; p < B; p++) {
    for (let q = p + 1; q < B; q++) {
      bucketCompares++;
      const cmp = compareSignatures((buckets[p] as SigBucket).sigId, (buckets[q] as SigBucket).sigId);
      if (cmp < 0) edges.push(p, q);
      else if (cmp > 0) edges.push(q, p);
    }
  }
  const comps = tarjanScc(B, new Uint32Array(edges), edges.length / 2);
  // Supernodes: each SCC. Indegrees over condensation.
  const compOf = new Int32Array(B);
  comps.forEach((c, i) => c.forEach((b) => { compOf[b] = i; }));
  const nSuper = comps.length;
  const indeg = new Int32Array(nSuper);
  const adjSuper: number[][] = Array.from({ length: nSuper }, () => []);
  const seenEdge = new Set<number>();
  for (let e = 0; e < edges.length; e += 2) {
    const a = compOf[edges[e] as number] as number;
    const b = compOf[edges[e + 1] as number] as number;
    if (a === b) continue;
    const key = a * 1_000_003 + b;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    (adjSuper[a] as number[]).push(b);
    indeg[b] = (indeg[b] as number) + 1;
  }
  // Block member lists sorted by within-order across buckets in the SCC.
  type Super = { isBlock: boolean; members: number[]; cursor: number; sigIds: number[] };
  const supers: Super[] = comps.map((comp) => {
    if (comp.length === 1) {
      const bk = buckets[comp[0] as number] as SigBucket;
      return { isBlock: false, members: bk.membersSorted, cursor: 0, sigIds: [bk.sigId] };
    }
    const all: Array<{ ord: number; score: number; bp: number }> = [];
    for (const b of comp) {
      const bk = buckets[b] as SigBucket;
      const hint = scoreOfOrdinalHint(bk.sigId);
      for (const ord of bk.membersSorted) all.push({ ord, score: hint.scoreQ6, bp: hint.bodyPhraseCount });
    }
    all.sort((x, y) => (y.score - x.score) || (y.bp - x.bp) || (x.ord - y.ord));
    return { isBlock: true, members: all.map((m) => m.ord), cursor: 0, sigIds: comp.map((b) => (buckets[b] as SigBucket).sigId) };
  });

  const keyOrd = (s: Super): number => s.members[s.cursor] as number;
  const better = (ga: number, gb: number): boolean => {
    const a = supers[ga] as Super; const b = supers[gb] as Super;
    const oa = keyOrd(a); const ob = keyOrd(b);
    const ha = scoreOfOrdinalHint((a.sigIds[0] as number));
    const hb = scoreOfOrdinalHint((b.sigIds[0] as number));
    // Within-order at frontier: score desc, bodyPhrase desc, ordinal asc.
    // (Block heads use their own sorted first member score via bucket hint;
    // prototype approximation documented in report.)
    if (hb.scoreQ6 !== ha.scoreQ6) return hb.scoreQ6 < ha.scoreQ6;
    if (hb.bodyPhraseCount !== ha.bodyPhraseCount) return hb.bodyPhraseCount < ha.bodyPhraseCount;
    return oa < ob;
  };
  // Simple frontier selection (prototype): linear scan for best ready supernode.
  // Production uses a binary heap (cf. BinaryMaxHeap in rankHeap.ts).
  const ready = new Set<number>();
  for (let i = 0; i < nSuper; i++) if (indeg[i] === 0) ready.add(i);
  const ordinals: number[] = [];
  const cycles: number[][] = [];
  let guard = 0;
  while (ready.size && guard++ < 1_000_000) {
    let best = -1;
    for (const g of ready) if (best < 0 || better(g, best)) best = g;
    ready.delete(best);
    const sup = supers[best] as Super;
    if (sup.isBlock && sup.members.length > 1) {
      cycles.push(sup.sigIds.slice());
      for (const ord of sup.members) ordinals.push(ord);
      sup.cursor = sup.members.length;
    } else {
      ordinals.push(sup.members[sup.cursor] as number);
      sup.cursor++;
      if (sup.cursor < sup.members.length) ready.add(best);
    }
    if (sup.cursor >= sup.members.length) {
      for (const h of adjSuper[best] as number[]) {
        indeg[h] = (indeg[h] as number) - 1;
        if (indeg[h] === 0) ready.add(h);
      }
    }
    if (ordinals.length >= limit && !sup.isBlock) break;
    if (ordinals.length >= limit && sup.isBlock) {
      // Block already emitted whole; stop after it to mirror rankSparse.
      if (ordinals.length >= limit) break;
    }
  }
  return { ordinals, cycles, signatureCount: B, bucketCompares, materialized: ordinals.length };
}

/**
 * Uniform representative depth needed to preserve absolute ranks when the
 * deepest required output row sits at global position `deepestRequired`
 * (0-based). Mirrors representativeDepthForOutput: depth = deepest + 1.
 * The blow-up is the point: one related neighbour at rank 100001 forces
 * depth 100001 per signature in the uniform scheme (see report §6).
 */
export function uniformDepthForDeepest(deepestRequiredIndex: number): number {
  return Math.max(0, deepestRequiredIndex + 1);
}

/** Per-signature exact depth from a planned global order (relevance per position). */
export function perSignatureDepths(orderSigIds: Int32Array, limit: number, relatedLimit: number, isRelated: Uint8Array): Map<number, number> {
  const required = new Set<number>();
  let prim = 0, rel = 0;
  for (let i = 0; i < orderSigIds.length; i++) {
    const related = isRelated[i] === 1;
    if (!related && prim < limit) { prim++; required.add(i); }
    if (related && rel < relatedLimit) { rel++; required.add(i); }
    if (prim >= limit && rel >= relatedLimit) break;
  }
  const depths = new Map<number, number>();
  for (const i of required) {
    const sid = orderSigIds[i] as number;
    depths.set(sid, (depths.get(sid) ?? 0) + 1);
  }
  return depths;
}
