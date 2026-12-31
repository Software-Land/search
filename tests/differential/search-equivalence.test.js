/**
 * Public-row lane differential (acceptance gate for later workstreams).
 *
 * Lanes: baseline-default vs fullscan-ref vs compiled-exhaustive vs
 * compiled-packed vs adaptive — see tests/oracle/engines.mjs.
 * Frozen expectations are read-only: Software.Land oracle JSON is never
 * regenerated or edited here; the existing frozen-first-result helper
 * remains the single source of frozen truth.
 *
 * Prerequisites: npm run build && npm run build:oracles
 * Run: node tests/differential/run.mjs search  (or plain jest on this file)
 */
import { SearchEngine, morphology } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { FROZEN_FIRST_RESULT_CONTRACT, summarizeFrozenFirstResults } from "../../test/helpers/frozen-first-result.js";
import {
  createLaneEngines,
  differentialAcrossLanes,
  differentialAgainstGroup,
  createGroupSearchAdapter,
  runLane,
  LANES,
} from "../oracle/engines.mjs";
import { SCHEMA, generateCorpus, assertDfClass, loadSoftwareLand, DF_CLASSES } from "../oracle/corpora.mjs";
import { generateQueries, adversarialQuerySet } from "../oracle/queries.mjs";
import { assertRowsEqual, canonicalRows } from "../oracle/compare.mjs";
import { permuted } from "../oracle/rng.mjs";
import { LIMIT_SWEEP, STRATEGY_SWEEP } from "../oracle/adversarial.mjs";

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
    a: [{ target: "b", type: "related", strength: 0.8, provenance: "oracle-mini" }],
    b: [{ target: "a", type: "related", strength: 0.8, provenance: "oracle-mini" }],
  },
};
function miniPlugins() {
  return [
    morphology(),
    compileConfiguredConceptPlugin({
      configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"], ["secure", "socket", "layer"]] }],
    }),
  ];
}

