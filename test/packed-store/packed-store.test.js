/**
 * Corpus-static single-allocation layout (§5.1): carved offsets, one shared
 * buffer, group/member/bitmap fills, and explicit overflow/validation
 * failures with no silent growth.
 */
import {
  CORPUS_STATIC_SECTION_ORDER,
  DEFAULT_MAX_PACKED_BYTES,
  GROUP_ENCODING_BITMAP,
  GROUP_ENCODING_RANGE,
  GROUP_ENCODING_SLICE,
  PACKED_FEATURE_FACTS_PER_SET,
  PACKED_FEATURE_FACTS_PER_SET_V1,
  PACKED_FEATURE_FACT_MAX,
  PACKED_FEATURE_FACT_MIN,
  PACKED_FX10000_UNIT_MAX,
  PackedStoreOverflowError,
  PackedStoreValidationError,
  buildCorpusStaticPackedStore,
  buildCorpusStaticPackedStoreFromGroups,
  carvePackedStore,
  computePackedStoreLayout,
  corpusStaticSections,
  validatePackedFeatureFact,
} from "../../dist/indexing/packedStore.js";

describe("packed store carving", () => {
  test("sections are 8-byte aligned, ordered, disjoint, and share one buffer", () => {
    const store = buildCorpusStaticPackedStore({
      documentCount: 10,
      groupCount: 3,
      memberCount: 5,
      bitmapWordCount: 2,
      featureSetCount: 2,
      signatureCount: 2,
    });
    const laid = CORPUS_STATIC_SECTION_ORDER.map((name) => store.sections[name]);
    expect(laid.map((s) => s.name)).toEqual([...CORPUS_STATIC_SECTION_ORDER]);
    let cursor = 0;
    for (const section of laid) {
      expect(section.byteOffset % 8).toBe(0);
      expect(section.byteOffset).toBeGreaterThanOrEqual(cursor);
      cursor = section.byteOffset + section.byteLength;
    }
    expect(store.byteLength).toBe(cursor);
    expect(store.buffer.byteLength).toBe(store.byteLength);
    for (const view of [
      store.stampByOrdinal,
      store.slotByOrdinal,
      store.groupEncoding,
      store.members,
      store.bitmapPool,
      store.featureFacts,
      store.signatureKeys,
    ]) {
      expect(view.buffer).toBe(store.buffer);
    }
    expect(store.stampByOrdinal.length).toBe(10);
    expect(store.slotByOrdinal.length).toBe(10);
    expect(store.featureFacts.length).toBe(2 * 27);
    expect(store.signatureKeys.length).toBe(2 * 4);
    expect(corpusStaticSections({
      documentCount: 10, groupCount: 3, memberCount: 5, bitmapWordCount: 2, featureSetCount: 2, signatureCount: 2,
    }).map((s) => s.name)).toEqual([...CORPUS_STATIC_SECTION_ORDER]);
  });

  test("generic carve rejects duplicate names, bad kinds, and wrong-kind views", () => {
    expect(() => carvePackedStore([{ name: "a", kind: "u32", count: 1 }, { name: "a", kind: "u32", count: 1 }])).toThrow(
      PackedStoreValidationError
    );
    expect(() => carvePackedStore([{ name: "a", kind: "f64", count: 1 }])).toThrow(PackedStoreValidationError);
    expect(() => carvePackedStore([{ name: "a", kind: "u32", count: -1 }])).toThrow(PackedStoreValidationError);
    expect(() => carvePackedStore([{ name: "a", kind: "u32", count: 1.5 }])).toThrow(PackedStoreValidationError);
    const store = carvePackedStore([{ name: "a", kind: "u32", count: 2 }]);
    expect([...store.u32("a")]).toEqual([0, 0]);
    expect(() => store.i32("a")).toThrow(PackedStoreValidationError);
    expect(() => store.u32("missing")).toThrow(PackedStoreValidationError);
  });

  test("generic carve rejects duplicate __proto__ sections without pollution", () => {
    // "__proto__" must be an own property in the layout record (null-proto):
    // a plain {} would swallow the assignment into the prototype chain and
    // silently bypass the duplicate-name check.
    expect(() =>
      computePackedStoreLayout([
        { name: "__proto__", kind: "u32", count: 1 },
        { name: "__proto__", kind: "u32", count: 1 },
      ])
    ).toThrow(PackedStoreValidationError);
    expect(() =>
      carvePackedStore([
        { name: "__proto__", kind: "u32", count: 1 },
        { name: "__proto__", kind: "u32", count: 1 },
      ])
    ).toThrow(PackedStoreValidationError);
    const store = carvePackedStore([{ name: "__proto__", kind: "u32", count: 2 }]);
    expect([...store.u32("__proto__")]).toEqual([0, 0]);
    expect(Object.prototype.hasOwnProperty.call(store.sections, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect({}.polluted).toBeUndefined();
  });

  test("allocation limits fail loud before allocating (compute + carve)", () => {
    const sections = [{ name: "big", kind: "u32", count: 1000 }];
    expect(() => computePackedStoreLayout(sections, { maxBytes: 100 })).toThrow(PackedStoreOverflowError);
    expect(() => carvePackedStore(sections, { maxBytes: 100 })).toThrow(
      expect.objectContaining({ requestedBytes: 4000, limitBytes: 100, section: "big" })
    );
    expect(DEFAULT_MAX_PACKED_BYTES).toBe(1073741824);
    expect(() =>
      buildCorpusStaticPackedStore({
        documentCount: 10, groupCount: 1, memberCount: 0, bitmapWordCount: 0, featureSetCount: 0, signatureCount: 0, maxBytes: 16,
      })
    ).toThrow(PackedStoreOverflowError);
    expect(() => carvePackedStore(sections, { maxBytes: 0 })).toThrow(PackedStoreValidationError);
    expect(() => carvePackedStore(sections, { maxBytes: -5 })).toThrow(PackedStoreValidationError);
  });

  test("zero counts carve a valid empty store", () => {
    const store = buildCorpusStaticPackedStore({
      documentCount: 0, groupCount: 0, memberCount: 0, bitmapWordCount: 0, featureSetCount: 0, signatureCount: 0,
    });
    expect(store.byteLength).toBe(0);
    expect(store.stampByOrdinal.length).toBe(0);
    expect(store.groupEncoding.length).toBe(0);
  });
});

describe("corpus-static groups fill", () => {
  test("range/slice/bitmap groups write tables, members, and bitmap pool", () => {
    const store = buildCorpusStaticPackedStoreFromGroups({
      documentCount: 10,
      groups: [
        { featureSetId: 0, signatureId: 0, encoding: GROUP_ENCODING_RANGE, start: 2, length: 3 },
        { featureSetId: 1, signatureId: 0, encoding: GROUP_ENCODING_SLICE, members: [0, 5, 9] },
        { featureSetId: 1, signatureId: 1, encoding: GROUP_ENCODING_BITMAP, length: 2, bitmapWords: [0b101, 0x80000000] },
        { featureSetId: 0, signatureId: 1, encoding: GROUP_ENCODING_SLICE, members: [7] },
      ],
      featureFacts: new Int32Array(2 * 27).fill(7),
      featureScoreQ6: [125, -3],
      signatureKeys: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    expect(store.groupCount).toBe(4);
    expect(store.memberCount).toBe(4);
    expect(store.bitmapWordCount).toBe(2);
    expect(store.featureSetCount).toBe(2);
    expect(store.signatureCount).toBe(2);
    expect([...store.groupFeatureSet]).toEqual([0, 1, 1, 0]);
    expect([...store.groupSignature]).toEqual([0, 0, 1, 1]);
    expect([...store.groupEncoding]).toEqual([0, 1, 2, 1]);
    expect([...store.groupStart]).toEqual([2, 0, 0, 0]);
    expect([...store.groupLength]).toEqual([3, 3, 2, 1]);
    expect([...store.groupOffset]).toEqual([0, 0, 0, 3]);
    expect([...store.members]).toEqual([0, 5, 9, 7]);
    expect([...store.bitmapPool]).toEqual([0b101, 0x80000000]);
    expect([...store.featureScoreQ6]).toEqual([125, -3]);
    expect([...store.featureFacts].every((v) => v === 7)).toBe(true);
    expect([...store.signatureKeys]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Stamp/slot columns are caller-owned scratch, zero-initialized.
    expect([...store.stampByOrdinal]).toEqual(new Array(10).fill(0));
    expect([...store.slotByOrdinal]).toEqual(new Array(10).fill(0));
  });

  test("ids derive counts when evidence arrays are omitted", () => {
    const store = buildCorpusStaticPackedStoreFromGroups({
      documentCount: 4,
      groups: [{ featureSetId: 3, signatureId: 2, encoding: GROUP_ENCODING_RANGE, start: 0, length: 4 }],
    });
    expect(store.featureSetCount).toBe(4);
    expect(store.signatureCount).toBe(3);
    expect(store.featureFacts.length).toBe(4 * 27);
    expect(store.signatureKeys.length).toBe(3 * 4);
  });

  test("out-of-range and inconsistent group inputs fail loud", () => {
    const n = 5;
    const slice = (members) => ({ featureSetId: 0, signatureId: 0, encoding: GROUP_ENCODING_SLICE, members });
    expect(() => buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [slice([5])] })).toThrow(PackedStoreValidationError);
    expect(() => buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [slice([-1])] })).toThrow(PackedStoreValidationError);
    expect(() => buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [{ ...slice([1]), length: 2 }] })).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: n,
        groups: [{ featureSetId: 0, signatureId: 0, encoding: GROUP_ENCODING_RANGE, start: 4, length: 2 }],
      })
    ).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: n,
        groups: [{ featureSetId: 0, signatureId: 0, encoding: GROUP_ENCODING_BITMAP, length: 1, bitmapWords: [4294967296] }],
      })
    ).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: n,
        groups: [{ featureSetId: 0, signatureId: 0, encoding: 9 }],
      })
    ).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [slice([1])], featureFacts: [1, 2, 3] })
    ).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [slice([1])], featureScoreQ6: [1, 2] })
    ).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [slice([1])], signatureKeys: [1, 2] })
    ).toThrow(PackedStoreValidationError);
    expect(() => buildCorpusStaticPackedStoreFromGroups({ documentCount: -1, groups: [] })).toThrow(PackedStoreValidationError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({ documentCount: n, groups: [slice([1])], maxBytes: 8 })
    ).toThrow(PackedStoreOverflowError);
  });
});

