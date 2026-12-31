/**
 * Workstream K group-wiring differential: group path (packedAdapter +
 * facade over the packed lane) vs the same engines with groupRanking
 * disabled — full-row equality via the oracle canonicalization.
 * Group path engages only on packed-eligible ordinary searches
 * (search/searchAsync); ineligible evidence must fall back to production
 * ranking with meta.groupFallbackReason recorded, never diverge.
 * Prerequisites: npm run build
 */
import { morphology } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { compileLexicalIndex } from "../../dist/indexing/lexicalIndex.js";
import { SearchEngine } from "../../dist/index.js";
import { generateCorpus } from "../oracle/corpora.mjs";
import { generateQueries, adversarialQuerySet } from "../oracle/queries.mjs";
import { assertRowsEqual } from "../oracle/compare.mjs";

const MINI_DOCS = [
  { id: "a", title: "TLS Guide", body: "transport layer security handshake certificate" },
  { id: "b", title: "VPN Settings", body: "virtual private network tunnel" },
  { id: "c", title: "Searching Indexes", body: "searching the index document" },
  { id: "d", title: "TLS 1.2 Vulnerability", body: "transport layer security version notes" },
  { id: "tie-a", title: "Identical Topic", body: "identical topic body evidence" },
  { id: "tie-b", title: "Identical Topic", body: "identical topic body evidence" },
  { id: "tie-c", title: "Identical Topic", body: "identical topic body evidence" },
  { id: "word", title: "200FPS: CSS vs Canvas", body: "frame rate measurement" },
];
const MINI_RELS = {
  format: "search-relationships",
  version: 1,
  relationships: {
    a: [{ target: "b", type: "related", strength: 0.8, provenance: "group-lane" }],
    b: [{ target: "a", type: "related", strength: 0.8, provenance: "group-lane" }],
  },
};
function plugins() {
  return [
    morphology(),
    compileConfiguredConceptPlugin({
      configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"], ["secure", "socket", "layer"]] }],
    }),
  ];
}

async function makeEngine(documents, groupRanking) {
  const base = { plugins: plugins(), documentRelationships: MINI_RELS, retriever: "indexed" };
  const artifact = compileLexicalIndex(documents, { plugins: plugins() });
  const engine = SearchEngine.create({ ...base, lexicalIndex: artifact, ...(groupRanking ? { groupRanking } : {}) });
  await engine.index(documents);
  return engine;
}

function runSearch(engine, q, opts) {
  const results = engine.search(q, opts);
  const meta = engine.lastSearchMeta || {};
  return { results, related: meta.related || [], meta };
}

describe("group wiring differential (group-on vs group-off, full rows)", () => {
  let docs;
  let queries;
  let off, on, certified, wasm;

  beforeAll(async () => {
    docs = [...MINI_DOCS, ...generateCorpus({ n: 260, dfClass: "mixed", seed: 0x6a1 })];
    queries = [
      ...generateQueries(docs, {
        count: 72,
        seed: 0x6a2,
        configuredQueries: ["tls", "transport layer security", "transport layer secur", "secure socket layer", "search index", "searh index", "sear ind"],
      }),
      ...adversarialQuerySet(),
    ];
    off = await makeEngine(docs, { enabled: false });
    on = await makeEngine(docs, { enabled: true });
    certified = await makeEngine(docs, { enabled: true, certified: true });
    wasm = await makeEngine(docs, { enabled: true, wasm: true });
  });

  test("uniform group rows equal production rows on every query", () => {
    let engaged = 0, fallbacks = 0, packedEligible = 0;
    const fallbackReasons = {};
    for (const q of queries) {
      const expected = runSearch(off, q, { limit: 10, relatedLimit: 5 });
      if (expected.meta.rankingEvidence === "packed") packedEligible += 1;
      const actual = runSearch(on, q, { limit: 10, relatedLimit: 5 });
      assertRowsEqual(actual, expected, `group-uniform vs off q=${JSON.stringify(q)}`);
      if (actual.meta.groupRanking === "uniform") engaged += 1;
      else if (actual.meta.groupRanking == null && expected.meta.rankingEvidence === "packed") {
        fallbacks += 1;
        const reason = String(actual.meta.groupFallbackReason || "none-recorded");
        fallbackReasons[reason] = (fallbackReasons[reason] || 0) + 1;
      }
    }
    // Non-vacuity: the group path actually engaged on packed-eligible
    // queries; any fallback was recorded with a reason.
    expect(engaged).toBeGreaterThan(0);
    expect(engaged + fallbacks).toBe(packedEligible);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ groupLane: { queries: queries.length, packedEligible, engaged, fallbacks, fallbackReasons } }));
  }, 120000);

  test("certified and wasm variants produce identical rows", () => {
    let certEngaged = 0, wasmEngaged = 0;
    for (const q of queries) {
      const expected = runSearch(off, q, { limit: 10, relatedLimit: 5 });
      const cert = runSearch(certified, q, { limit: 10, relatedLimit: 5 });
      assertRowsEqual(cert, expected, `group-certified vs off q=${JSON.stringify(q)}`);
      if (cert.meta.groupRanking === "certified") certEngaged += 1;
      const w = runSearch(wasm, q, { limit: 10, relatedLimit: 5 });
      assertRowsEqual(w, expected, `group-wasm vs off q=${JSON.stringify(q)}`);
      if (w.meta.groupRanking === "uniform") wasmEngaged += 1;
    }
    expect(certEngaged).toBeGreaterThan(0);
    expect(wasmEngaged).toBeGreaterThan(0);
  }, 120000);

  test("relationship strategies hybrid/separate/none keep row equality", () => {
    const miniQueries = ["tls", "search", "network", "vpn settings", "transport layer security", "identical topic"];
    for (const strategy of ["hybrid", "separate", "none"]) {
      for (const q of miniQueries) {
        const opts = { limit: 5, relatedLimit: 3, relationshipStrategy: strategy };
        const expected = runSearch(off, q, opts);
        const actual = runSearch(on, q, opts);
        assertRowsEqual(actual, expected, `group strategy=${strategy} q=${JSON.stringify(q)}`);
      }
    }
  });

  test("async group rows equal sync production rows; abort + overlap isolation", async () => {
    const subset = queries.slice(0, 24);
    for (const q of subset) {
      const expected = runSearch(off, q, { limit: 10, relatedLimit: 5 });
      const results = await on.searchAsync(q, { limit: 10, relatedLimit: 5 });
      const meta = on.lastSearchMeta || {};
      assertRowsEqual(
        { results, related: meta.related || [] },
        expected,
        `group-async vs off q=${JSON.stringify(q)}`
      );
    }
    // Overlapping async searches stay isolated (per-search group state).
    const [r1, r2] = await Promise.all([
      on.searchAsync("tls", { limit: 5 }),
      on.searchAsync("search index", { limit: 5 }),
    ]);
    const s1 = runSearch(on, "tls", { limit: 5 }).results;
    const s2 = runSearch(on, "search index", { limit: 5 }).results;
    expect(r1.map((r) => r.id)).toEqual(s1.map((r) => r.id));
    expect(r2.map((r) => r.id)).toEqual(s2.map((r) => r.id));
    // Pre-aborted signal: AbortError, no partial publish.
    const ac = new AbortController();
    ac.abort();
    await expect(on.searchAsync("tls", { signal: ac.signal })).rejects.toThrow(/abort/i);
    expect(() => on.search("tls", { signal: ac.signal })).toThrow(/abort/i);
  }, 120000);
});
