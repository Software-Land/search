/**
 * Packed positional postings equivalence against the retained-Map reference
 * (`buildPositionalIndex`), facade compatibility for existing consumers,
 * lexical-payload construction, deterministic ordinal ordering, and
 * fail-loud overflow/truncation handling.
 */
import { SearchEngine } from "../../dist/index.js";
import { buildIndex } from "../../dist/indexing/indexDocuments.js";
import { buildPositionalIndex, PHRASE_FIELDS } from "../../dist/indexing/positionalIndex.js";
import {
  buildPackedPositionalFromDocuments,
  buildPackedPositionalFromLexicalPayload,
  buildPackedPositionalFromLexicalTerms,
  buildPackedPositionalFromPositionalIndex,
  packedAsPositionalIndex,
  packedBytesPerEntry,
  packedDf,
  packedDocIds,
  packedHasPosition,
  packedPositions,
  prefixSums,
} from "../../dist/indexing/packedPositional.js";
import { PackedStoreOverflowError, PackedStoreValidationError } from "../../dist/indexing/packedStore.js";
import { compileLexicalIndex, parseLexicalIndex } from "../../dist/indexing/lexicalIndex.js";
import { executePhrasePrefixQuery, executePhraseQuery } from "../../dist/retrieval/positionalQueries.js";

