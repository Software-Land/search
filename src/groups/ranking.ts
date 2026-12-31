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
 * Member order inside a signature group: the PRODUCTION pairwise
 * comparator (Phase 4-A, review §1c/1d): rounded score desc, then
 * bodyPhraseCount desc iff BOTH candidates are weak-pack eligible
 * (per-candidate fact 25), then equivalentRecallBodyOccurrenceCount desc
 * iff BOTH are equivalent-body-only (facts 26/24), then ordinal asc.
 * Sorting starts from ordinal-asc member order (stable sort), mirroring
 * production's group.sort(compareScoreThenWeakBodyThenId) invocation.
 */
import { throwIfAborted } from "../cancel.js";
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
  cursor: number;
};

function bodyPhraseOf(table: GroupTable, fid: number): number {
  return table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.BODY_PHRASE_COUNT] as number;
}

export type OrdinalOrderTables = {
  score: Int32Array;
  phrase: Int32Array;
  equivOcc: Int32Array;
  weak: Uint8Array;
  equivOnly: Uint8Array;
};

/** Per-ordinal order facts (group feature-set values broadcast to members). */
export function ordinalOrderTables(table: GroupTable): OrdinalOrderTables {
  let maxOrd = table.docCount;
  for (let g = 0; g < table.groupCount; g++) {
    forEachMember(table, g, (ord) => { if (ord + 1 > maxOrd) maxOrd = ord + 1; });
  }
  const score = new Int32Array(maxOrd);
  const phrase = new Int32Array(maxOrd);
  const equivOcc = new Int32Array(maxOrd);
  const weak = new Uint8Array(maxOrd);
  const equivOnly = new Uint8Array(maxOrd);
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    const base = fid * EVIDENCE_FACT_COUNT;
    const sc = table.featureScoreQ6[g] as number;
    const bp = table.featureFacts[base + F.BODY_PHRASE_COUNT] as number;
    const eo = table.featureFacts[base + F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] as number;
    const wk = (table.featureFacts[base + F.WEAK_PACK_ELIGIBLE] as number) !== 0;
    const eoOnly = (table.featureFacts[base + F.EQUIVALENT_BODY_ONLY] as number) !== 0;
    forEachMember(table, g, (ord) => {
      if (ord >= 0 && ord < maxOrd) {
        score[ord] = sc; phrase[ord] = bp; equivOcc[ord] = eo;
        weak[ord] = wk ? 1 : 0; equivOnly[ord] = eoOnly ? 1 : 0;
      }
    });
  }
  return { score, phrase, equivOcc, weak, equivOnly };
}

/** Production pairwise comparator over ordinals (see kernel compareWithinScore). */
export function pairwiseOrdinalCmp(t: OrdinalOrderTables, a: number, b: number, signal?: AbortSignal): number {
  throwIfAborted(signal);
  const sa = t.score[a] as number;
  const sb = t.score[b] as number;
  if (sb !== sa) return sb - sa;
  if (t.weak[a] === 1 && t.weak[b] === 1) {
    const pa = t.phrase[a] as number;
    const pb = t.phrase[b] as number;
    if (pb !== pa) return pb - pa;
  }
  if (t.equivOnly[a] === 1 && t.equivOnly[b] === 1) {
    const ea = t.equivOcc[a] as number;
    const eb = t.equivOcc[b] as number;
    if (eb !== ea) return eb - ea;
  }
  return a - b;
}

