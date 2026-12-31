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
 * iff BOTH are equivalent-body-only (facts 26/24), then ordinal asc
 * (production document-id order proxy).
 *
 * N2 (re-review @d3e0ba8): the pairwise comparator is NON-TRANSITIVE on
 * mixed-eligibility cycles, so stable-sort results depend on input
 * (ENCOUNTER) order. Encounter order is taken explicitly: member lists
 * are encounter-ordered (builder slot order = production candidate-array
 * order) before every pairwise sort, and supernode member lists are
 * concatenations of RAW encounter bucket lists in SCC-group order,
 * exactly as production rankSparse builds them. The final comparator
 * tie-break stays ordinal asc (production idCmp).
 *
 * N3 (re-review @d3e0ba8): facade/certified frontiers mirror production
 * selection exactly — Kosaraju SCC (same iterative DFS/CSR order as
 * constraints.ts), BinaryMaxHeap with the same better() key, ascending
 * initial offers, production drain protocol (non-block supernodes
 * re-offer after each emission; blocks stay active contiguously;
 * unlock iterates outgoing component edges in CSR order with stamp
 * dedup). A scan tournament diverges from heap pop order under cyclic
 * comparisons (7-8/1200 mode-A set diffs).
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
  membersEncounter: number[]; // ordinals in encounter (builder slot) order — RAW production bucket order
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
  /** ordinal -> encounter position (builder slot index that carried it). */
  encounter: Int32Array;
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
    const sc = table.featureScoreQ6[fid] as number; // indexed by feature set (N3-adjacent fix)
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
  const encounter = new Int32Array(maxOrd).fill(-1);
  for (let slot = 0; slot < table.docOrdinals.length; slot++) {
    const ord = table.docOrdinals[slot] as number;
    if (ord >= 0 && ord < maxOrd) encounter[ord] = slot;
  }
  return { score, phrase, equivOcc, weak, equivOnly, encounter };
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
    // N2: stable base = ENCOUNTER order (slot order), mirroring production
    // candidate-array order fed to group.sort / the supernode concat sort.
    members.sort((a, b) => (ot.encounter[a] as number) - (ot.encounter[b] as number));
    const membersEncounter = members.slice();
    members.sort((a, b) => pairwiseOrdinalCmp(ot, a, b));
    buckets.push({ sigId, membersEncounter, membersSorted: members, cursor: 0 });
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

/** Binary max-heap mirroring src/ranking/rankHeap.ts BinaryMaxHeap exactly
 *  (up/down sift order matters under cyclic better() keys — N3). */
export class BinaryMaxHeap<T> {
  private readonly data: T[] = [];
  constructor(private readonly better: (a: T, b: T) => boolean) {}
  get size() { return this.data.length; }
  push(item: T) { this.data.push(item); this.up(this.data.length - 1); }
  pop(): T {
    const data = this.data;
    const top = data[0] as T;
    const last = data.pop();
    if (data.length && last !== undefined) { data[0] = last; this.down(0); }
    return top;
  }
  private up(i: number) {
    const data = this.data; const { better } = this;
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (!better(data[i] as T, data[par] as T)) break;
      const tmp = data[i] as T; data[i] = data[par] as T; data[par] = tmp; i = par;
    }
  }
  private down(i: number) {
    const data = this.data; const { better } = this;
    const n = data.length;
    while (true) {
      let best = i;
      const l = i * 2 + 1; const r = l + 1;
      if (l < n && better(data[l] as T, data[best] as T)) best = l;
      if (r < n && better(data[r] as T, data[best] as T)) best = r;
      if (best === i) break;
      const tmp = data[i] as T; data[i] = data[best] as T; data[best] = tmp; i = best;
    }
  }
}

/** Bucket adjacency in production edge-append order (lexicographic pair
 *  scan), as adjacency + reverse-adjacency lists. */
export function bucketAdjacency(edges: readonly number[], n: number): { adj: number[][]; radj: number[][] } {
  const adj: number[][] = Array.from({ length: n }, () => []);
  const radj: number[][] = Array.from({ length: n }, () => []);
  for (let e = 0; e + 1 < edges.length; e += 2) {
    const u = edges[e] as number; const v = edges[e + 1] as number;
    (adj[u] as number[]).push(v);
    (radj[v] as number[]).push(u);
  }
  return { adj, radj };
}

/** Kosaraju mirror of production constraints.ts kosaraju(): iterative DFS
 *  pass 1 (finish order) then pass 2 on reverse graph assigning component
 *  ids in discovery order; groups built with members ascending. */