describe("mini corpus lane differential", () => {
  let engines;
  const queries = [
    ...generateQueries(MINI_DOCS, {
      count: 48,
      seed: 0x11,
      configuredQueries: ["tls", "transport layer security", "transport layer secur", "secure socket layer", "tl", "tra"],
    }),
    ...adversarialQuerySet(),
  ];

  beforeAll(async () => {
    engines = await createLaneEngines({
      documents: MINI_DOCS,
      plugins: miniPlugins(),
      documentRelationships: MINI_RELS,
    });
  });

  test("all lanes match full-scan reference rows", () => {
    const summary = differentialAcrossLanes(engines, queries, { limit: 10, relatedLimit: 5 });
    expect(summary.checked).toBe(queries.length * (LANES.length - 1));
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleMiniLanes: summary }));
  });

  test("explain rows (features, sources, constraints) match across lanes", () => {
    differentialAcrossLanes(engines, queries.slice(0, 24), { limit: 6, relatedLimit: 3, explain: true }, { explain: true });
  });

  test("relationship strategy sweep matches reference lane", () => {
    for (const strategy of STRATEGY_SWEEP) {
      differentialAcrossLanes(engines, ["tls", "transport layer security", "search", "identical topic"], {
        limit: 8,
        relatedLimit: 4,
        relationshipStrategy: strategy,
      });
    }
  });

  test("sync packed, async packed, and detailed agree", async () => {
    const packed = engines["compiled-packed"];
    for (const q of ["tls", "searching", "identical topic", "transport layer secur"]) {
      const sync = runLane(packed, "compiled-packed", q, { limit: 8, relatedLimit: 3 });
      const detailed = runLane(engines["compiled-exhaustive"], "compiled-exhaustive", q, { limit: 8, relatedLimit: 3 });
      assertRowsEqual(sync, detailed, `packed-sync-vs-detailed ${q}`);
      const asyncRows = await packed.searchAsync(q, { limit: 8, relatedLimit: 3 });
      const asyncOut = { results: asyncRows, related: packed.lastSearchMeta?.related || [] };
      assertRowsEqual(asyncOut, sync, `packed-async-vs-sync ${q}`);
    }
  });

  test("limit sweep has the prefix property on packed and reference lanes", () => {
    for (const lane of ["compiled-packed", "fullscan-ref", "compiled-exhaustive"]) {
      for (const q of ["tls", "topic", "search"]) {
        const full = canonicalRows(runLane(engines[lane], lane, q, { limit: 1000, relatedLimit: 1000 }).results);
        for (const k of LIMIT_SWEEP) {
          if (k > full.length && k !== 0) continue;
          const sliced = canonicalRows(runLane(engines[lane], lane, q, { limit: k, relatedLimit: 1000 }).results);
          expect({ lane, q, k, sliced }).toEqual({ lane, q, k, sliced: full.slice(0, k) });
        }
        const fullRelated = canonicalRows(runLane(engines[lane], lane, q, { limit: 1000, relatedLimit: 1000 }).related);
        for (const k of [0, 1, 2, 5]) {
          const sliced = canonicalRows(runLane(engines[lane], lane, q, { limit: 1000, relatedLimit: k }).related);
          expect({ lane, q, k, sliced }).toEqual({ lane, q, k, sliced: fullRelated.slice(0, k) });
        }
      }
    }
  });

  test("ties break by ascending id at equal score", () => {
    const rows = engines["fullscan-ref"].search("identical topic", { limit: 10 });
    const ties = rows.filter((r) => r.id.startsWith("tie-"));
    expect(ties.map((r) => r.id)).toEqual(["tie-a", "tie-b", "tie-c"]);
    expect(new Set(ties.map((r) => r.score.toFixed(6))).size).toBe(1);
  });

  test("document input permutation does not change rows (unique ids)", async () => {
    const permutedEngines = await createLaneEngines({
      documents: permuted(MINI_DOCS, 0xbeef),
      plugins: miniPlugins(),
      documentRelationships: MINI_RELS,
    });
    for (const q of ["tls", "searching indexes", "identical topic"]) {
      const a = runLane(engines["compiled-packed"], "compiled-packed", q, { limit: 10, explain: true });
      const b = runLane(permutedEngines["compiled-packed"], "compiled-packed", q, { limit: 10, explain: true });
      assertRowsEqual(b, a, `permuted-docs ${q}`, { explain: true });
    }
  });

  test("configured alias order permutation does not change rows or features", async () => {
    const mk = (aliases) =>
      SearchEngine.create({
        schema: SCHEMA,
        plugins: [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases }] })],
        documentRelationships: MINI_RELS,
        retriever: "indexed",
      });
    const e1 = mk([["transport", "layer", "security"], ["secure", "socket", "layer"]]);
    const e2 = mk([["secure", "socket", "layer"], ["transport", "layer", "security"]]);
    await e1.index(MINI_DOCS);
    await e2.index(MINI_DOCS);
    for (const q of ["tls", "transport layer security", "secure socket layer", "transport layer secur"]) {
      assertRowsEqual(
        e2.searchDetailed(q, { limit: 10, explain: true }),
        e1.searchDetailed(q, { limit: 10, explain: true }),
        `alias-permutation ${q}`,
        { explain: true },
      );
    }
  });

  test("adaptive threshold selects branch and stays row-equivalent", async () => {
    expect(engines.adaptive.retriever.stats().active).toBe("full-scan");
    const small = await createLaneEngines({
      documents: MINI_DOCS,
      plugins: miniPlugins(),
      documentRelationships: MINI_RELS,
      adaptiveThreshold: 2,
    });
    expect(small.adaptive.retriever.stats().active).toBe("indexed-lexical");
    differentialAcrossLanes(small, ["tls", "searching", "identical topic"], { limit: 10, relatedLimit: 5 });
  });

  test("group-search plug point: adapter passes, absent engine reports skipped", () => {
    const verdict = differentialAcrossLanes.length >= 0
      ? differentialAgainstGroup({
          groupEngine: createGroupSearchAdapter(engines["compiled-packed"]),
          referenceEngine: engines["fullscan-ref"],
          queries: ["tls", "searching", "identical topic"],
          options: { limit: 10, relatedLimit: 5 },
        })
      : null;
    expect(verdict.status).toBe("passed");
    expect(verdict.checked).toBe(3);
    const skipped = differentialAgainstGroup({ groupEngine: null, referenceEngine: engines["fullscan-ref"], queries: ["tls"] });
    expect(skipped.status).toBe("skipped");
    expect(skipped.checked).toBe(0);
  });
});

