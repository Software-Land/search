/**
 * Per-query evidence grouping (prototype).
 *
 * Input: one evidence tuple per candidate slot (Int32Array, 18 facts) plus
 * the candidate's document ordinal per slot. Ordinals follow sorted ids in
 * this engine, so ordinal order == id order for tie-breaks.
 *
 * Output: feature-set groups with packed membership in ONE ArrayBuffer
 * (see layout.ts). Score is computed once per distinct feature set;
 * signature once per distinct signature key. Full fact equality is verified
 * on every hash hit, so grouping is exact — never approximate.
 *
 * Phase 2: the default builder hashes into an open-addressing typed-array
 * table (hashTable.ts) for both feature-set and signature grouping; the
 * Phase 1 JS Map builder is retained as `buildQueryGroupsMap` purely as the
 * benchmark baseline. Both produce identical group tables (feature ids by
 * first occurrence). The *retained* table is one packed ArrayBuffer either way.
 *
 * §5.2 ratified: DIRECT_BODY_OCCURRENCE_COUNT is ALWAYS-COMPUTED in eligible
 * classes. The uncomputed sentinel (-1) is rejected here rather than grouped.
 */
import { throwIfAborted } from "../cancel.js";
import { TypedHashTable } from "./hashTable.js";
import { carveLayout, i32View, u32View, u8View } from "./layout.js";
import { type GroupKernel, tsKernel } from "./kernel/kernel.js";
import { EVIDENCE_FACT_COUNT, F, OCCURRENCE_UNCOMPUTED, type GroupBuildStats, type PackedLayoutSection } from "./types.js";

export type GroupTable = {
  layoutBuffer: ArrayBuffer;
  totalBytes: number;
  docOrdinals: Int32Array;
  groupFeatureSet: Uint32Array;
  groupSignature: Uint32Array;
  groupEncoding: Uint8Array;
  groupOffset: Uint32Array;
  groupLength: Uint32Array;
  groupStart: Uint32Array;
  members: Uint32Array;
  bitmapPool: Uint32Array;
  featureFacts: Int32Array;
  featureScoreQ6: Int32Array;
  signatureKeys: Uint32Array; // 4 words per signature
  groupCount: number;
  featureSetCount: number;
  signatureCount: number;
  docCount: number;
  stats: GroupBuildStats;
  sections: PackedLayoutSection[];
};

function factsEqual(a: Int32Array, aSlot: number, b: Int32Array, bSlot: number): boolean {
  const ab = aSlot * EVIDENCE_FACT_COUNT;
  const bb = bSlot * EVIDENCE_FACT_COUNT;
  for (let i = 0; i < EVIDENCE_FACT_COUNT; i++) if (a[ab + i] !== b[bb + i]) return false;
  return true;
}

export function bitmapCheaperThanSlice(size: number, docCount: number): boolean {
  const bitmapBytes = Math.ceil(docCount / 32) * 4;
  return size > 32 && bitmapBytes < size * 4;
}

