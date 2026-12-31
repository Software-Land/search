/**
 * Single-allocation typed-array layout (contract proposal).
 *
 * One ArrayBuffer backs every section. Sections are carved with alignment
 * padding and recorded in an offsets table, so a future WASM kernel can
 * take (buffer, byteOffset, length) triples without any JS object crossing
 * the boundary. Growth is explicit: the builder either pre-sizes from
 * posting cardinalities or reports `overflow` for the caller to re-carve;
 * it never reallocates silently per group.
 *
 * Proposed section order (corpus-static first, then per-query):
 *   stampByOrdinal  u32[N]     generation stamps (query-reuse, O(N) once)
 *   slotByOrdinal   u32[N]     ordinal -> slot within current query
 *   groupStart      u32[G+1]
 *   groupFeatureSet u32[G]     group -> feature-set id
 *   groupSignature  u32[G]     group -> signature id
 *   groupEncoding   u8[G]      0 range, 1 slice, 2 bitmap
 *   groupOffset     u32[G]
 *   groupLength     u32[G]
 *   members         u32[M]     slice memberships, all groups concatenated
 *   bitmapPool      u32[K]     bitmap memberships (words)
 *   featureFacts    i32[S*16]  one evidence tuple per distinct feature set
 *   featureScoreQ6  i32[S]     rounded score x1e6, once per feature set
 *   signatureKeys   u32[Sig*4] 128-bit signature key (see queryGroups)
 */
import type { PackedLayoutSection } from "./types.js";

const ALIGN = 8;

function alignUp(v: number): number {
  return (v + ALIGN - 1) & ~(ALIGN - 1);
}

export type LayoutRequest = {
  name: string;
  elementType: PackedLayoutSection["elementType"];
  elements: number;
};

export type PackedLayout = {
  buffer: ArrayBuffer;
  sections: PackedLayoutSection[];
  byName: Map<string, PackedLayoutSection>;
  totalBytes: number;
  allocations: 1;
};

const BYTES_PER_ELEMENT: Record<PackedLayoutSection["elementType"], number> = {
  u8: 1,
  u32: 4,
  i32: 4,
  f64: 8,
};

export function carveLayout(requests: LayoutRequest[]): PackedLayout {
  const sections: PackedLayoutSection[] = [];
  let cursor = 0;
  for (const r of requests) {
    cursor = alignUp(cursor);
    const byteLength = r.elements * BYTES_PER_ELEMENT[r.elementType];
    sections.push({
      name: r.name,
      byteOffset: cursor,
      byteLength,
      elementType: r.elementType,
      elements: r.elements,
    });
    cursor += byteLength;
  }
  const totalBytes = alignUp(cursor);
  const byName = new Map(sections.map((s) => [s.name, s]));
  return { buffer: new ArrayBuffer(totalBytes), sections, byName, totalBytes, allocations: 1 };
}

export function u32View(layout: PackedLayout, name: string): Uint32Array {
  const s = layout.byName.get(name);
  if (!s) throw new Error(`layout section ${name} missing`);
  return new Uint32Array(layout.buffer, s.byteOffset, s.elements);
}

export function i32View(layout: PackedLayout, name: string): Int32Array {
  const s = layout.byName.get(name);
  if (!s) throw new Error(`layout section ${name} missing`);
  return new Int32Array(layout.buffer, s.byteOffset, s.elements);
}

export function u8View(layout: PackedLayout, name: string): Uint8Array {
  const s = layout.byName.get(name);
  if (!s) throw new Error(`layout section ${name} missing`);
  return new Uint8Array(layout.buffer, s.byteOffset, s.elements);
}

/** Bytes needed by the alternative "separate allocations" baseline. */
export function separateAllocationBytes(requests: LayoutRequest[]): number {
  let total = 0;
  for (const r of requests) total += alignUp(r.elements * BYTES_PER_ELEMENT[r.elementType]) + 16;
  return total;
}
