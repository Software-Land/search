/**
 * Single-allocation typed-array layout for group tables.
 *
 * Delegates to PR #7's `src/indexing/packedStore.ts`
 * (`computePackedStoreLayout` / `carvePackedStore`) — merged into the
 * workstream K stack in Phase 7, so the Phase-6 local contract port is
 * deleted and this module is a thin adapter:
 * `{name, elementType, elements}` → `{name, kind, count}`. One-way import
 * (groups → indexing); packedStore imports nothing, so no cycle. Section
 * offsets are packedStore's (8-byte alignment before each section);
 * `byteLength` is the last section's end (the previous local port padded
 * the buffer to 8 — views were identical; `totalBytes` now equals the
 * buffer length exactly).
 *
 * Remaining API gaps vs the ratified per-query scratch needs (report
 * §17.3/§18): packedStore kinds are u32/i32/u8 (no f64 — groups never
 * used it); its layout record is frozen/corpus-static oriented, while
 * per-query tables re-carve per query here (acceptable — same as before,
 * no reuse/growth API needed for the current builder).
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
 *   featureFacts    i32[S*27]  one evidence tuple per distinct feature set
 *   featureScoreQ6  i32[S]     rounded score x1e6, once per feature set
 *   signatureKeys   u32[Sig*4] 128-bit signature key (see queryGroups)
 */
import {
  carvePackedStore,
  computePackedStoreLayout,
  PackedStoreOverflowError,
  PackedStoreValidationError,
  DEFAULT_MAX_PACKED_BYTES,
  type PackedSectionSpec,
} from "../indexing/packedStore.js";
import type { PackedLayoutSection } from "./types.js";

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

export type GroupsLayoutComputation = {
  byteLength: number;
  sections: PackedLayoutSection[];
};

/** Groups-facing aliases for the packedStore error classes (single carver). */
export const PackedLayoutValidationError = PackedStoreValidationError;
export const PackedLayoutOverflowError = PackedStoreOverflowError;

const BYTES_PER_ELEMENT: Record<PackedLayoutSection["elementType"], number> = {
  u8: 1,
  u32: 4,
  i32: 4,
};

export const GROUPS_LAYOUT_DEFAULT_MAX_BYTES = DEFAULT_MAX_PACKED_BYTES;

function alignUp8(v: number): number {
  return Math.ceil(v / 8) * 8;
}

function toSpecs(requests: readonly LayoutRequest[]): PackedSectionSpec[] {
  return requests.map((r) => ({ name: r.name, kind: r.elementType, count: r.elements }));
}

function translateSections(
  requests: readonly LayoutRequest[],
  sections: Readonly<Record<string, { name: string; kind: string; byteOffset: number; byteLength: number; count: number }>>,
): PackedLayoutSection[] {
  return requests.map((r) => {
    const s = sections[r.name] as { byteOffset: number; byteLength: number; count: number; kind: PackedLayoutSection["elementType"] };
    return { name: r.name, byteOffset: s.byteOffset, byteLength: s.byteLength, elementType: s.kind, elements: s.count };
  });
}

/**
 * Compute offsets/sizes without allocating (delegates to
 * `computePackedStoreLayout`: 8-byte alignment, safe-integer validation,
 * duplicate rejection, `maxBytes` cap default 1 GiB).
 */
export function computeGroupsLayout(
  requests: readonly LayoutRequest[],
  { maxBytes }: { maxBytes?: number } = {},
): GroupsLayoutComputation {
  const layout = computePackedStoreLayout(toSpecs(requests), { maxBytes });
  return { byteLength: layout.byteLength, sections: translateSections(requests, layout.sections) };
}

export function carveLayout(requests: LayoutRequest[]): PackedLayout {
  const carved = carvePackedStore(toSpecs(requests));
  const sections = translateSections(requests, carved.sections);
  const byName = new Map(sections.map((s) => [s.name, s]));
  return { buffer: carved.buffer, sections, byName, totalBytes: carved.byteLength, allocations: 1 };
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
  for (const r of requests) total += alignUp8(r.elements * BYTES_PER_ELEMENT[r.elementType]) + 16;
  return total;
}