function buildQueryGroupsImpl(
  facts: Int32Array,
  ordinals: Int32Array,
  docCount: number,
  kernel: GroupKernel,
  useTyped: boolean,
  signal?: AbortSignal,
): GroupTable {
  const slots = ordinals.length;
  const featureSlotRep: number[] = []; // representative candidate slot per feature set
  const slotFeature = new Int32Array(slots);
  const retrievalHashes = new Set<number>();
  const useTable = useTyped ? new TypedHashTable(Math.min(Math.max(slots, 16), 1 << 20)) : null;
  const featureByHash = useTyped ? null : new Map<number, number[]>();
  let hashProbes: number | undefined;

  // Phase 5: optional WASM chunked builder (kernel.beginBuild). Same
  // semantics as the TS loop below (validation, first-occurrence feature
  // ids, full-tuple equality); chunked so AbortSignal is checked between
  // bounded-work calls. Falls through to the TS loop when absent.
  let wasmUsed = false;
  if (useTyped && kernel.beginBuild) {
    const session = kernel.beginBuild(facts);
    let finished = false;
    try {
      let nextSlot = 0;
      while (nextSlot < slots) {
        throwIfAborted(signal);
        nextSlot = session.chunk(8192);
      }
      const fin = session.finish();
      finished = true;
      for (const rep of fin.reps) featureSlotRep.push(rep);
      slotFeature.set(fin.slotFeature);
      for (const h of fin.retrievalHashes) retrievalHashes.add(h);
      hashProbes = fin.probes;
      wasmUsed = true;
    } finally {
      // Abort/error between chunks must still release the shared-memory
      // interleave guard (finish() clears it first); swallow secondary
      // errors so the original abort/validation error propagates.
      if (!finished) {
        try { session.finish(); } catch { /* preserve original error */ }
      }
    }
  }
  for (let s = 0; !wasmUsed && s < slots; s++) {
    if ((s & 8191) === 0) throwIfAborted(signal);
    const base = s * EVIDENCE_FACT_COUNT;
    const occ = facts[base + F.DIRECT_BODY_OCCURRENCE_COUNT] as number;
    if (occ < 0) {
      // Any negative is rejected (Phase 4-A: producer rejects -5/1.5 at the
      // boundary; raw-facts builders must not accept them either).
      throw new Error(
        `invalid directBodyOccurrenceCount ${occ} at slot ${s}: §5.2 always-computed contract ` +
        `(compute the count for every candidate or fail closed to a non-grouped path)`,
      );
    }
    if ((facts[base + F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] as number) < 0) {
      throw new Error(`invalid equivalentRecallBodyOccurrenceCount at slot ${s}: negative`);
    }
    const wk = facts[base + F.WEAK_PACK_ELIGIBLE] as number;
    const eo = facts[base + F.EQUIVALENT_BODY_ONLY] as number;
    if ((wk !== 0 && wk !== 1) || (eo !== 0 && eo !== 1)) {
      throw new Error(`invalid order facts at slot ${s}: WEAK_PACK_ELIGIBLE/EQUIVALENT_BODY_ONLY must be 0|1`);
    }
    retrievalHashes.add(kernel.hashRetrieval(facts, s));
    const h = kernel.hashFacts(facts, s);
    let found: number;
    if (useTable) {
      // Inlined probing (no per-slot closure): this is the hot loop.
      useTable.ensureForInsert();
      let slot = useTable.slotFor(h);
      found = -1;
      for (;;) {
        hashProbes = (hashProbes ?? 0) + 1;
        const v = useTable.valAt(slot);
        if (v < 0) {
          found = featureSlotRep.length;
          featureSlotRep.push(s);
          useTable.setSlot(slot, h, found);
          break;
        }
        if (useTable.hashAt(slot) === (h >>> 0) && factsEqual(facts, s, facts, featureSlotRep[v] as number)) {
          found = v;
          break;
        }
        slot = useTable.nextSlot(slot);
      }
    } else {
      const map = featureByHash as Map<number, number[]>;
      let bucket = map.get(h);
      if (!bucket) { bucket = []; map.set(h, bucket); }
      let f = -1;
      for (const fid of bucket) {
        if (factsEqual(facts, s, facts, featureSlotRep[fid] as number)) { f = fid; break; }
      }
      if (f < 0) { f = featureSlotRep.length; featureSlotRep.push(s); bucket.push(f); }
      found = f;
    }
    slotFeature[s] = found;
  }
  // hashProbes already counted the inlined feature-table probing above.

  const featureCount = featureSlotRep.length;
  const featureFacts = new Int32Array(featureCount * EVIDENCE_FACT_COUNT);
  const featureScoreQ6 = new Int32Array(featureCount);
  const sigKeyTmp = new Uint32Array(4);
  const signatureKeysList: number[] = [];
  const featureSignature = new Int32Array(featureCount);
  const signatureByKey = new Map<string, number>();
  const sigTable = useTyped ? new TypedHashTable(Math.min(Math.max(featureCount, 16), 1 << 20)) : null;
  const sigHashOf = (w: Uint32Array): number => {
    let h = 0x9e3779b9;
    for (let i = 0; i < 4; i++) { h ^= (w[i] as number) | 0; h = Math.imul(h, 0x85ebca6b) >>> 0; }
    return h >>> 0;
  };
  for (let fid = 0; fid < featureCount; fid++) {
    const rep = featureSlotRep[fid] as number;
    featureFacts.set(facts.subarray(rep * EVIDENCE_FACT_COUNT, (rep + 1) * EVIDENCE_FACT_COUNT), fid * EVIDENCE_FACT_COUNT);
    featureScoreQ6[fid] = kernel.scoreQ6FromFacts(facts, rep);
    kernel.signatureKey128(facts, rep, sigKeyTmp, 0);
    let sid: number;
    if (sigTable) {
      sid = sigTable.getOrInsert(
        sigHashOf(sigKeyTmp),
        (cand) => signatureKeysList[cand * 4] === sigKeyTmp[0] && signatureKeysList[cand * 4 + 1] === sigKeyTmp[1] &&
          signatureKeysList[cand * 4 + 2] === sigKeyTmp[2] && signatureKeysList[cand * 4 + 3] === sigKeyTmp[3],
        () => {
          const id = signatureKeysList.length / 4;
          signatureKeysList.push(sigKeyTmp[0] as number, sigKeyTmp[1] as number, sigKeyTmp[2] as number, sigKeyTmp[3] as number);
          return id;
        },
      );
    } else {
      const key = `${sigKeyTmp[0]},${sigKeyTmp[1]},${sigKeyTmp[2]},${sigKeyTmp[3]}`;
      const existing = signatureByKey.get(key);
      if (existing === undefined) {
        sid = signatureKeysList.length / 4;
        signatureByKey.set(key, sid);
        signatureKeysList.push(sigKeyTmp[0] as number, sigKeyTmp[1] as number, sigKeyTmp[2] as number, sigKeyTmp[3] as number);
      } else sid = existing;
    }
    featureSignature[fid] = sid;
  }
  if (sigTable && hashProbes !== undefined) hashProbes += sigTable.stats().probes;
  const signatureCount = signatureKeysList.length / 4;

  // Members per feature set (builder-transient), then packed encoding choice.
  // Ordinal lists drive range/slice encodings; slot lists drive bitmaps
  // (bitmap domain is candidate slots, pool sized ceil(docCount/32) words —
  // indexing it by ordinal overflows/corrupts at corpus scale).
  const membersPerFeature: number[][] = Array.from({ length: featureCount }, () => []);
  const slotMembersPerFeature: number[][] = Array.from({ length: featureCount }, () => []);
  for (let s = 0; s < slots; s++) {
    const fid = slotFeature[s] as number;
    (membersPerFeature[fid] as number[]).push(ordinals[s] as number);
    (slotMembersPerFeature[fid] as number[]).push(s);
  }

  let ranges = 0, bitmaps = 0, slices = 0;
  let membersTotal = 0, bitmapWords = 0;
  const encodings = new Uint8Array(featureCount);
  const offsets = new Int32Array(featureCount);
  const lengths = new Int32Array(featureCount);
  const starts = new Int32Array(featureCount);
  for (let fid = 0; fid < featureCount; fid++) {
    const mem = membersPerFeature[fid] as number[];
    mem.sort((a, b) => a - b);
    lengths[fid] = mem.length;
    starts[fid] = mem[0] ?? 0;
    const contiguous = mem.length > 0 && mem.every((v, i) => v === (mem[0] as number) + i);
    if (contiguous) {
      encodings[fid] = 0; offsets[fid] = 0; ranges++;
    } else if (bitmapCheaperThanSlice(mem.length, docCount)) {
      encodings[fid] = 2; offsets[fid] = bitmapWords; bitmapWords += Math.ceil(docCount / 32); bitmaps++;
    } else {
      encodings[fid] = 1; offsets[fid] = membersTotal; membersTotal += mem.length; slices++;
    }
  }

  const layout = carveLayout([
    { name: "groupFeatureSet", elementType: "u32", elements: featureCount },
    { name: "groupSignature", elementType: "u32", elements: featureCount },
    { name: "groupEncoding", elementType: "u8", elements: featureCount },
    { name: "groupOffset", elementType: "u32", elements: featureCount },
    { name: "groupLength", elementType: "u32", elements: featureCount },
    { name: "groupStart", elementType: "u32", elements: featureCount },
    { name: "members", elementType: "u32", elements: membersTotal },
    { name: "bitmapPool", elementType: "u32", elements: bitmapWords },
    { name: "featureFacts", elementType: "i32", elements: featureFacts.length },
    { name: "featureScoreQ6", elementType: "i32", elements: featureCount },
    { name: "signatureKeys", elementType: "u32", elements: signatureKeysList.length },
  ]);
  const groupFeatureSet = u32View(layout, "groupFeatureSet");
  const groupSignature = u32View(layout, "groupSignature");
  const groupEncoding = u8View(layout, "groupEncoding");
  const groupOffset = u32View(layout, "groupOffset");
  const groupLength = u32View(layout, "groupLength");
  const groupStart = u32View(layout, "groupStart");
  const members = u32View(layout, "members");
  const bitmapPool = u32View(layout, "bitmapPool");
  const packedFeatureFacts = i32View(layout, "featureFacts");
  const packedScore = i32View(layout, "featureScoreQ6");
  const packedSigKeys = u32View(layout, "signatureKeys");

  packedFeatureFacts.set(featureFacts);
  packedScore.set(featureScoreQ6);
  packedSigKeys.set(signatureKeysList);
  const wordsPerBitmap = Math.ceil(docCount / 32);
  for (let fid = 0; fid < featureCount; fid++) {
    groupFeatureSet[fid] = fid;
    groupSignature[fid] = featureSignature[fid] as number;
    groupEncoding[fid] = encodings[fid] as number;
    groupOffset[fid] = offsets[fid] as number;
    groupLength[fid] = lengths[fid] as number;
    groupStart[fid] = starts[fid] as number;
    if (encodings[fid] === 1) {
      const mem = membersPerFeature[fid] as number[];
      members.set(mem, offsets[fid] as number);
    } else if (encodings[fid] === 2) {
      // offsets[fid] is already a WORD offset into bitmapPool (cumulative
      // bitmapWords); do not scale again — the reader uses it verbatim.
      // Bits are SLOT indices (see members fill above); the reader maps
      // slot -> ordinal through docOrdinals.
      const base = offsets[fid] as number;
      for (const slot of slotMembersPerFeature[fid] as number[]) {
        bitmapPool[base + ((slot / 32) | 0)] = (bitmapPool[base + ((slot / 32) | 0)] as number) | (1 << (slot % 32));
      }
    }
  }

  let docsInShared = 0;
  for (let fid = 0; fid < featureCount; fid++) if ((lengths[fid] as number) > 1) docsInShared += lengths[fid] as number;
  const bitmapWorst = featureCount * wordsPerBitmap * 4;
  const stats: GroupBuildStats = {
    docCount,
    retrievalGroups: retrievalHashes.size,
    featureSetGroups: featureCount,
    signatureGroups: signatureCount,
    docsInSharedFeatureSets: docsInShared,
    scoreComputationsAvoided: slots - featureCount,
    signatureComputationsAvoided: slots - signatureCount,
    membershipBytesSlice: slots * 4,
    membershipBytesChosen: ranges * 0 + slices * 0 + membersTotal * 4 + bitmapWords * 4,
    membershipBytesBitmapWorst: bitmapWorst,
    ranges, bitmaps, slices,
    packedBytes: layout.totalBytes,
    allocations: 1,
    builderKind: useTyped ? "typed" : "map",
    ...(hashProbes !== undefined ? { hashTableProbes: hashProbes } : {}),
  };

  return {
    layoutBuffer: layout.buffer,
    totalBytes: layout.totalBytes,
    docOrdinals: ordinals,
    groupFeatureSet, groupSignature, groupEncoding, groupOffset, groupLength, groupStart,
    members, bitmapPool, featureFacts: packedFeatureFacts, featureScoreQ6: packedScore,
    signatureKeys: packedSigKeys,
    groupCount: featureCount, featureSetCount: featureCount, signatureCount, docCount,
    stats, sections: layout.sections,
  };
}