export function buildSignatureBuckets(table: GroupTable): SigBucket[] {
  const bySig = new Map<number, number[]>();
  for (let g = 0; g < table.groupCount; g++) {
    const sid = table.groupSignature[g] as number;
    let arr = bySig.get(sid);
    if (!arr) { arr = []; bySig.set(sid, arr); }
    arr.push(g);
  }
  const ot = ordinalOrderTables(table);
  const buckets: SigBucket[] = [];
  for (const [sigId, groups] of bySig) {
    const members: number[] = [];
    for (const g of groups) members.push(...collectMembers(table, g));
    members.sort((a, b) => a - b); // stable base: ordinal asc (production invocation order mirror)
    members.sort((a, b) => pairwiseOrdinalCmp(ot, a, b));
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
  const ot = ordinalOrderTables(table);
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
    const all: number[] = [];
    for (const b of comp) {
      const bk = buckets[b] as SigBucket;
      for (const ord of bk.membersSorted) all.push(ord);
    }
    all.sort((a, b) => a - b);
    all.sort((a, b) => pairwiseOrdinalCmp(ot, a, b));
    return { isBlock: true, members: all, cursor: 0, sigIds: comp.map((b) => (buckets[b] as SigBucket).sigId) };
  });

  const keyOrd = (s: Super): number => s.members[s.cursor] as number;
  const better = (ga: number, gb: number): boolean => {
    const a = supers[ga] as Super; const b = supers[gb] as Super;
    return pairwiseOrdinalCmp(ot, keyOrd(a), keyOrd(b)) < 0;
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
  equivOcc: number;
  weak: boolean;
  equivOnly: boolean;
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

/** Production pairwise order key (facts version of pairwiseOrdinalCmp). */
function keyCmp(
  aScore: number, aBp: number, aEquivOcc: number, aWeak: boolean, aEquivOnly: boolean, aOrd: number,
  bScore: number, bBp: number, bEquivOcc: number, bWeak: boolean, bEquivOnly: boolean, bOrd: number,
): number {
  if (aScore !== bScore) return bScore - aScore;
  if (aWeak && bWeak && aBp !== bBp) return bBp - aBp;
  if (aEquivOnly && bEquivOnly && aEquivOcc !== bEquivOcc) return bEquivOcc - aEquivOcc;
  return aOrd - bOrd;
}

function segKeyCmp(a: SegState, aOrd: number, b: SegState, bOrd: number): number {
  return keyCmp(a.score, a.bp, a.equivOcc, a.weak, a.equivOnly, aOrd, b.score, b.bp, b.equivOcc, b.weak, b.equivOnly, bOrd);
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
      equivOcc: table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] as number,
      weak: (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.WEAK_PACK_ELIGIBLE] as number) !== 0,
      equivOnly: (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.EQUIVALENT_BODY_ONLY] as number) !== 0,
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
  // Phase 4-A emission model: under the production PAIRWISE comparator,
  // feature-set segments are NOT contiguous in sorted order (pairwise falls
  // through to ordinal for mixed-eligibility pairs, interleaving segments).
  // The Phase-2 segment-bulk machinery assumed a transitive (score,bp,ord)
  // key and diverged from sorted order (22/300 internal-oracle trials).
  // Certified therefore emits from an explicit per-supernode member list in
  // pairwise sorted order (ordinal-asc base, stable pairwise sort — the
  // production group.sort invocation), materializing only members inside
  // the required prefix and counting the rest. Materialization savings are
  // preserved; per-member counting replaces segment-bulk counting.
  type Member = { seg: SegState; idx: number; ord: number };
  type SupFull = { isBlock: boolean; sigIds: number[]; members: Member[]; total: number; cursor: number };
  const supers: SupFull[] = comps.map((comp) => {
    const members: Member[] = [];
    const memberSigs: number[] = [];
    let total = 0;
    for (const b of comp) {
      const sid = sigIds[b] as number;
      memberSigs.push(sid);
      for (const seg of segsBySig.get(sid) as SegState[]) {
        total += seg.size;
        for (let idx = 0; idx < seg.size; idx++) {
          members.push({ seg, idx, ord: memberAt(table, seg.gid, idx) });
        }
      }
    }
    members.sort((x, y) => x.ord - y.ord);
    members.sort((x, y) => segKeyCmp(x.seg, x.ord, y.seg, y.ord));
    return { isBlock: comp.length > 1, sigIds: memberSigs, members, total, cursor: 0 };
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

  // Emit one member (in sorted order). Materializes iff the member falls
  // inside the required prefix at emission time.
  const emitMember = (m: Member): void => {
    const seg = m.seg;
    const eligP = primaryEligible(seg.related);
    const required =
      (eligP && primaryEmitted < limit) || (seg.related && relatedEmitted < relatedLimit);
    if (required) {
      rows.push({ ordinal: m.ord, rank: emitted + 1, related: seg.related });
      materializedPerSignature.set(seg.sigId, (materializedPerSignature.get(seg.sigId) ?? 0) + 1);
      materializedTotal++;
    }
    countedPerSignature.set(seg.sigId, (countedPerSignature.get(seg.sigId) ?? 0) + 1);
    emitted++;
    if (eligP) primaryEmitted++;
    if (seg.related) relatedEmitted++;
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
    // Frontier: best head member by pairwise order (scan in ready-insertion
    // order, mirroring production's deterministic heap key comparisons).
    let bestG = -1;
    let bestM: Member | null = null;
    for (const g of ready) {
      const sup = supers[g] as SupFull;
      const m = sup.members[sup.cursor] as Member;
      if (!bestM || segKeyCmp(m.seg, m.ord, bestM.seg, bestM.ord) < 0) {
        bestM = m;
        bestG = g;
      }
    }
    const sup = supers[bestG] as SupFull;
    if (sup.isBlock) {
      // Cycle blocks emit whole (production rankSparse block semantics).
      while (sup.cursor < sup.members.length) {
        emitMember(sup.members[sup.cursor] as Member);
        sup.cursor++;
      }
    } else {
      emitMember(sup.members[sup.cursor] as Member);
      sup.cursor++;
    }
    if (sup.cursor >= sup.members.length) {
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

/** Per-signature exact depth from a planned global order (relevance per position). */
/**
 * `strategy` mirrors production representativeDepthForOutput accounting
 * (Phase 4-A unified, review §2c): primaryEligible = (separate || none)
 * ? !related : true. Production "none" is separate-like (its precondition
 * is that no related rows exist); callers must fail closed under "none"
 * when related rows are present rather than reinterpreting the strategy.
 */
export function perSignatureDepths(
  orderSigIds: Int32Array, limit: number, relatedLimit: number, isRelated: Uint8Array,
  strategy: "hybrid" | "separate" | "none" = "separate",
): Map<number, number> {
  const required = new Set<number>();
  let prim = 0, rel = 0;
  for (let i = 0; i < orderSigIds.length; i++) {
    const related = isRelated[i] === 1;
    const primaryEligible = strategy === "hybrid" || !related;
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
