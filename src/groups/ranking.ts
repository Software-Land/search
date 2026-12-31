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
import { collectMembers, forEachMember, memberAt, type GroupTable } from "./queryGroups.js";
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
  memberScore: number[]; // aligned with membersSorted (per-member feature-set score)
  memberBp: number[]; // aligned bodyPhraseCount per member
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
    // Member-wise merge across feature sets: production orders DOCUMENTS by
    // (score desc, bodyPhrase desc, ordinal asc). Concatenating whole
    // feature-set groups mis-orders tied sets whose members interleave by
    // ordinal, so sort the merged member list with per-member keys.
    const entries: Array<{ ord: number; score: number; bp: number }> = [];
    for (const g of groups) {
      const fid = table.groupFeatureSet[g] as number;
      const score = table.featureScoreQ6[fid] as number;
      const bp = bodyPhraseOf(table, fid);
      forEachMember(table, g, (ord) => entries.push({ ord, score, bp }));
    }
    entries.sort((x, y) => (y.score - x.score) || (y.bp - x.bp) || (x.ord - y.ord));
    buckets.push({
      sigId,
      membersSorted: entries.map((e) => e.ord),
      memberScore: entries.map((e) => e.score),
      memberBp: entries.map((e) => e.bp),
      cursor: 0,
    });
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
  /**
   * @deprecated Retained for API compatibility. Ordering keys are now derived
   * per-member from the group table itself; a per-signature hint cannot
   * represent tied feature sets with different scores/bp inside one bucket,
   * and using it mis-ordered frontier/block heads (Bugbot). Ignored.
   */
  scoreOfOrdinalHint: ((sigId: number) => { scoreQ6: number; bodyPhraseCount: number }) | undefined,
  limit: number,
): RankedGroupOrder {
  void scoreOfOrdinalHint;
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
  type Super = {
    isBlock: boolean; members: number[]; memberScore: number[]; memberBp: number[];
    cursor: number; sigIds: number[];
  };
  const supers: Super[] = comps.map((comp) => {
    if (comp.length === 1) {
      const bk = buckets[comp[0] as number] as SigBucket;
      return { isBlock: false, members: bk.membersSorted, memberScore: bk.memberScore, memberBp: bk.memberBp, cursor: 0, sigIds: [bk.sigId] };
    }
    const all: Array<{ ord: number; score: number; bp: number }> = [];
    for (const b of comp) {
      const bk = buckets[b] as SigBucket;
      for (let i = 0; i < bk.membersSorted.length; i++) {
        all.push({ ord: bk.membersSorted[i] as number, score: bk.memberScore[i] as number, bp: bk.memberBp[i] as number });
      }
    }
    all.sort((x, y) => (y.score - x.score) || (y.bp - x.bp) || (x.ord - y.ord));
    return {
      isBlock: true,
      members: all.map((m) => m.ord), memberScore: all.map((m) => m.score), memberBp: all.map((m) => m.bp),
      cursor: 0, sigIds: comp.map((b) => (buckets[b] as SigBucket).sigId),
    };
  });

  const better = (ga: number, gb: number): boolean => {
    const a = supers[ga] as Super; const b = supers[gb] as Super;
    // Within-order at frontier from the CURRENT head member's own keys
    // (score desc, bodyPhrase desc, ordinal asc) — derived from the table.
    const sa = a.memberScore[a.cursor] as number; const sb = b.memberScore[b.cursor] as number;
    if (sb !== sa) return sb < sa;
    const pa = a.memberBp[a.cursor] as number; const pb = b.memberBp[b.cursor] as number;
    if (pb !== pa) return pb < pa;
    return (a.members[a.cursor] as number) < (b.members[b.cursor] as number);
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

/**
 * Per-signature depth certificates (EXPERIMENTAL, Phase 2 — ratified pending
 * proof; does NOT replace representativeDepthForOutput in SearchEngine).
 *
 * Idea: run the same signature-DAG Kahn frontier as rankGroups, but emit
 * *counts* in bulk over whole feature-group segments whenever a segment's
 * worst member key is strictly better than every competing head key.
 * Members are materialized (ordinal read + row recorded) only when they
 * fall inside the required prefix (first `limit` primary-eligible and
 * first `relatedLimit` related). Absolute ranks still come from the
 * counting: a materialized member's rank = counted-before + offset.
 *
 * Certificate returned per signature:
 * - materializedDepth[sig]: members of sig actually expanded to ordinals.
 * - countedDepth[sig]: members counted through before stopping (≥ materialized).
 * The uniform-depth scheme retains depth D = deepestRequired+1 for EVERY
 * signature (materializing up to D per signature); certificates typically
 * materialize O(required rows + segment overshoot) — see the
 * related-at-position-100001 test (materialized ≈ 11, counted = 100,001).
 *
 * Correctness sketch: bulk emission is sound when the segment's worst key
 * is strictly better than the best competing head (other ready supernode
 * and other segments of the same supernode): every member of the segment
 * then precedes every competing member in the exact member-wise order, so
 * counting the whole segment contiguously preserves global positions.
 * Otherwise emission falls back to member-by-member head selection, which
 * is exactly the rankSparse frontier. Cycle blocks are emitted whole
 * (sorted member-wise) mirroring rankSparse; if a block intersects the
 * required prefix its members are materialized to assign ranks, otherwise
 * only counted. Targets/exhaustion are decided from precomputed per-class
 * totals, so stopping never depends on undiscovered members.
 */

export type CertifiedRow = { ordinal: number; rank: number; related: boolean };

export type CertifiedDepthResult = {
  rows: CertifiedRow[];
  materializedPerSignature: Map<number, number>;
  countedPerSignature: Map<number, number>;
  materializedTotal: number;
  countedTotal: number;
  /** Sum over signatures of the uniform depth capped by signature size (the old scheme's retention). */
  uniformRetained: number;
  uniformDepth: number;
  exhausted: boolean;
  signatureCount: number;
  primaryEmitted: number;
  relatedEmitted: number;
};

type SegState = {
  gid: number;
  sigId: number;
  score: number;
  bp: number;
  size: number;
  off: number; // members counted so far in this segment
  related: boolean;
};

type SupState = {
  isBlock: boolean;
  sigIds: number[];
  segs: SegState[];
  total: number;
  counted: number;
};

function keyCmp(
  aScore: number, aBp: number, aOrd: number,
  bScore: number, bBp: number, bOrd: number,
): number {
  // <0 iff a ranks strictly above b (score desc, bodyPhrase desc, ordinal asc)
  if (aScore !== bScore) return bScore - aScore;
  if (aBp !== bBp) return bBp - aBp;
  return aOrd - bOrd;
}

export function rankGroupsCertified(
  table: GroupTable,
  compareSignatures: SignatureComparator,
  opts: { limit: number; relatedLimit: number; strategy?: "hybrid" | "separate" | "none" },
): CertifiedDepthResult {
  const limit = Math.max(0, opts.limit | 0);
  const relatedLimit = Math.max(0, opts.relatedLimit | 0);
  const strategy = opts.strategy ?? "hybrid";

  // Segments per signature + per-class totals.
  const segsBySig = new Map<number, SegState[]>();
  const sigRelated = new Map<number, boolean>();
  let totalPrimary = 0;
  let totalRelated = 0;
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    const sigId = table.groupSignature[g] as number;
    const related = (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
    sigRelated.set(sigId, related);
    const size = table.groupLength[g] as number;
    const seg: SegState = {
      gid: g, sigId, score: table.featureScoreQ6[fid] as number,
      bp: table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.BODY_PHRASE_COUNT] as number,
      size, off: 0, related,
    };
    let arr = segsBySig.get(sigId);
    if (!arr) { arr = []; segsBySig.set(sigId, arr); }
    arr.push(seg);
    if (related) totalRelated += size;
    if (strategy === "hybrid" || !related) totalPrimary += size;
  }
  const sigIds = [...segsBySig.keys()];
  const B = sigIds.length;
  const sigIndex = new Map(sigIds.map((s, i) => [s, i] as const));

  // Bucket graph over signatures -> SCC supernodes (same as rankGroups).
  const edges: number[] = [];
  for (let p = 0; p < B; p++) {
    for (let q = p + 1; q < B; q++) {
      const cmp = compareSignatures(sigIds[p] as number, sigIds[q] as number);
      if (cmp < 0) edges.push(p, q);
      else if (cmp > 0) edges.push(q, p);
    }
  }
  const comps = tarjanScc(B, new Uint32Array(edges), edges.length / 2);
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
    const key = a * 1000003 + b;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    (adjSuper[a] as number[]).push(b);
    indeg[b] = (indeg[b] as number) + 1;
  }
  const supers: SupState[] = comps.map((comp) => {
    const segs: SegState[] = [];
    const memberSigs: number[] = [];
    let total = 0;
    for (const b of comp) {
      const sid = sigIds[b] as number;
      memberSigs.push(sid);
      for (const s of segsBySig.get(sid) as SegState[]) { segs.push(s); total += s.size; }
    }
    return { isBlock: comp.length > 1, sigIds: memberSigs, segs, total, counted: 0 };
  });

  const rows: CertifiedRow[] = [];
  const materializedPerSignature = new Map<number, number>();
  const countedPerSignature = new Map<number, number>();
  let emitted = 0;
  let primaryEmitted = 0;
  let relatedEmitted = 0;
  let materializedTotal = 0;

  const primaryEligible = (related: boolean) => strategy === "hybrid" || !related;
  const targetsMet = () =>
    (limit === 0 || primaryEmitted >= limit || primaryEmitted >= totalPrimary) &&
    (relatedLimit === 0 || relatedEmitted >= relatedLimit || relatedEmitted >= totalRelated);

  // Emit `n` members of one segment starting at its current offset.
  // Materializes only the overlap with the required prefix.
  const emitFromSegment = (seg: SegState, n: number): void => {
    if (n <= 0) return;
    const startPos = emitted;
    const eligP = primaryEligible(seg.related);
    const needP = eligP ? Math.max(0, limit - primaryEmitted) : 0;
    const needR = seg.related ? Math.max(0, relatedLimit - relatedEmitted) : 0;
    const mat = Math.min(n, Math.max(needP, needR));
    for (let i = 0; i < mat; i++) {
      rows.push({ ordinal: memberAt(table, seg.gid, seg.off + i), rank: startPos + i + 1, related: seg.related });
    }
    if (mat > 0) {
      materializedPerSignature.set(seg.sigId, (materializedPerSignature.get(seg.sigId) ?? 0) + mat);
      materializedTotal += mat;
    }
    countedPerSignature.set(seg.sigId, (countedPerSignature.get(seg.sigId) ?? 0) + n);
    emitted += n;
    if (eligP) primaryEmitted += n;
    if (seg.related) relatedEmitted += n;
    seg.off += n;
  };

  const segHeadOrd = (seg: SegState) => memberAt(table, seg.gid, seg.off);
  const segWorstOrd = (seg: SegState) => memberAt(table, seg.gid, seg.size - 1);

  // Best head segment inside a supernode (member-wise merge head).
  const headSegOf = (sup: SupState): SegState | null => {
    let best: SegState | null = null;
    for (const seg of sup.segs) {
      if (seg.off >= seg.size) continue;
      if (!best || keyCmp(seg.score, seg.bp, segHeadOrd(seg), best.score, best.bp, segHeadOrd(best)) < 0) best = seg;
    }
    return best;
  };

  const ready = new Set<number>();
  for (let i = 0; i < nSuper; i++) if (indeg[i] === 0) ready.add(i);
  const unlock = (g: number) => {
    for (const h of adjSuper[g] as number[]) {
      indeg[h] = (indeg[h] as number) - 1;
      if (indeg[h] === 0) ready.add(h);
    }
  };

  let exhausted = false;
  let guard = 0;
  while (!targetsMet()) {
    if (!ready.size) { exhausted = true; break; }
    if (++guard > 50_000_000) throw new Error("certified ranking did not terminate");
    // Best ready supernode by head key; track best competing head key too.
    // Head key of a supernode = key of its best remaining segment head
    // (member-wise), for blocks and singletons alike (mirrors rankSparse).
    const headKeyOf = (s: SupState): [number, number, number] => {
      const seg = headSegOf(s) as SegState;
      return [seg.score, seg.bp, segHeadOrd(seg)];
    };
    let bestG = -1;
    let bestKey: [number, number, number] | null = null;
    let secondKey: [number, number, number] | null = null;
    for (const g of ready) {
      const k = headKeyOf(supers[g] as SupState);
      if (!bestKey || keyCmp(k[0], k[1], k[2], bestKey[0], bestKey[1], bestKey[2]) < 0) {
        secondKey = bestKey;
        bestKey = k; bestG = g;
      } else if (!secondKey || keyCmp(k[0], k[1], k[2], secondKey[0], secondKey[1], secondKey[2]) < 0) {
        secondKey = k;
      }
    }
    const hasSecond = secondKey !== null;
    const secondScore = secondKey ? secondKey[0] : 0;
    const secondBp = secondKey ? secondKey[1] : 0;
    const secondOrd = secondKey ? secondKey[2] : 0;
    const sup = supers[bestG] as SupState;
    if (sup.isBlock) {
      // Emit whole block member-wise (mirrors rankSparse block semantics).
      type M = { seg: SegState; idx: number; ord: number };
      const members: M[] = [];
      for (const seg of sup.segs) for (let i = seg.off; i < seg.size; i++) members.push({ seg, idx: i, ord: memberAt(table, seg.gid, i) });
      members.sort((x, y) => keyCmp(x.seg.score, x.seg.bp, x.ord, y.seg.score, y.seg.bp, y.ord));
      // Group consecutive members of the same segment for emitFromSegment counting,
      // but ranks must follow member-wise order: emit in sorted order one by one
      // is too slow for big blocks, so emit segment runs in sorted sequence by
      // walking sorted members and calling emitFromSegment per maximal run.
      let i = 0;
      while (i < members.length) {
        const m = members[i] as M;
        let j = i + 1;
        // Only contiguous idx runs of the same segment can bulk-emit.
        while (j < members.length && (members[j] as M).seg === m.seg && (members[j] as M).idx === m.idx + (j - i)) j++;
        emitFromSegment(m.seg, j - i);
        i = j;
        if (targetsMet() && (members[i] as M | undefined)) {
          // Block semantics: once started, the block is emitted whole for
          // counting purposes; continue counting without materializing.
          // (emitFromSegment already materializes only prefix overlap.)
        }
      }
      sup.counted = sup.total;
      ready.delete(bestG);
      unlock(bestG);
      continue;
    }
    // Singleton supernode: bulk-emit head segment if its worst member beats
    // both the competing head and (trivially, single-bucket) other segments.
    const seg = headSegOf(sup) as SegState;
    const remaining = seg.size - seg.off;
    // Bulk whole-segment emission is sound only if the segment's worst
    // member beats every competing head: other ready supernodes AND other
    // segments of this supernode (member-wise order inside the bucket).
    let otherKey: [number, number, number] | null = null;
    for (const s2 of sup.segs) {
      if (s2 === seg || s2.off >= s2.size) continue;
      const k: [number, number, number] = [s2.score, s2.bp, segHeadOrd(s2)];
      if (!otherKey || keyCmp(k[0], k[1], k[2], otherKey[0], otherKey[1], otherKey[2]) < 0) otherKey = k;
    }
    const worst = (sc: number, bp: number, ord: number) => ({ sc, bp, ord });
    const w = worst(seg.score, seg.bp, segWorstOrd(seg));
    let emitN: number;
    if ((!hasSecond || keyCmp(w.sc, w.bp, w.ord, secondScore, secondBp, secondOrd) < 0) &&
        (!otherKey || keyCmp(w.sc, w.bp, w.ord, otherKey[0], otherKey[1], otherKey[2]) < 0)) {
      emitN = remaining;
    } else {
      emitN = 1; // tie/interleave zone: member-by-member frontier
    }
    emitFromSegment(seg, emitN);
    sup.counted += emitN;
    if (sup.counted >= sup.total) {
      ready.delete(bestG);
      unlock(bestG);
    }
  }
  const totalAll = sigIds.reduce((s, id) => s + ((segsBySig.get(id) as SegState[]).reduce((a, x) => a + x.size, 0)), 0);
  if (emitted >= totalAll) exhausted = true;
  const uniformDepth = rows.length ? Math.max(...rows.map((r) => r.rank - 1)) + 1 : 0;
  let uniformRetained = 0;
  for (const id of sigIds) {
    const size = (segsBySig.get(id) as SegState[]).reduce((a, x) => a + x.size, 0);
    uniformRetained += Math.min(uniformDepth, size);
  }
  return {
    rows,
    materializedPerSignature,
    countedPerSignature,
    materializedTotal,
    countedTotal: emitted,
    uniformRetained,
    uniformDepth,
    exhausted: exhausted || targetsMet(),
    signatureCount: B,
    primaryEmitted,
    relatedEmitted,
  };
}

/**
 * Per-signature exact depth from a planned global order (relevance per position).
 * `strategy` mirrors production representative-depth accounting:
 * - "separate" (default): only non-related rows count toward the primary
 *   limit; related rows count only toward relatedLimit.
 * - "hybrid": related rows ALSO count toward the primary limit (they are
 *   primary-eligible when intermixed), so a related row at position i can
 *   satisfy primary depth. Counting related as primary-ineligible under
 *   hybrid under-retains (Bugbot) — pass the strategy the engine will use.
 * - "none": no primary/related split; every row counts toward `limit`.
 */
export function perSignatureDepths(
  orderSigIds: Int32Array, limit: number, relatedLimit: number, isRelated: Uint8Array,
  strategy: "hybrid" | "separate" | "none" = "separate",
): Map<number, number> {
  const required = new Set<number>();
  let prim = 0, rel = 0;
  for (let i = 0; i < orderSigIds.length; i++) {
    const related = isRelated[i] === 1;
    const primaryEligible = strategy === "none" || strategy === "hybrid" || !related;
    if (primaryEligible && prim < limit) { prim++; required.add(i); }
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
