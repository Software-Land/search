/**
 * Single-allocation typed-array layout (contract proposal).
 *
 * One ArrayBuffer backs every section, 8-byte aligned, with validation and
 * overflow caps mirroring PR #7's `src/indexing/packedStore.ts`
 * (`computePackedStoreLayout`/`carvePackedStore`): duplicate-name and
 * malformed-spec rejection, safe-integer counts/offsets, `maxBytes` cap.
 *
 * DELEGATION STATUS (Phase 6 task 3): packedStore lives on PR #7
 * (`cursor/packed-store-fingerprint-a867`), which is NOT merged into this
 * branch — importing it here would break this branch's build. The carving
 * contract is therefore ported locally with packedStore-identical offset
 * semantics (align-up before each section; views identical). At wiring
 * time, when PR #7 lands, `computeGroupsLayout` below becomes a thin
 * adapter over `computePackedStoreLayout` (spec mapping
 * `{name, elementType, elements}` → `{name, kind, count}`) and
 * `carveLayout` over `carvePackedStore`; section offsets do not change.
 * Known API gaps for the per-query scratch part (report §17): packedStore
 * kinds exclude `f64` (groups declared it but never used it — dropped);
 * its layout record is frozen/corpus-static oriented (per-query tables
 * re-carve per query — acceptable, same as today); `byteLength` there is
 * the last section's end while groups pads the buffer to 8 (views equal).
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
import type { PackedLayoutSection } from "./types.js";

const ALIGN = 8;

function alignUp(v: number): number {
  return Math.ceil(v / ALIGN) * ALIGN;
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

export type GroupsLayoutComputation = {
  byteLength: number;
  sections: PackedLayoutSection[];
};

export class PackedLayoutValidationError extends Error {}
export class PackedLayoutOverflowError extends Error {
  constructor(
    message: string,
    readonly requestedBytes: number,
    readonly limitBytes: number,
    readonly section?: string,
  ) {
    super(message);
  }
}

const BYTES_PER_ELEMENT: Record<PackedLayoutSection["elementType"], number> = {
  u8: 1,
  u32: 4,
  i32: 4,
};

export const GROUPS_LAYOUT_DEFAULT_MAX_BYTES = 1_073_741_824;

/**
 * Compute offsets/sizes without allocating (packedStore-identical rules):
 * 8-byte alignment before each section, safe-integer validation, duplicate
 * section rejection, and a `maxBytes` cap (default 1 GiB).
 */
export function computeGroupsLayout(
  requests: readonly LayoutRequest[],
  { maxBytes }: { maxBytes?: number } = {},
): GroupsLayoutComputation {
  const limit = maxBytes === undefined ? GROUPS_LAYOUT_DEFAULT_MAX_BYTES : maxBytes;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new PackedLayoutValidationError(`maxBytes must be a positive safe integer, got ${String(maxBytes)}`);
  }
  if (!Array.isArray(requests)) {
    throw new PackedLayoutValidationError("sections must be an array of {name, elementType, elements}");
  }
  const sections: PackedLayoutSection[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  for (const r of requests) {
    if (!r || typeof r.name !== "string" || !r.name) {
      throw new PackedLayoutValidationError("each section requires a non-empty string name");
    }
    if (seen.has(r.name)) {
      throw new PackedLayoutValidationError(`duplicate packed section ${JSON.stringify(r.name)}`);
    }
    seen.add(r.name);
    const kind = r.elementType;
    if (kind !== "u8" && kind !== "u32" && kind !== "i32") {
      throw new PackedLayoutValidationError(
        `packed section ${JSON.stringify(r.name)} has unsupported elementType ${String(kind)}`,
      );
    }
    if (typeof r.elements !== "number" || !Number.isSafeInteger(r.elements) || r.elements < 0) {
      throw new PackedLayoutValidationError(
        `packed section ${JSON.stringify(r.name)} elements must be a non-negative safe integer, got ${String(r.elements)}`,
      );
    }
    const byteLength = r.elements * BYTES_PER_ELEMENT[kind as PackedLayoutSection["elementType"]];
    if (!Number.isSafeInteger(byteLength)) {
      throw new PackedLayoutOverflowError(
        `packed section ${JSON.stringify(r.name)} byte length ${byteLength} is not a safe integer`,
        byteLength,
        limit,
        r.name,
      );
    }
    const byteOffset = alignUp(cursor);
    const end = byteOffset + byteLength;
    if (!Number.isSafeInteger(end)) {
      throw new PackedLayoutOverflowError(
        `packed section ${JSON.stringify(r.name)} exceeds safe byte offsets`,
        end,
        limit,
        r.name,
      );
    }
    if (end > limit) {
      throw new PackedLayoutOverflowError(
        `packed store allocation of ${end} bytes (through section ${JSON.stringify(r.name)}) exceeds limit ${limit} bytes`,
        end,
        limit,
        r.name,
      );
    }
    sections.push({ name: r.name, byteOffset, byteLength, elementType: kind, elements: r.elements });
    cursor = end;
  }
  return { byteLength: cursor, sections };
}

export function carveLayout(requests: LayoutRequest[]): PackedLayout {
  const { byteLength, sections } = computeGroupsLayout(requests);
  const totalBytes = alignUp(byteLength);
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