describe("generated corpora lane differential by DF class", () => {
  for (const dfClass of DF_CLASSES) {
    test(`${dfClass} corpus (n=180) lanes agree`, async () => {
      const documents = generateCorpus({ n: 180, dfClass, seed: 0xdf00 + dfClass.length });
      expect(assertDfClass(documents, dfClass).n).toBe(180);
      const engines = await createLaneEngines({ documents, plugins: [morphology()] });
      const queries = generateQueries(documents, { count: 56, seed: 0x9e37 });
      expect(queries.length).toBe(56);
      const summary = differentialAcrossLanes(engines, queries, { limit: 10, relatedLimit: 5 });
      expect(summary.checked).toBe(56 * (LANES.length - 1));
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({ oracleDfClass: { dfClass, ...summary } }));
    }, 300_000);
  }
});

describe("Software.Land frozen-corpus lane differential (read-only oracle)", () => {
  let engines;
  let inputs;

  beforeAll(async () => {
    inputs = loadSoftwareLand();
    // Frozen-contract configuration mirrors test/retrieval-mode-equivalence
    // .test.js exactly (raw configured concepts via the direct compiler, no
    // relationshipMap recall plugins). The authored-relevance configuration
    // (compileAuthoredRelevance + relevance-config filtering) is a different
    // blessed setup covered by packed-search-equivalence.test.js; mixing it
    // into this lane set would invalidate the frozen first-result check.
    engines = await createLaneEngines({
      documents: inputs.indexedDocuments,
      schema: inputs.schema,
      plugins: [
        morphology({ lemmas: inputs.lemmas }),
        compileConfiguredConceptPlugin({ configuredConcepts: inputs.rawConfiguredConcepts }),
      ],
      documentRelationships: inputs.relationships,
    });
  }, 300_000);

  test("full-scan lane reproduces the frozen first-result contract", () => {
    expect(summarizeFrozenFirstResults(engines["fullscan-ref"], inputs.oracle)).toEqual(FROZEN_FIRST_RESULT_CONTRACT);
  });

  test("all 215 frozen oracle queries agree across lanes at limit 10", () => {
    const queries = inputs.oracleRows.map((r) => r.query);
    expect(queries).toHaveLength(215);
    const summary = differentialAcrossLanes(engines, queries, { limit: 10, relatedLimit: 5 });
    expect(summary.checked).toBe(215 * (LANES.length - 1));
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleFrozen215: summary }));
  }, 600_000);

  test("deep-limit subset agrees including candidateCount on detailed lanes", () => {
    const queries = ["open", "institute standards", "quality ass", "2", "library", ...inputs.oracleRows.slice(0, 20).map((r) => r.query)];
    const opts = { limit: inputs.indexedDocuments.length, relatedLimit: inputs.indexedDocuments.length };
    differentialAcrossLanes(engines, queries, opts);
    for (const q of queries) {
      const counts = {};
      for (const lane of ["baseline-default", "fullscan-ref", "compiled-exhaustive", "adaptive"]) {
        counts[lane] = runLane(engines[lane], lane, q, opts).meta.candidateCount;
      }
      expect({ q, counts }).toEqual({ q, counts: Object.fromEntries(Object.keys(counts).map((k) => [k, counts["fullscan-ref"]])) });
    }
  }, 600_000);

  test("strict-contract and regression scenario queries agree across lanes", () => {
    expect(inputs.scenarioQueries.length).toBeGreaterThan(0);
    differentialAcrossLanes(engines, inputs.scenarioQueries, { limit: 10, relatedLimit: 5 });
  }, 600_000);
});