export function kosarajuScc(n: number, adj: number[][], radj: number[][]): { comp: Int32Array; groups: number[][] } {
  const seen = new Array<boolean>(n).fill(false);
  const order: number[] = [];
  const stackU: number[] = [];
  const stackK: number[] = [];
  for (let i = 0; i < n; i++) {
    if (seen[i]) continue;
    seen[i] = true;
    stackU.push(i); stackK.push(0);
    while (stackU.length) {
      const u = stackU[stackU.length - 1] as number;
      const k = stackK[stackK.length - 1] as number;
      const nbrs = adj[u] as number[];
      if (k < nbrs.length) {
        const v = nbrs[k] as number;
        stackK[stackK.length - 1] = k + 1;
        if (!seen[v]) { seen[v] = true; stackU.push(v); stackK.push(0); }
      } else { stackU.pop(); stackK.pop(); order.push(u); }
    }
  }
  const comp = new Int32Array(n).fill(-1);
  let cid = 0;
  for (let i = order.length - 1; i >= 0; i--) {
    const root = order[i] as number;
    if (comp[root] !== -1) continue;
    const id = cid++;
    comp[root] = id;
    stackU.push(root); stackK.push(0);
    while (stackU.length) {
      const u = stackU[stackU.length - 1] as number;
      const k = stackK[stackK.length - 1] as number;
      const nbrs = radj[u] as number[];
      if (k < nbrs.length) {
        const v = nbrs[k] as number;
        stackK[stackK.length - 1] = k + 1;
        if (comp[v] === -1) { comp[v] = id; stackU.push(v); stackK.push(0); }
      } else { stackU.pop(); stackK.pop(); }
    }
  }
  const groups: number[][] = Array.from({ length: cid }, () => []);
  for (let i = 0; i < n; i++) (groups[comp[i] as number] as number[]).push(i);
  return { comp, groups };
}

/**
 * Component indegrees + unlock iteration mirroring production:
 * forEachOutgoingComponent visits successors by iterating group members
 * ascending, then each member's outgoing edges in CSR (append) order,
 * deduped per unlock via a stamp.
 */
export function componentIndegrees(
  comp: Int32Array, groups: number[][], adj: number[][], nSuper: number,
): Int32Array {
  const indeg = new Int32Array(nSuper);
  const marks = new Int32Array(nSuper);
  let generation = 0;
  const visit = (g: number) => {
    generation += 1;
    for (const u of groups[g] as number[]) {
      for (const v of adj[u] as number[]) {
        const b = comp[v] as number;
        if (b === g || marks[b] === generation) continue;
        marks[b] = generation;
        indeg[b] = (indeg[b] as number) + 1;
      }
    }
  };
  for (let g = 0; g < nSuper; g++) visit(g);
  return indeg;
}

