/**
 * Single-allocation typed-array layout builder for corpus-static tables.
 *
 * Contract (ratified layout §5.1): one `ArrayBuffer` per corpus-static table,
 * carved into named sections in a fixed order, every section starting at an
 * 8-byte-aligned byte offset. The offset table is the only metadata. Builders
 * pre-size from caller-supplied cardinalities and fail loud on overflow or
 * allocation-limit excess — there is no silent growth or re-carving inside a
 * built store; rebuilding larger is the caller's explicit choice.
 *
 * Cold display strings (document ids, titles, summaries, term surfaces) are
 * deliberately not part of this layout: they stay in their existing
 * separate stores (`CompactDocumentStore` / vocab tables). This module only
 * carves fixed-width numeric columns.
 *
 * `computePackedStoreLayout` / `carvePackedStore` are the single carving
 * entry point for corpus-static layouts: they own alignment, validation
 * (duplicate/unknown sections, bad kinds/counts), and the allocation cap.
 * Duplicate carvers elsewhere lack those checks; at wiring time they
 * should delegate here (or replicate the validation) rather than carving
 * unchecked buffers — see the packed-store report §3.1.
 */

export const PACKED_STORE_ALIGNMENT = 8 as const;

/**
 * Default ceiling for one allocation. Exceeding it is an explicit
 * `PackedStoreOverflowError`, never a silent `new ArrayBuffer` failure mode
 * or a grown buffer. Callers with a known larger corpus may raise it via
 * `maxBytes` after sizing from posting cardinalities.
 */
export const DEFAULT_MAX_PACKED_BYTES = 1073741824 as const;

export class PackedStoreOverflowError extends RangeError {
  readonly requestedBytes: number | null;
  readonly limitBytes: number | null;
  readonly section: string | null;

  constructor(
    message: string,
    {
      requestedBytes = null,
      limitBytes = null,
      section = null,
    }: { requestedBytes?: number | null; limitBytes?: number | null; section?: string | null } = {}
  ) {
    super(message);
    this.name = "PackedStoreOverflowError";
    this.requestedBytes = requestedBytes;
    this.limitBytes = limitBytes;
    this.section = section;
  }
}

export class PackedStoreValidationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "PackedStoreValidationError";
  }
}

/**
 * Fact-tuple width: one evidence tuple per feature set.
 *
 * Reconciled with Group Search PR #4 §13 (2026-12-31): the tuple evolved
 * 18 (§5.1 v1) → 24 (v2: facts 18–23 score-only recall/configured/retrieval
 * scores) → **27 fx10000** (facts 24–26 order-only: equivalent-recall
 * occurrence count and the weak-pack / equivalent-body-only gate outcomes;
 * included in feature equality, excluded from the signature key). All
 * coverage/score/strength float facts are scaled ×10000 (the production
 * 4dp grid). This constant must equal the groups kernel's
 * `EVIDENCE_FACT_COUNT` at wiring; `PACKED_FEATURE_FACTS_PER_SET_V1` is the
 * historical §5.1 width, retained only so stale 18-stride callers can be
 * detected (see test/packed-store).
 *
 * Ranges within the i32 column (verified against PR #4 `types.ts`/`F` and
 * production `features.ts`): fx10000 unit fractions (coverages,
 * relationship/contextual strength, configured-form evidence) are
 * 0..10000; fx10000 score facts (standalone/topical/equivalent recall,
 * retrieval score) scale unbounded-above scores, so only the i32 bound
 * applies; counts (body phrase, direct/equivalent occurrence, title token
 * count) are token-stream counts, in practice far below 2^31, with −1 the
 * documented uncomputed sentinel for direct occurrence in ineligible
 * classes. Every fact must fit signed i32 — i32 has ~214,748× headroom
 * over a unit fx10000 value — enforced by
 * `buildCorpusStaticPackedStoreFromGroups` at fill time and available to
 * direct-view writers via `validatePackedFeatureFact` (bare
 * `Int32Array` assignment wraps silently and must not be trusted with
 * producer values).
 */
export const PACKED_FEATURE_FACTS_PER_SET = 27 as const;
/** Historical §5.1 v1 fact-tuple width. Not used by any layout in this module. */
export const PACKED_FEATURE_FACTS_PER_SET_V1 = 18 as const;
/** Inclusive signed-32 bounds for every packed feature fact. */
export const PACKED_FEATURE_FACT_MIN = -2147483648 as const;
export const PACKED_FEATURE_FACT_MAX = 2147483647 as const;
/** Inclusive maximum of an fx10000 unit-fraction fact (1.0 × 10000). */
export const PACKED_FX10000_UNIT_MAX = 10000 as const;
/** §5.1 signature-key width: one 128-bit key per signature. */
export const PACKED_SIGNATURE_KEY_WORDS = 4 as const;