/** Default builder: open-addressing typed-array hash tables (Phase 2). */
export function buildQueryGroups(
  facts: Int32Array,
  ordinals: Int32Array,
  docCount: number,
  kernel: GroupKernel = tsKernel,
  signal?: AbortSignal,
): GroupTable {
  return buildQueryGroupsImpl(facts, ordinals, docCount, kernel, true, signal);
}

/** Phase 1 JS Map builder, retained as benchmark baseline. Identical output. */
export function buildQueryGroupsMap(
  facts: Int32Array,
  ordinals: Int32Array,
  docCount: number,
  kernel: GroupKernel = tsKernel,
): GroupTable {
  return buildQueryGroupsImpl(facts, ordinals, docCount, kernel, false);
}

/** Member ordinal at position j inside a group (no full materialization for range/slice). */
export function memberAt(table: GroupTable, groupId: number, j: number): number {
  const enc = table.groupEncoding[groupId] as number;
  if (enc === 0) return (table.groupStart[groupId] as number) + j;
  if (enc === 1) return table.members[(table.groupOffset[groupId] as number) + j] as number;
  let seen = 0;
  let out = -1;
  forEachMember(table, groupId, (o) => { if (seen === j) out = o; seen++; });
  return out;
}

/** Iterate members of one group without materializing an array for range/bitmap. */
export function forEachMember(table: GroupTable, groupId: number, visit: (ordinal: number) => void): void {
  const enc = table.groupEncoding[groupId] as number;
  const len = table.groupLength[groupId] as number;
  const off = table.groupOffset[groupId] as number;
  if (enc === 0) {
    const start = table.groupStart[groupId] as number;
    for (let i = 0; i < len; i++) visit(start + i);
  } else if (enc === 1) {
    for (let i = 0; i < len; i++) visit(table.members[off + i] as number);
  } else {
    // Bitmap domain = candidate slots (builder); map slot -> ordinal.
    const words = Math.ceil(table.docCount / 32);
    const base = off; // word offset into bitmapPool, stored unscaled
    for (let wi = 0; wi < words; wi++) {
      let word = table.bitmapPool[base + wi] as number;
      while (word) {
        const bit = word & -word ? 31 - Math.clz32(word & -word) : 0;
        const slot = wi * 32 + bit;
        if (slot < table.docOrdinals.length) visit(table.docOrdinals[slot] as number);
        word &= word - 1;
      }
    }
  }
}

export function collectMembers(table: GroupTable, groupId: number): number[] {
  const out: number[] = [];
  forEachMember(table, groupId, (o) => out.push(o));
  return out;
}