const SCHEMA = {
  title: { type: "text", role: "title" },
  summary: { type: "text", role: "summary" },
  body: { type: "text", role: "body" },
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCorpus(n, seed) {
  const rand = mulberry32(seed);
  const words = ["alpha", "beta", "gamma", "delta", "search", "index", "network", "tls", "café", "x"];
  const docs = [];
  for (let i = 0; i < n; i++) {
    const pick = () => words[Math.floor(rand() * words.length)];
    docs.push({
      id: `doc-${String(i).padStart(4, "0")}`,
      title: Array.from({ length: Math.floor(rand() * 6) }, pick).join(" "),
      summary: Array.from({ length: Math.floor(rand() * 4) }, pick).join(" "),
      body: Array.from({ length: Math.floor(rand() * 40) }, pick).join(" "),
    });
  }
  return docs;
}

function assertPackedEqualsMaps(packed, legacy, { summary = true } = {}) {
  expect(packed.documentCount).toBe(legacy.documentCount);
  expect(packed.tokenCount).toBe(legacy.tokenCount);
  for (const field of PHRASE_FIELDS) {
    if (!summary && field === "summary") {
      expect(packed.fields.summary.entryCount).toBe(0);
      continue;
    }
    const legacyTerms = legacy.fields[field].terms;
    expect([...packed.fields[field].terms].sort()).toEqual([...legacyTerms.keys()].sort());
    for (const [term, postings] of legacyTerms) {
      expect(packedDf(packed, field, term)).toBe(postings.byDoc.size);
      // Packed docs are canonical ascending; legacy Map order is insertion order.
      expect([...packedDocIds(packed, field, term)]).toEqual([...postings.byDoc.keys()].sort((a, b) => a - b));
      for (const [doc, positions] of postings.byDoc) {
        expect(packedPositions(packed, field, term, doc)).toEqual(positions);
        for (const position of positions) {
          expect(packedHasPosition(packed, field, term, doc, position)).toBe(true);
        }
        expect(packedHasPosition(packed, field, term, doc, -1)).toBe(false);
      }
      expect(packedPositions(packed, field, term, legacy.documentCount + 5)).toBeUndefined();
    }
    expect(packedPositions(packed, field, "no-such-term", 0)).toBeUndefined();
    expect(packedDf(packed, field, "no-such-term")).toBe(0);
  }
}

describe("packed positional postings", () => {
  const handDocs = [
    { id: "b-doc", title: "alpha beta alpha", summary: "beta gamma", body: "alpha beta alpha beta" },
    { id: "a-doc", title: "beta", summary: "", body: "gamma alpha" },
    { id: "c-doc", title: "", summary: "alpha alpha alpha", body: "" },
  ];

  test("matches legacy Maps on a hand corpus, in sorted-id ordinal order", () => {
    const index = buildIndex(handDocs, SCHEMA, []);
    expect(index.documents.map((d) => d.id)).toEqual(["a-doc", "b-doc", "c-doc"]);
    const packed = index.packedPositional;
    const legacy = buildPositionalIndex(index.documents);
    assertPackedEqualsMaps(packed, legacy);
    // Ordinal 1 is b-doc (sorted order): alpha occurs at title positions 0 and 2.
    expect(packedPositions(packed, "title", "alpha", 1)).toEqual([0, 2]);
    expect(packedPositions(packed, "summary", "alpha", 2)).toEqual([0, 1, 2]);
    // One allocation: every field view shares the buffer.
    for (const field of PHRASE_FIELDS) {
      expect(packed.fields[field].entryDocs.buffer).toBe(packed.buffer);
      expect(packed.fields[field].positions.buffer).toBe(packed.buffer);
      expect(packed.fields[field].termEntryOffset.byteOffset % 8).toBe(0);
    }
    expect(packedBytesPerEntry(packed)).toBeLessThan(40);
  });

  test("matches legacy Maps on seeded random corpora of several sizes", () => {
    for (const [n, seed] of [[0, 1], [1, 2], [50, 3], [400, 4]]) {
      const index = buildIndex(randomCorpus(n, seed), SCHEMA, []);
      assertPackedEqualsMaps(index.packedPositional, buildPositionalIndex(index.documents));
    }
  });

  test("duplicate ids collapse last-wins before packing (sorted-id ordinals)", () => {
    const index = buildIndex(
      [
        { id: "dup", title: "first onlyterm", summary: "", body: "first body" },
        { id: "aaa", title: "other", summary: "", body: "other body" },
        { id: "dup", title: "last title", summary: "", body: "last body onlyterm" },
      ],
      SCHEMA,
      []
    );
    expect(index.documents.map((d) => d.id)).toEqual(["aaa", "dup"]);
    const packed = index.packedPositional;
    expect(packed.documentCount).toBe(2);
    expect(packedPositions(packed, "title", "onlyterm", 1)).toBeUndefined();
    expect(packedPositions(packed, "body", "onlyterm", 1)).toEqual([2]);
    expect(packedPositions(packed, "title", "last", 1)).toEqual([0]);
  });

  test("conversion from retained Maps is equivalent regardless of Map order", () => {
    const index = buildIndex(handDocs, SCHEMA, []);
    const legacy = buildPositionalIndex(index.documents);
    // Reverse a byDoc insertion order to prove the builder canonicalizes.
    const alphaBody = legacy.fields.body.terms.get("alpha").byDoc;
    const reversed = new Map([...alphaBody.entries()].reverse());
    alphaBody.clear();
    for (const [doc, rows] of reversed) alphaBody.set(doc, rows);
    const packed = buildPackedPositionalFromPositionalIndex(legacy);
    assertPackedEqualsMaps(packed, legacy);
  });

  test("builds title/body from a validated lexical payload (summary empty)", () => {
    const docs = randomCorpus(60, 99);
    const artifact = compileLexicalIndex(docs, { schema: SCHEMA, plugins: [] });
    const { payload } = parseLexicalIndex(artifact);
    const packed = buildPackedPositionalFromLexicalPayload(payload);
    const index = buildIndex(docs, SCHEMA, []);
    const legacy = buildPositionalIndex(index.documents);
    // tokenCount excludes summary postings on the lexical path by design.
    expect(packed.tokenCount).toBeLessThanOrEqual(legacy.tokenCount);
    assertPackedEqualsMaps(
      { ...packed, tokenCount: legacy.tokenCount },
      legacy,
      { summary: false }
    );
    let titleEntries = 0;
    for (const postings of legacy.fields.title.terms.values()) titleEntries += postings.byDoc.size;
    expect(packed.fields.title.entryCount).toBe(titleEntries);
    for (const [term, postings] of legacy.fields.body.terms) {
      expect(packedDf(packed, "body", term)).toBe(postings.byDoc.size);
    }
  });

  test("facade serves existing consumer access patterns without retained rows", () => {
    const index = buildIndex(handDocs, SCHEMA, []);
    const facade = packedAsPositionalIndex(index.packedPositional);
    expect(facade.documentCount).toBe(3);
    const alpha = facade.fields.title.terms.get("alpha");
    expect(alpha.byDoc.size).toBe(1);
    expect(alpha.byDoc.get(1)).toEqual([0, 2]);
    expect(alpha.byDoc.get(0)).toBeUndefined();
    expect(alpha.byDoc.has(1)).toBe(true);
    expect([...alpha.byDoc.keys()]).toEqual([1]);
    expect([...facade.fields.body.terms.keys()]).toEqual([...new Set([...facade.fields.body.terms.keys()])].sort());
    expect(facade.fields.title.terms.get("missing")).toBeUndefined();
    expect(facade.fields.title.terms.has("beta")).toBe(true);
    // Rows handed out are copies: mutating one cannot corrupt the store.
    const row = alpha.byDoc.get(1);
    row.push(999);
    expect(alpha.byDoc.get(1)).toEqual([0, 2]);
  });

  test("engine phrase execution and search run on the packed-backed index", async () => {
    const schema = SCHEMA;
    const engine = SearchEngine.create({ schema, retriever: "full-scan" });
    await engine.index([
      { id: "title", title: "alpha beta gamma", summary: "", body: "other" },
      { id: "split", title: "alpha gamma", summary: "beta", body: "alpha elsewhere beta gamma" },
    ]);
    const phrase = executePhraseQuery({ kind: "phrase", tokens: ["alpha", "beta"] }, engine._index);
    expect(phrase.map((h) => h.document.id)).toEqual(["title"]);
    const prefix = executePhrasePrefixQuery(
      { kind: "phrase-prefix", preceding: ["alpha"], prefix: "bet" },
      engine._index
    );
    // Only the title doc has "beta" immediately after "alpha".
    expect(prefix.map((h) => h.document.id)).toEqual(["title"]);
    expect(engine.search("alpha beta", { limit: 5 }).map((r) => r.id)).toEqual(
      engine.search("alpha beta", { limit: 5 }).map((r) => r.id)
    );
    expect(engine._index.packedPositional).toBeTruthy();
    expect(engine._index.packedPositional.buffer).toBeInstanceOf(ArrayBuffer);
  });

  test("fails loud on allocation limits and malformed lexical postings", () => {
    const index = buildIndex(handDocs, SCHEMA, []);
    expect(() => buildPackedPositionalFromDocuments(index.documents, { maxBytes: 8 })).toThrow(
      PackedStoreOverflowError
    );
    // Full position coverage: title doc0 pos0/1 + doc1 pos0 via "alpha";
    // body doc0/doc1 pos0/1 via "beta".
    const base = {
      documentCount: 2,
      titleLengths: [2, 1],
      bodyLengths: [2, 2],
      terms: [
        { term: "alpha", title: [0, 2, 0, 1, 1, 1, 0], body: [] },
        { term: "beta", title: [], body: [0, 2, 0, 1, 1, 2, 0, 1] },
      ],
    };
    expect(buildPackedPositionalFromLexicalTerms(base).entryCount).toBe(4);
    const truncated = { ...base, terms: [{ term: "alpha", title: [0, 2, 0], body: [] }] };
    expect(() => buildPackedPositionalFromLexicalTerms(truncated)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
    const outOfOrder = { ...base, terms: [{ term: "alpha", title: [1, 1, 0, 0, 1, 0], body: [] }] };
    expect(() => buildPackedPositionalFromLexicalTerms(outOfOrder)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
    const badPosition = { ...base, terms: [{ term: "alpha", title: [0, 1, 5], body: [] }] };
    expect(() => buildPackedPositionalFromLexicalTerms(badPosition)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
    const unsortedTerms = {
      ...base,
      terms: [
        { term: "beta", title: [], body: [] },
        { term: "alpha", title: [], body: [] },
      ],
    };
    expect(() => buildPackedPositionalFromLexicalTerms(unsortedTerms)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
    expect(() =>
      buildPackedPositionalFromLexicalPayload({ documents: [["a", 1, 1]], terms: [] })
    ).toThrow(expect.objectContaining({ name: "ArtifactValidationError" }));
  });

  test("lexical builder fails loud on overlap, coverage gaps, phantom terms, duplicate ids", () => {
    // Cross-term overlap: "alpha" and "beta" both claim title doc0 position 0.
    const overlap = {
      documentCount: 2,
      titleLengths: [2, 1],
      bodyLengths: [2, 2],
      terms: [
        { term: "alpha", title: [0, 2, 0, 1, 1, 1, 0], body: [] },
        { term: "beta", title: [0, 1, 0], body: [0, 2, 0, 1, 1, 2, 0, 1] },
      ],
    };
    expect(() => buildPackedPositionalFromLexicalTerms(overlap)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
    // Coverage gap: title doc0 position 1 claimed by no term.
    const gap = {
      documentCount: 2,
      titleLengths: [2, 1],
      bodyLengths: [2, 2],
      terms: [
        { term: "alpha", title: [0, 1, 0, 1, 1, 0], body: [] },
        { term: "beta", title: [], body: [0, 2, 0, 1, 1, 2, 0, 1] },
      ],
    };
    expect(() => buildPackedPositionalFromLexicalTerms(gap)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
    // Phantom term: "bodyonly" has df 0 in title and must be absent from
    // the title field entirely (previously packed as an empty row).
    const phantom = buildPackedPositionalFromLexicalTerms({
      documentCount: 2,
      titleLengths: [2, 1],
      bodyLengths: [2, 2],
      terms: [
        { term: "alpha", title: [0, 2, 0, 1, 1, 1, 0], body: [] },
        { term: "bodyonly", title: [], body: [0, 2, 0, 1, 1, 2, 0, 1] },
      ],
    });
    expect(phantom.fields.title.termIndex.has("bodyonly")).toBe(false);
    expect(phantom.fields.title.termIndex.has("alpha")).toBe(true);
    expect(packedDf(phantom, "body", "bodyonly")).toBe(2);
    // Payload adapter: duplicate / unsorted document ids fail loud.
    const dupIds =
      () =>
        buildPackedPositionalFromLexicalPayload({
          documents: [
            ["a", 0, 0, 0x8d9f9f5a, 0, 0, 0],
            ["a", 0, 0, 0x8d9f9f5a, 0, 0, 0],
          ],
          terms: [],
        });
    expect(dupIds).toThrow(expect.objectContaining({ name: "ArtifactValidationError" }));
    const unsortedIds = () =>
      buildPackedPositionalFromLexicalPayload({
        documents: [
          ["b", 0, 0, 0x8d9f9f5a, 0, 0, 0],
          ["a", 0, 0, 0x8d9f9f5a, 0, 0, 0],
        ],
        terms: [],
      });
    expect(unsortedIds).toThrow(expect.objectContaining({ name: "ArtifactValidationError" }));
    expect(() =>
      buildPackedPositionalFromLexicalTerms({
        documentCount: 1,
        titleLengths: [-1],
        bodyLengths: [0],
        terms: [],
      })
    ).toThrow(expect.objectContaining({ name: "ArtifactValidationError" }));
  });

  test("FromMaps conversion range-checks docs and positions fail-loud", () => {
    const make = (row) => ({
      fields: {
        title: { terms: new Map([["alpha", { byDoc: new Map([[0, row]]) }]]) },
        body: { terms: new Map() },
        summary: { terms: new Map() },
      },
    });
    expect(() => buildPackedPositionalFromPositionalIndex(make([0]), { documentCount: 1 })).not.toThrow();
    expect(() => buildPackedPositionalFromPositionalIndex(make([-1]), { documentCount: 1 })).toThrow(
      PackedStoreValidationError
    );
    expect(() => buildPackedPositionalFromPositionalIndex(make([1.5]), { documentCount: 1 })).toThrow(
      PackedStoreValidationError
    );
    expect(() => buildPackedPositionalFromPositionalIndex(make([4294967296]), { documentCount: 1 })).toThrow(
      PackedStoreValidationError
    );
    const badDoc = {
      fields: {
        title: { terms: new Map([["alpha", { byDoc: new Map([[-1, [0]]]) }]]) },
        body: { terms: new Map() },
        summary: { terms: new Map() },
      },
    };
    expect(() => buildPackedPositionalFromPositionalIndex(badDoc, { documentCount: 1 })).toThrow(
      PackedStoreValidationError
    );
    const missing = {
      fields: {
        title: { terms: new Map([["alpha", {}]]) },
        body: { terms: new Map() },
        summary: { terms: new Map() },
      },
    };
    expect(() => buildPackedPositionalFromPositionalIndex(missing, { documentCount: 1 })).toThrow(
      PackedStoreValidationError
    );
  });

  test("prefixSums checks overflow before storing into Uint32 (no wrap-before-check)", () => {
    expect([...prefixSums([])]).toEqual([0]);
    expect([...prefixSums([3, 4, 0])]).toEqual([0, 3, 7, 7]);
    expect(prefixSums([4294967295])[1]).toBe(4294967295);
    // 2^32 would wrap to 0 in a Uint32Array store; must throw instead.
    expect(() => prefixSums([4294967295, 1])).toThrow(PackedStoreOverflowError);
    expect(() => prefixSums([4294967295, 2])).toThrow(PackedStoreOverflowError);
    expect(() => prefixSums([-1])).toThrow(PackedStoreOverflowError);
    expect(() => prefixSums([1.5])).toThrow(PackedStoreOverflowError);
  });

  test("empty corpus packs to one empty allocation", () => {
    const packed = buildPackedPositionalFromDocuments([], {});
    expect(packed.documentCount).toBe(0);
    expect(packed.entryCount).toBe(0);
    expect(packed.positionCount).toBe(0);
    expect(packed.buffer.byteLength).toBe(packed.byteLength);
    expect(packedPositions(packed, "title", "alpha", 0)).toBeUndefined();
  });
});
