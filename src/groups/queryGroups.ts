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
 * The builder uses JS Maps transiently (prototype); the *retained* table
 * is fully packed. A production builder would hash into an open-addressing
 * typed-array table (contract in report §5.1).
 */
import { carveLayout, i32View, u32View, u8View } from "./layout.js";
import { hashFacts, hashRetrieval, scoreQ6FromFacts, signatureKey128, type GroupKernel, tsKernel } from "./kernel/kernel.js";
import { EVIDENCE_FACT_COUNT, type GroupBuildStats, type PackedLayoutSection } from "./types.js";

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

export function buildQueryGroups(
  facts: Int32Array,
  ordinals: Int32Array,
  docCount: number,
  kernel: GroupKernel = tsKernel,
): GroupTable {
  const slots = ordinals.length;
  // Transient builder maps: hash -> feature set index (verified), signature string -> id.
  const featureByHash = new Map<number, number[]>();
  const featureSlotRep: number[] = []; // representative candidate slot per feature set
  const slotFeature = new Int32Array(slots);
  const retrievalHashes = new Set<number>();

  for (let s = 0; s < slots; s++) {
    retrievalHashes.add(kernel.hashRetrieval(facts, s));
    const h = kernel.hashFacts(facts, s);
    let bucket = featureByHash.get(h);
    if (!bucket) { bucket = []; featureByHash.set(h, bucket); }
    let found = -1;
    for (const fid of bucket) {
      if (factsEqual(facts, s, facts, featureSlotRep[fid] as number)) { found = fid; break; }
    }
    if (found < 0) {
      found = featureSlotRep.length;
      featureSlotRep.push(s);
      bucket.push(found);
    }
    slotFeature[s] = found;
  }

  const featureCount = featureSlotRep.length;
  const featureFacts = new Int32Array(featureCount * EVIDENCE_FACT_COUNT);
  const featureScoreQ6 = new Int32Array(featureCount);
  const sigKeyTmp = new Uint32Array(4);
  const signatureKeysList: number[] = [];
  const featureSignature = new Int32Array(featureCount);
  const signatureByKey = new Map<string, number>();
  for (let fid = 0; fid < featureCount; fid++) {
    const rep = featureSlotRep[fid] as number;
    featureFacts.set(facts.subarray(rep * EVIDENCE_FACT_COUNT, (rep + 1) * EVIDENCE_FACT_COUNT), fid * EVIDENCE_FACT_COUNT);
    featureScoreQ6[fid] = kernel.scoreQ6FromFacts(facts, rep);
    kernel.signatureKey128(facts, rep, sigKeyTmp, 0);
    const key = `${sigKeyTmp[0]},${sigKeyTmp[1]},${sigKeyTmp[2]},${sigKeyTmp[3]}`;
    let sid = signatureByKey.get(key);
    if (sid === undefined) {
      sid = signatureKeysList.length / 4;
      signatureByKey.set(key, sid);
      signatureKeysList.push(sigKeyTmp[0] as number, sigKeyTmp[1] as number, sigKeyTmp[2] as number, sigKeyTmp[3] as number);
    }
    featureSignature[fid] = sid;
  }
  const signatureCount = signatureKeysList.length / 4;

  // Members per feature set (builder-transient), then packed encoding choice.
  const membersPerFeature: number[][] = Array.from({ length: featureCount }, () => []);
  for (let s = 0; s < slots; s++) (membersPerFeature[slotFeature[s] as number] as number[]).push(ordinals[s] as number);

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
      const base = (offsets[fid] as number) * wordsPerBitmap;
      for (const ord of membersPerFeature[fid] as number[]) {
        bitmapPool[base + ((ord / 32) | 0)] = (bitmapPool[base + ((ord / 32) | 0)] as number) | (1 << (ord % 32));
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
    const words = Math.ceil(table.docCount / 32);
    const base = off * words;
    for (let wi = 0; wi < words; wi++) {
      let word = table.bitmapPool[base + wi] as number;
      while (word) {
        const bit = word & -word ? 31 - Math.clz32(word & -word) : 0;
        visit(wi * 32 + bit);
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