export function rankGroups(
  table: GroupTable,
  compareSignatures: SignatureComparator,
  scoreOfOrdinalHint: (sigId: number) => { scoreQ6: number; bodyPhraseCount: number },
  limit: number,
): RankedGroupOrder {
  void scoreOfOrdinalHint;
  const buckets = buildSignatureBuckets(table);
  if (!(limit > 0)) {
    return { ordinals: [], cycles: [], signatureCount: buckets.length, bucketCompares: 0, materialized: 0 };
  }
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
  const { adj, radj } = bucketAdjacency(edges, B);
  const { comp: compOf, groups: comps } = kosarajuScc(B, adj, radj);
  const nSuper = comps.length;
  const indeg = componentIndegrees(compOf, comps, adj, nSuper);
  type Super = { isBlock: boolean; members: number[]; cursor: number; sigIds: number[] };
  const supers: Super[] = comps.map((comp) => {
    if (comp.length === 1) {
      const bk = buckets[comp[0] as number] as SigBucket;
      return { isBlock: false, members: bk.membersSorted, cursor: 0, sigIds: [bk.sigId] };
    }
    // Production: concat RAW bucket member lists in group order, one sort.
    const all: number[] = [];
    for (const b of comp) for (const ord of (buckets[b] as SigBucket).membersEncounter) all.push(ord);
    all.sort((a, b) => pairwiseOrdinalCmp(ot, a, b));
    return { isBlock: true, members: all, cursor: 0, sigIds: comp.map((b) => (buckets[b] as SigBucket).sigId) };
  });

  // Production drain protocol (rankSparse): heap keyed by supernode head
  // under the pairwise comparator; non-block supernodes re-offer after
  // every emission; blocks stay active until exhausted; unlock offers
  // newly-ready successors in outgoing-component iteration order.
  const keyOrd = (g: number): number => {
    const sup = supers[g] as Super;
    return sup.members[sup.isBlock ? 0 : sup.cursor] as number;
  };
  const heap = new BinaryMaxHeap<number>((ga, gb) => pairwiseOrdinalCmp(ot, keyOrd(ga), keyOrd(gb)) < 0);
  const inHeap = new Uint8Array(nSuper);
  const offer = (g: number) => { if (!inHeap[g]) { inHeap[g] = 1; heap.push(g); } };
  const marks = new Int32Array(nSuper);
  let generation = 0;
  const unlock = (g: number) => {
    generation += 1;
    for (const u of comps[g] as number[]) {
      for (const v of adj[u] as number[]) {
        const h = compOf[v] as number;
        if (h === g || marks[h] === generation) continue;
        marks[h] = generation;
        indeg[h] = (indeg[h] as number) - 1;
        if (indeg[h] === 0) offer(h);
      }
    }
  };
  for (let g = 0; g < nSuper; g++) if (indeg[g] === 0) offer(g);
  const ordinals: number[] = [];
  const cycles: number[][] = [];
  let active: number | null = null;
  let done = false;
  while (!done && (active !== null || heap.size)) {
    if (active === null) {
      active = heap.pop();
      inHeap[active] = 0;
    }
    const sup = supers[active] as Super;
    if (sup.isBlock && sup.cursor === 0 && sup.members.length > 1) cycles.push(sup.sigIds.slice());
    ordinals.push(sup.members[sup.cursor] as number);
    sup.cursor += 1;
    if (sup.cursor < sup.members.length) {
      if (!sup.isBlock) { offer(active); active = null; }
      if (ordinals.length >= limit && !sup.isBlock) done = true;
      continue;
    }
    unlock(active);
    active = null;
    if (ordinals.length >= limit) done = true;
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
  const { adj, radj } = bucketAdjacency(edges, B);
  const { comp: compOf, groups: comps } = kosarajuScc(B, adj, radj);
  const nSuper = comps.length;
  const indeg = componentIndegrees(compOf, comps, adj, nSuper);
  const encounter = ordinalOrderTables(table).encounter;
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
  type Member = { seg: SegState; idx: number; ord: number; bo: number };
  type SupFull = { isBlock: boolean; sigIds: number[]; members: Member[]; total: number; cursor: number };
  const supers: SupFull[] = comps.map((comp) => {
    const members: Member[] = [];
    const memberSigs: number[] = [];
    let total = 0;
    let bo = 0;
    for (const b of comp) {
      const sid = sigIds[b] as number;
      memberSigs.push(sid);
      for (const seg of segsBySig.get(sid) as SegState[]) {
        total += seg.size;
        for (let idx = 0; idx < seg.size; idx++) {
          members.push({ seg, idx, ord: memberAt(table, seg.gid, idx), bo });
        }
      }
      bo += 1;
    }
    // N2/N3: stable base mirrors production block sort exactly: RAW bucket
    // lists concatenated in SCC-group order (bucket-major), encounter order
    // within each bucket. NOT global encounter (differs under cycles).
    members.sort((x, y) => x.bo - y.bo || (encounter[x.ord] as number) - (encounter[y.ord] as number));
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

  // N3: production heap drain (see rankGroups). Prefix stopping only
  // truncates emission; the drain sequence up to the stop is production's.
  const keyMember = (g: number): Member => {
    const sup = supers[g] as SupFull;
    return sup.members[sup.isBlock ? 0 : sup.cursor] as Member;
  };
  const heap = new BinaryMaxHeap<number>((ga, gb) => {
    const a = keyMember(ga); const b = keyMember(gb);
    return segKeyCmp(a.seg, a.ord, b.seg, b.ord) < 0;
  });
  const inHeap = new Uint8Array(nSuper);
  const offer = (g: number) => { if (!inHeap[g]) { inHeap[g] = 1; heap.push(g); } };
  for (let g = 0; g < nSuper; g++) if (indeg[g] === 0) offer(g);
  const marks = new Int32Array(nSuper);
  let generation = 0;
  const unlock = (g: number) => {
    generation += 1;
    for (const u of comps[g] as number[]) {
      for (const v of adj[u] as number[]) {
        const h = compOf[v] as number;
        if (h === g || marks[h] === generation) continue;
        marks[h] = generation;
        indeg[h] = (indeg[h] as number) - 1;
        if (indeg[h] === 0) offer(h);
      }
    }
  };

  let exhausted = false;
  let guard = 0;
  let active: number | null = null;
  while (!targetsMet()) {
    if (active === null && !heap.size) { exhausted = true; break; }
    if (++guard > 50_000_000) throw new Error("certified ranking did not terminate");
    if (active === null) {
      active = heap.pop();
      inHeap[active] = 0;
    }
    const sup = supers[active] as SupFull;
    emitMember(sup.members[sup.cursor] as Member);
    sup.cursor += 1;
    if (sup.cursor < sup.members.length) {
      if (!sup.isBlock) { offer(active); active = null; }
      continue;
    }
    unlock(active);
    active = null;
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