export type PackedSectionKind = "u32" | "i32" | "u8";

export interface PackedSectionSpec {
  name: string;
  kind: PackedSectionKind;
  count: number;
}

export interface PackedSectionLayout {
  readonly name: string;
  readonly kind: PackedSectionKind;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly count: number;
}

export interface PackedStoreLayout {
  readonly buffer: ArrayBuffer;
  readonly byteLength: number;
  readonly sections: Readonly<Record<string, PackedSectionLayout>>;
  u32(name: string): Uint32Array;
  i32(name: string): Int32Array;
  u8(name: string): Uint8Array;
}

const KIND_BYTES: Record<PackedSectionKind, number> = { u32: 4, i32: 4, u8: 1 };
const U32_MAX = 0xffffffff;

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function requireCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PackedStoreValidationError(`${label} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

function requireMaxBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_PACKED_BYTES;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new PackedStoreValidationError(`maxBytes must be a positive safe integer, got ${String(value)}`);
  }
  return value;
}

function requireU32(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw new PackedStoreValidationError(`${label} must be an unsigned 32-bit integer, got ${String(value)}`);
  }
  return value >>> 0;
}

function requireI32(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new PackedStoreValidationError(`${label} must be a signed 32-bit integer, got ${String(value)}`);
  }
  return value | 0;
}

/**
 * Validate one producer fact before writing it into a carved `featureFacts`
 * view (direct `Int32Array` assignment would silently wrap). Returns the
 * fact unchanged. `buildCorpusStaticPackedStoreFromGroups` applies this to
 * every filled fact; kernel/producer writers at wiring time should too.
 */
export function validatePackedFeatureFact(value: unknown, label = "featureFact"): number {
  return requireI32(value, label);
}

/**
 * Compute the carved layout (offsets and total size) without allocating.
 * Throws `PackedStoreValidationError` for malformed specs and
 * `PackedStoreOverflowError` when the total would exceed `maxBytes` or a
 * section size cannot be represented safely. Suitable for pre-flight
 * checks before committing to the allocation.
 */
export function computePackedStoreLayout(
  sections: readonly PackedSectionSpec[],
  { maxBytes }: { maxBytes?: number } = {}
): { byteLength: number; sections: Readonly<Record<string, PackedSectionLayout>> } {
  const limit = requireMaxBytes(maxBytes);
  if (!Array.isArray(sections)) {
    throw new PackedStoreValidationError("sections must be an array of {name, kind, count}");
  }
  // Null-prototype record: a section literally named "__proto__" must be an
  // own property (duplicate detection included), not a prototype mutation.
  const laidOut: Record<string, PackedSectionLayout> = Object.create(null) as Record<
    string,
    PackedSectionLayout
  >;
  let cursor = 0;
  for (const section of sections) {
    if (!section || typeof section.name !== "string" || !section.name) {
      throw new PackedStoreValidationError("each section requires a non-empty string name");
    }
    if (Object.prototype.hasOwnProperty.call(laidOut, section.name)) {
      throw new PackedStoreValidationError(`duplicate packed section ${JSON.stringify(section.name)}`);
    }
    const kind: PackedSectionKind = section.kind;
    if (kind !== "u32" && kind !== "i32" && kind !== "u8") {
      throw new PackedStoreValidationError(
        `packed section ${JSON.stringify(section.name)} has unsupported kind ${String(kind)}`
      );
    }
    const count = requireCount(section.count, `packed section ${JSON.stringify(section.name)} count`);
    const byteLength = count * KIND_BYTES[kind];
    if (!Number.isSafeInteger(byteLength)) {
      throw new PackedStoreOverflowError(
        `packed section ${JSON.stringify(section.name)} byte length ${byteLength} is not a safe integer`,
        { requestedBytes: byteLength, limitBytes: limit, section: section.name }
      );
    }
    const byteOffset = alignUp(cursor, PACKED_STORE_ALIGNMENT);
    const end = byteOffset + byteLength;
    if (!Number.isSafeInteger(end)) {
      throw new PackedStoreOverflowError(
        `packed section ${JSON.stringify(section.name)} exceeds safe byte offsets`,
        { requestedBytes: end, limitBytes: limit, section: section.name }
      );
    }
    if (end > limit) {
      throw new PackedStoreOverflowError(
        `packed store allocation of ${end} bytes (through section ${JSON.stringify(section.name)}) exceeds limit ${limit} bytes`,
        { requestedBytes: end, limitBytes: limit, section: section.name }
      );
    }
    laidOut[section.name] = Object.freeze({
      name: section.name,
      kind: section.kind,
      byteOffset,
      byteLength,
      count,
    });
    cursor = end;
  }
  return { byteLength: cursor, sections: Object.freeze(laidOut) };
}

/**
 * Carve one `ArrayBuffer` for `sections` and hand out typed views over it.
 * Every view shares the single buffer; offsets are 8-byte aligned.
 */
export function carvePackedStore(
  sections: readonly PackedSectionSpec[],
  options: { maxBytes?: number } = {}
): PackedStoreLayout {
  const layout = computePackedStoreLayout(sections, options);
  let buffer: ArrayBuffer;
  try {
    buffer = new ArrayBuffer(layout.byteLength);
  } catch (error) {
    throw new PackedStoreOverflowError(
      `packed store allocation of ${layout.byteLength} bytes failed: ${error instanceof Error ? error.message : String(error)}`,
      { requestedBytes: layout.byteLength, limitBytes: requireMaxBytes(options.maxBytes) }
    );
  }
  const viewFor = (name: string, kind: PackedSectionKind): never => {
    const section = layout.sections[name];
    if (!section) throw new PackedStoreValidationError(`unknown packed section ${JSON.stringify(name)}`);
    if (section.kind !== kind) {
      throw new PackedStoreValidationError(
        `packed section ${JSON.stringify(name)} is ${section.kind}, not ${kind}`
      );
    }
    if (kind === "u32") return new Uint32Array(buffer, section.byteOffset, section.count) as never;
    if (kind === "i32") return new Int32Array(buffer, section.byteOffset, section.count) as never;
    return new Uint8Array(buffer, section.byteOffset, section.count) as never;
  };
  return Object.freeze({
    buffer,
    byteLength: layout.byteLength,
    sections: layout.sections,
    u32: (name: string) => viewFor(name, "u32"),
    i32: (name: string) => viewFor(name, "i32"),
    u8: (name: string) => viewFor(name, "u8"),
  });
}

/**
 * §5.1 section order. `featureFacts`/`featureScoreQ6`/`signatureKeys` are
 * per-query evidence tables in the ratified layout; for a corpus-static
 * store they are sized by the caller's `featureSetCount`/`signatureCount`
 * (zero when unused) so the carved order never changes.
 */
export const CORPUS_STATIC_SECTION_ORDER = [
  "stampByOrdinal",
  "slotByOrdinal",
  "groupFeatureSet",
  "groupSignature",
  "groupEncoding",
  "groupOffset",
  "groupLength",
  "groupStart",
  "members",
  "bitmapPool",
  "featureFacts",
  "featureScoreQ6",
  "signatureKeys",
] as const;

export interface CorpusStaticPackedStoreSpec {
  documentCount: number;
  groupCount: number;
  memberCount: number;
  bitmapWordCount: number;
  featureSetCount: number;
  signatureCount: number;
  maxBytes?: number;
}

export function corpusStaticSections(spec: CorpusStaticPackedStoreSpec): PackedSectionSpec[] {
  const n = requireCount(spec?.documentCount, "documentCount");
  const g = requireCount(spec?.groupCount, "groupCount");
  const m = requireCount(spec?.memberCount, "memberCount");
  const k = requireCount(spec?.bitmapWordCount, "bitmapWordCount");
  const s = requireCount(spec?.featureSetCount, "featureSetCount");
  const sig = requireCount(spec?.signatureCount, "signatureCount");
  return [
    { name: "stampByOrdinal", kind: "u32", count: n },
    { name: "slotByOrdinal", kind: "u32", count: n },
    { name: "groupFeatureSet", kind: "u32", count: g },
    { name: "groupSignature", kind: "u32", count: g },
    { name: "groupEncoding", kind: "u8", count: g },
    { name: "groupOffset", kind: "u32", count: g },
    { name: "groupLength", kind: "u32", count: g },
    { name: "groupStart", kind: "u32", count: g },
    { name: "members", kind: "u32", count: m },
    { name: "bitmapPool", kind: "u32", count: k },
    { name: "featureFacts", kind: "i32", count: s * PACKED_FEATURE_FACTS_PER_SET },
    { name: "featureScoreQ6", kind: "i32", count: s },
    { name: "signatureKeys", kind: "u32", count: sig * PACKED_SIGNATURE_KEY_WORDS },
  ];
}

export interface CorpusStaticPackedStore extends PackedStoreLayout {
  readonly documentCount: number;
  readonly groupCount: number;
  readonly memberCount: number;
  readonly bitmapWordCount: number;
  readonly featureSetCount: number;
  readonly signatureCount: number;
  readonly stampByOrdinal: Uint32Array;
  readonly slotByOrdinal: Uint32Array;
  readonly groupFeatureSet: Uint32Array;
  readonly groupSignature: Uint32Array;
  readonly groupEncoding: Uint8Array;
  readonly groupOffset: Uint32Array;
  readonly groupLength: Uint32Array;
  readonly groupStart: Uint32Array;
  readonly members: Uint32Array;
  readonly bitmapPool: Uint32Array;
  readonly featureFacts: Int32Array;
  readonly featureScoreQ6: Int32Array;
  readonly signatureKeys: Uint32Array;
}

/** Carve the §5.1 corpus-static layout with zero-filled views. */
export function buildCorpusStaticPackedStore(spec: CorpusStaticPackedStoreSpec): CorpusStaticPackedStore {
  const sections = corpusStaticSections(spec);
  const carved = carvePackedStore(sections, { maxBytes: spec.maxBytes });
  return Object.freeze({
    ...carved,
    documentCount: spec.documentCount,
    groupCount: spec.groupCount,
    memberCount: spec.memberCount,
    bitmapWordCount: spec.bitmapWordCount,
    featureSetCount: spec.featureSetCount,
    signatureCount: spec.signatureCount,
    stampByOrdinal: carved.u32("stampByOrdinal"),
    slotByOrdinal: carved.u32("slotByOrdinal"),
    groupFeatureSet: carved.u32("groupFeatureSet"),
    groupSignature: carved.u32("groupSignature"),
    groupEncoding: carved.u8("groupEncoding"),
    groupOffset: carved.u32("groupOffset"),
    groupLength: carved.u32("groupLength"),
    groupStart: carved.u32("groupStart"),
    members: carved.u32("members"),
    bitmapPool: carved.u32("bitmapPool"),
    featureFacts: carved.i32("featureFacts"),
    featureScoreQ6: carved.i32("featureScoreQ6"),
    signatureKeys: carved.u32("signatureKeys"),
  });
}

/** 0 = contiguous range `[groupStart, groupStart + groupLength)`. */
export const GROUP_ENCODING_RANGE = 0 as const;
/** 1 = slice into `members` at `groupOffset`. */
export const GROUP_ENCODING_SLICE = 1 as const;
/** 2 = words in `bitmapPool` at `groupOffset`; `groupLength` is the member count. */
export const GROUP_ENCODING_BITMAP = 2 as const;

export interface CorpusStaticGroupInput {
  featureSetId: number;
  signatureId: number;
  encoding: typeof GROUP_ENCODING_RANGE | typeof GROUP_ENCODING_SLICE | typeof GROUP_ENCODING_BITMAP;
  /** Range only: first ordinal. Slice/bitmap groups record 0 here. */
  start?: number;
  /** Range and bitmap only: member count. Slice length comes from `members`. */
  length?: number;
  /** Slice only: ordinals appended to the shared `members` section in order. */
  members?: ArrayLike<number>;
  /** Bitmap only: pool words appended to the shared `bitmapPool` section in order. */
  bitmapWords?: ArrayLike<number>;
}

export interface BuildCorpusStaticFromGroupsInput {
  documentCount: number;
  groups: readonly CorpusStaticGroupInput[];
  /**
   * Expected feature-set count. When supplied it is authoritative: with
   * `featureFacts` its length must be exactly `featureSetCount ×
   * PACKED_FEATURE_FACTS_PER_SET` (this is what catches a stale-stride
   * caller whose byte length happens to be a multiple of both strides);
   * without facts it sizes trailing zero-filled sets. Must exceed every
   * referenced feature-set id.
   */
  featureSetCount?: number;
  featureFacts?: ArrayLike<number>;
  featureScoreQ6?: ArrayLike<number>;
  signatureKeys?: ArrayLike<number>;
  maxBytes?: number;
}

/**
 * Build a corpus-static store from group descriptions, deriving the
 * `members`/`bitmapPool` sizes from the slice/bitmap inputs and writing
 * every table in one pass over the single carved buffer. Feature-set and
 * signature counts derive from the highest referenced ids unless the
 * evidence arrays are supplied, in which case their lengths must agree
 * exactly. Any out-of-range ordinal, word, length, or id fails loud before
 * or during the fill; nothing is grown silently.
 */
export function buildCorpusStaticPackedStoreFromGroups(
  input: BuildCorpusStaticFromGroupsInput
): CorpusStaticPackedStore {
  const n = requireCount(input?.documentCount, "documentCount");
  if (!Array.isArray(input.groups)) {
    throw new PackedStoreValidationError("groups must be an array");
  }
  let memberCount = 0;
  let bitmapWordCount = 0;
  let maxFeatureSet = -1;
  let maxSignature = -1;
  const prepared = input.groups.map((group, gi) => {
    const label = `groups[${gi}]`;
    if (!group || typeof group !== "object") {
      throw new PackedStoreValidationError(`${label} must be an object`);
    }
    const featureSetId = requireU32(group.featureSetId, `${label}.featureSetId`);
    const signatureId = requireU32(group.signatureId, `${label}.signatureId`);
    if (featureSetId > maxFeatureSet) maxFeatureSet = featureSetId;
    if (signatureId > maxSignature) maxSignature = signatureId;
    if (
      group.encoding !== GROUP_ENCODING_RANGE &&
      group.encoding !== GROUP_ENCODING_SLICE &&
      group.encoding !== GROUP_ENCODING_BITMAP
    ) {
      throw new PackedStoreValidationError(`${label}.encoding must be 0 (range), 1 (slice), or 2 (bitmap)`);
    }
    if (group.encoding === GROUP_ENCODING_RANGE) {
      const start = requireU32(group.start, `${label}.start`);
      const length = requireU32(group.length, `${label}.length`);
      if (length < 1 || start + length > n) {
        throw new PackedStoreValidationError(
          `${label} range [${start}, ${start + length}) is outside ${n} documents`
        );
      }
      if (group.members !== undefined || group.bitmapWords !== undefined) {
        throw new PackedStoreValidationError(`${label} range groups must not carry members/bitmapWords`);
      }
      return { featureSetId, signatureId, encoding: group.encoding, start, length, members: null, bitmapWords: null };
    }
    if (group.encoding === GROUP_ENCODING_SLICE) {
      if (!group.members || typeof group.members.length !== "number") {
        throw new PackedStoreValidationError(`${label}.members (array-like) is required for slice groups`);
      }
      if (group.length !== undefined && group.length !== group.members.length) {
        throw new PackedStoreValidationError(
          `${label}.length ${String(group.length)} does not match members length ${group.members.length}`
        );
      }
      if (group.bitmapWords !== undefined) {
        throw new PackedStoreValidationError(`${label} slice groups must not carry bitmapWords`);
      }
      for (let i = 0; i < group.members.length; i++) {
        const ordinal = requireU32(group.members[i], `${label}.members[${i}]`);
        if (ordinal >= n) {
          throw new PackedStoreValidationError(`${label}.members[${i}] ${ordinal} is outside ${n} documents`);
        }
      }
      memberCount += group.members.length;
      return {
        featureSetId,
        signatureId,
        encoding: group.encoding,
        start: 0,
        length: group.members.length,
        members: group.members,
        bitmapWords: null,
      };
    }
    if (!group.bitmapWords || typeof group.bitmapWords.length !== "number") {
      throw new PackedStoreValidationError(`${label}.bitmapWords (array-like) is required for bitmap groups`);
    }
    if (group.members !== undefined) {
      throw new PackedStoreValidationError(`${label} bitmap groups must not carry members`);
    }
    const length = requireU32(group.length, `${label}.length`);
    bitmapWordCount += group.bitmapWords.length;
    return {
      featureSetId,
      signatureId,
      encoding: group.encoding,
      start: 0,
      length,
      members: null,
      bitmapWords: group.bitmapWords,
    };
  });

  let featureSetCount = maxFeatureSet + 1;
  if (input.featureSetCount !== undefined) {
    const expected = requireCount(input.featureSetCount, "featureSetCount");
    if (expected <= maxFeatureSet) {
      throw new PackedStoreValidationError(
        `featureSetCount ${expected} does not cover referenced feature-set id ${maxFeatureSet}`
      );
    }
    featureSetCount = expected;
  }
  if (input.featureFacts !== undefined) {
    if (typeof input.featureFacts.length !== "number" || input.featureFacts.length % PACKED_FEATURE_FACTS_PER_SET !== 0) {
      throw new PackedStoreValidationError(
        `featureFacts length must be a multiple of ${PACKED_FEATURE_FACTS_PER_SET}`
      );
    }
    const factsSets = input.featureFacts.length / PACKED_FEATURE_FACTS_PER_SET;
    if (input.featureSetCount !== undefined && factsSets !== featureSetCount) {
      throw new PackedStoreValidationError(
        `featureFacts covers ${factsSets} feature sets of ${PACKED_FEATURE_FACTS_PER_SET} facts but featureSetCount is ${featureSetCount} (stale-stride facts?)`
      );
    }
    featureSetCount = factsSets;
    if (featureSetCount <= maxFeatureSet) {
      throw new PackedStoreValidationError(
        `featureFacts covers ${featureSetCount} feature sets but a group references id ${maxFeatureSet}`
      );
    }
  }
  if (input.featureScoreQ6 !== undefined && input.featureScoreQ6.length !== featureSetCount) {
    throw new PackedStoreValidationError(
      `featureScoreQ6 length ${String(input.featureScoreQ6.length)} does not match feature set count ${featureSetCount}`
    );
  }
  let signatureCount = maxSignature + 1;
  if (input.signatureKeys !== undefined) {
    if (typeof input.signatureKeys.length !== "number" || input.signatureKeys.length % PACKED_SIGNATURE_KEY_WORDS !== 0) {
      throw new PackedStoreValidationError(
        `signatureKeys length must be a multiple of ${PACKED_SIGNATURE_KEY_WORDS}`
      );
    }
    signatureCount = input.signatureKeys.length / PACKED_SIGNATURE_KEY_WORDS;
    if (signatureCount <= maxSignature) {
      throw new PackedStoreValidationError(
        `signatureKeys covers ${signatureCount} signatures but a group references id ${maxSignature}`
      );
    }
  }

  const store = buildCorpusStaticPackedStore({
    documentCount: n,
    groupCount: prepared.length,
    memberCount,
    bitmapWordCount,
    featureSetCount,
    signatureCount,
    maxBytes: input.maxBytes,
  });

  let memberCursor = 0;
  let bitmapCursor = 0;
  for (let gi = 0; gi < prepared.length; gi++) {
    const group = prepared[gi];
    store.groupFeatureSet[gi] = group.featureSetId;
    store.groupSignature[gi] = group.signatureId;
    store.groupEncoding[gi] = group.encoding;
    store.groupLength[gi] = group.length;
    store.groupStart[gi] = group.start;
    if (group.encoding === GROUP_ENCODING_SLICE) {
      store.groupOffset[gi] = memberCursor;
      const members = group.members as ArrayLike<number>;
      for (let i = 0; i < members.length; i++) {
        const ordinal = requireU32(members[i], `groups[${gi}].members[${i}]`);
        if (ordinal >= n) {
          throw new PackedStoreValidationError(`groups[${gi}].members[${i}] ${ordinal} is outside ${n} documents`);
        }
        store.members[memberCursor++] = ordinal;
      }
    } else if (group.encoding === GROUP_ENCODING_BITMAP) {
      store.groupOffset[gi] = bitmapCursor;
      const words = group.bitmapWords as ArrayLike<number>;
      for (let i = 0; i < words.length; i++) {
        store.bitmapPool[bitmapCursor++] = requireU32(words[i], `groups[${gi}].bitmapWords[${i}]`);
      }
    } else {
      store.groupOffset[gi] = 0;
    }
  }
  if (input.featureFacts !== undefined) {
    for (let i = 0; i < input.featureFacts.length; i++) {
      store.featureFacts[i] = requireI32(input.featureFacts[i], `featureFacts[${i}]`);
    }
  }
  if (input.featureScoreQ6 !== undefined) {
    for (let i = 0; i < input.featureScoreQ6.length; i++) {
      store.featureScoreQ6[i] = requireI32(input.featureScoreQ6[i], `featureScoreQ6[${i}]`);
    }
  }
  if (input.signatureKeys !== undefined) {
    for (let i = 0; i < input.signatureKeys.length; i++) {
      store.signatureKeys[i] = requireU32(input.signatureKeys[i], `signatureKeys[${i}]`);
    }
  }
  return store;
}