describe("feature-fact width reconciliation (PR #4 27-fact fx10000)", () => {
  const slice = (members) => ({ featureSetId: 0, signatureId: 0, encoding: GROUP_ENCODING_SLICE, members });

  test("width tracks the evolved 27-fact tuple; v1 18 retained only as legacy marker", () => {
    expect(PACKED_FEATURE_FACTS_PER_SET).toBe(27);
    expect(PACKED_FEATURE_FACTS_PER_SET_V1).toBe(18);
    expect(PACKED_FX10000_UNIT_MAX).toBe(10000);
    expect(PACKED_FEATURE_FACT_MIN).toBe(-2147483648);
    expect(PACKED_FEATURE_FACT_MAX).toBe(2147483647);
    const sections = corpusStaticSections({
      documentCount: 0, groupCount: 0, memberCount: 0, bitmapWordCount: 0, featureSetCount: 3, signatureCount: 0,
    });
    expect(sections.find((s) => s.name === "featureFacts").count).toBe(3 * 27);
  });

  test("stale 18-stride facts are caught at integration", () => {
    // One historical v1 tuple (18 facts) is not a multiple of the 27 stride.
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: 5, groups: [slice([1])], featureFacts: new Array(18).fill(0),
      })
    ).toThrow(PackedStoreValidationError);
    // 54 facts is ambiguous (3×18 = 2×27): without an expected count it
    // derives 2 sets, but an explicit featureSetCount exposes the mismatch.
    const ambiguous = new Array(54).fill(0);
    const derived = buildCorpusStaticPackedStoreFromGroups({
      documentCount: 5, groups: [slice([1])], featureFacts: ambiguous,
    });
    expect(derived.featureSetCount).toBe(2);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: 5, groups: [slice([1])], featureFacts: ambiguous, featureSetCount: 3,
      })
    ).toThrow(PackedStoreValidationError);
    // Correct 27-stride pairing succeeds.
    const ok = buildCorpusStaticPackedStoreFromGroups({
      documentCount: 5, groups: [slice([1])], featureFacts: new Array(81).fill(10000), featureSetCount: 3,
    });
    expect(ok.featureSetCount).toBe(3);
    expect(ok.featureFacts.length).toBe(81);
  });

  test("fx10000 and count facts fit i32 with headroom; overflow fails loud (no wrap)", () => {
    expect(validatePackedFeatureFact(0)).toBe(0);
    expect(validatePackedFeatureFact(10000, "coverage")).toBe(10000);
    expect(validatePackedFeatureFact(PACKED_FEATURE_FACT_MAX)).toBe(2147483647);
    expect(validatePackedFeatureFact(PACKED_FEATURE_FACT_MIN)).toBe(-2147483648);
    expect(validatePackedFeatureFact(-1, "directBodyOccurrenceCount")).toBe(-1);
    expect(() => validatePackedFeatureFact(2147483648)).toThrow(PackedStoreValidationError);
    expect(() => validatePackedFeatureFact(-2147483649)).toThrow(PackedStoreValidationError);
    expect(() => validatePackedFeatureFact(1.5)).toThrow(PackedStoreValidationError);
    const overflowFacts = new Array(27).fill(0);
    overflowFacts[23] = 2147483648; // retrievalScore fx10000 overflow
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: 5, groups: [slice([1])], featureFacts: overflowFacts,
      })
    ).toThrow(PackedStoreValidationError);
  });

  test("oversized feature-set counts overflow at layout time, before allocation", () => {
    // 40M sets × 27 facts × 4 B = 4.32 GB of facts alone — over the 1 GiB cap.
    expect(() =>
      computePackedStoreLayout(
        corpusStaticSections({
          documentCount: 0, groupCount: 0, memberCount: 0, bitmapWordCount: 0,
          featureSetCount: 40000000, signatureCount: 0,
        })
      )
    ).toThrow(PackedStoreOverflowError);
    expect(() =>
      buildCorpusStaticPackedStoreFromGroups({
        documentCount: 5, groups: [slice([1])], featureSetCount: 40000000,
      })
    ).toThrow(PackedStoreOverflowError);
  });
});
