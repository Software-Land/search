/**
 * Workstream K SearchEngine wiring unit checks: option validation,
 * untouched fallback shapes (full-scan, detailed/explain), index-time
 * group structures (ordinal map, packed store, aligned summaries build).
 */
import { SearchEngine } from "../dist/index.js";
import { PACKED_FEATURE_FACTS_PER_SET } from "../dist/indexing/packedStore.js";
import { EVIDENCE_FACT_COUNT } from "../dist/groups/types.js";

const DOCS = [
  { id: "a", title: "search index guide", body: "searching indexes and retrieval" },
  { id: "b", title: "network protocols", body: "transport layer security" },
  { id: "c", title: "tls handbook", body: "transport layer security records" },
];

describe("groupRanking wiring", () => {
  test("option validation: unknown keys and non-booleans throw", () => {
    expect(() => SearchEngine.create({ groupRanking: { nope: true } })).toThrow(/groupRanking/);
    expect(() => SearchEngine.create({ groupRanking: { wasm: "yes" } })).toThrow(/boolean/);
    expect(() => SearchEngine.create({ groupRanking: 3 })).toThrow(/plain object/);
    expect(() => SearchEngine.create({ groupRanking: { certified: true } })).not.toThrow();
  });

  test("index builds ordinal map + corpus-static packed store (27-fact stride)", async () => {
    const engine = SearchEngine.create({});
    await engine.index(DOCS);
    expect(engine._groupOrdinalById?.get("a")).toBe(0);
    expect(engine._groupOrdinalById?.get("c")).toBe(2);
    expect(engine._groupPackedStore?.documentCount).toBe(DOCS.length);
    expect(engine._groupPackedStore?.featureFacts.length).toBe(0);
    expect(PACKED_FEATURE_FACTS_PER_SET).toBe(EVIDENCE_FACT_COUNT);
    expect(engine._groupAlignedIndex).toBeNull();
  });

  test("alignedSummaries flag builds summaries at index (skipping still off)", async () => {
    const engine = SearchEngine.create({ groupRanking: { alignedSummaries: true } });
    await engine.index(DOCS);
    expect(engine._groupAlignedIndex).not.toBeNull();
    expect(engine._groupAlignedBuildMs).toBeGreaterThanOrEqual(0);
    const rows = engine.search("search", { limit: 2 });
    expect(rows.length).toBeGreaterThan(0);
    // Summaries built != skipping engaged: group rows still production-equal.
    const offEngine = SearchEngine.create({ groupRanking: { enabled: false } });
    await offEngine.index(DOCS);
    expect(engine.search("search", { limit: 2 }).map((r) => r.id)).toEqual(
      offEngine.search("search", { limit: 2 }).map((r) => r.id)
    );
  });

  test("full-scan and detailed/explain shapes stay on existing paths", async () => {
    const fullScan = SearchEngine.create({ retriever: "full-scan" });
    await fullScan.index(DOCS);
    const fsRows = fullScan.search("search", { limit: 2 });
    const reference = SearchEngine.create({ groupRanking: { enabled: false } });
    await reference.index(DOCS);
    expect(fsRows.map((r) => r.id)).toEqual(reference.search("search", { limit: 2 }).map((r) => r.id));
    expect(fullScan.lastSearchMeta?.groupRanking ?? null).toBeNull();

    const engine = SearchEngine.create({});
    await engine.index(DOCS);
    const detailed = engine.searchDetailed("search", { limit: 2 });
    expect(detailed.results.length).toBeGreaterThan(0);
    expect(engine.lastSearchMeta?.groupRanking ?? null).toBeNull();
    engine.search("search", { limit: 2, explain: true });
    expect(engine.lastSearchMeta?.groupRanking ?? null).toBeNull();
  });
});
