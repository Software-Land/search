/**
 * Lane factories for differential execution.
 *
 * Lanes (all share schema/plugins/relationships unless overridden):
 * - baseline-default: SearchEngine.create({}) shipping defaults
 *   (compiled indexed retriever, hybrid). Served via searchDetailed.
 * - fullscan-ref: retriever "full-scan" + searchDetailed. The slow
 *   per-document reference; no representative selection, no packed path.
 * - compiled-exhaustive: retriever "indexed" WITH a compiled lexical
 *   index artifact, served via searchDetailed. searchDetailed forces
 *   exactDiagnostics, which disables packed fusion, feature-block
 *   pruning, and body block-skip: every compiled posting match is
 *   featured exhaustively. This is the compiled reference oracle.
 * - compiled-packed: same construction as compiled-exhaustive (separate
 *   instance), served via search(). Eligible queries take the fused
 *   ranking-evidence path; ineligible queries fall back to the
 *   FeatureVector path. meta.rankingEvidence / fallbackReason record
 *   which actually ran.
 * - adaptive: retriever "adaptive" with a caller threshold; stats().active
 *   tells which branch ran. Default threshold 1500.
 *
 * Group Search plug point: a future group engine (TS or WASM) must expose
 * search/searchDetailed/searchAsync/searchDetailedAsync over the same
 * SearchEngineOptions. createGroupSearchAdapter wraps any such engine;
 * differentialAgainstGroup returns an explicit "skipped" verdict (never a
 * silent pass) when no group engine is provided.
 */
import { SearchEngine } from "../../dist/index.js";
import { compileLexicalIndex } from "../../dist/indexing/lexicalIndex.js";
import { SCHEMA } from "./corpora.mjs";
import { assertRowsEqual } from "./compare.mjs";

export const LANES = Object.freeze([
  "baseline-default",
  "fullscan-ref",
  "compiled-exhaustive",
  "compiled-packed",
  "adaptive",
]);

export const GROUP_SEARCH_INTERFACE = Object.freeze([
  "search",
  "searchDetailed",
  "searchAsync",
  "searchDetailedAsync",
]);

async function indexedEngine(documents, base) {
  const engine = SearchEngine.create(base);
  await engine.index(documents);
  return engine;
}

export async function createLaneEngines({
  documents,
  schema = SCHEMA,
  plugins = [],
  documentRelationships = null,
  relationshipStrategy = "hybrid",
  adaptiveThreshold = 1500,
  lexicalIndex = undefined,
} = {}) {
  if (!Array.isArray(documents)) throw new Error("createLaneEngines requires a documents array");
  const shared = { schema, plugins, relationshipStrategy };
  if (documentRelationships != null) shared.documentRelationships = documentRelationships;
  const artifact = lexicalIndex !== undefined
    ? lexicalIndex
    : compileLexicalIndex(documents, { schema, plugins });
  const engines = {
    "baseline-default": await indexedEngine(documents, { ...shared }),
    "fullscan-ref": await indexedEngine(documents, { ...shared, retriever: "full-scan" }),
    "compiled-exhaustive": await indexedEngine(documents, { ...shared, lexicalIndex: artifact, retriever: "indexed" }),
    "compiled-packed": await indexedEngine(documents, { ...shared, lexicalIndex: artifact, retriever: "indexed" }),
    adaptive: await indexedEngine(documents, {
      ...shared,
      retriever: "adaptive",
      adaptive: { documentThreshold: adaptiveThreshold },
    }),
  };
  return engines;
}

/** Run one query on one lane; normalize to {results, related, meta}. */
export function runLane(engine, lane, rawQuery, opts = {}) {
  if (lane === "compiled-packed") {
    const results = engine.search(rawQuery, opts);
    const meta = engine.lastSearchMeta || {};
    return {
      results,
      related: meta.related || [],
      meta: {
        candidateCount: meta.candidateCount ?? null,
        rankingEvidence: meta.rankingEvidence ?? null,
        fallbackReason: meta.rankingEvidenceFallbackReason ?? null,
        retriever: meta.retriever ?? null,
      },
    };
  }
  const detailed = engine.searchDetailed(rawQuery, opts);
  return {
    results: detailed.results,
    related: detailed.related,
    meta: {
      candidateCount: detailed.meta?.candidateCount ?? null,
      rankingEvidence: detailed.meta?.rankingEvidence ?? null,
      fallbackReason: detailed.meta?.rankingEvidenceFallbackReason ?? null,
      retriever: detailed.meta?.retriever ?? null,
    },
  };
}

export async function runLaneAsync(engine, lane, rawQuery, opts = {}) {
  if (lane === "compiled-packed") {
    const results = await engine.searchAsync(rawQuery, opts);
    const meta = engine.lastSearchMeta || {};
    return {
      results,
      related: meta.related || [],
      meta: {
        candidateCount: meta.candidateCount ?? null,
        rankingEvidence: meta.rankingEvidence ?? null,
        fallbackReason: meta.rankingEvidenceFallbackReason ?? null,
        retriever: meta.retriever ?? null,
      },
    };
  }
  const detailed = await engine.searchDetailedAsync(rawQuery, opts);
  return {
    results: detailed.results,
    related: detailed.related,
    meta: {
      candidateCount: detailed.meta?.candidateCount ?? null,
      rankingEvidence: detailed.meta?.rankingEvidence ?? null,
      fallbackReason: detailed.meta?.rankingEvidenceFallbackReason ?? null,
      retriever: detailed.meta?.retriever ?? null,
    },
  };
}

/**
 * Compare every lane against the fullscan-ref lane for each query.
 * Returns per-query verdicts plus packed-engagement counts; throws on
 * the first divergence with the compare.mjs mismatch report.
 */
export function differentialAcrossLanes(engines, queries, opts = {}, { explain = false } = {}) {
  const lanes = Object.keys(engines);
  const referenceLane = "fullscan-ref";
  if (!engines[referenceLane]) throw new Error(`engines missing reference lane ${referenceLane}`);
  let packedEngaged = 0;
  let packedFallback = 0;
  let checked = 0;
  for (const rawQuery of queries) {
    const expected = runLane(engines[referenceLane], referenceLane, rawQuery, opts);
    for (const lane of lanes) {
      if (lane === referenceLane) continue;
      const actual = runLane(engines[lane], lane, rawQuery, opts);
      assertRowsEqual(actual, expected, `${lane} vs ${referenceLane} q=${JSON.stringify(rawQuery)}`, { explain });
      if (lane === "compiled-packed") {
        if (actual.meta.rankingEvidence === "packed") packedEngaged += 1;
        else packedFallback += 1;
      }
      checked += 1;
    }
    const adaptive = engines.adaptive;
    if (adaptive) {
      const active = adaptive.retriever?.stats?.()?.active;
      if (active !== "full-scan" && active !== "indexed-lexical") {
        throw new Error(`adaptive stats().active unexpected: ${JSON.stringify(active)}`);
      }
    }
  }
  return { checked, packedEngaged, packedFallback };
}

/** Wrap any engine-shaped object as a Group Search candidate. */
export function createGroupSearchAdapter(engine) {
  if (!engine) return null;
  for (const method of GROUP_SEARCH_INTERFACE) {
    if (typeof engine[method] !== "function") {
      throw new Error(`group-search adapter: engine missing ${method}()`);
    }
  }
  return {
    name: engine.name || "group-search-adapter",
    search: (q, o) => engine.search(q, o),
    searchDetailed: (q, o) => engine.searchDetailed(q, o),
    searchAsync: (q, o) => engine.searchAsync(q, o),
    searchDetailedAsync: (q, o) => engine.searchDetailedAsync(q, o),
  };
}

/**
 * Differential verdict for a future Group Search engine.
 * groupEngine == null => { status: "skipped", ... } (explicit, auditable).
 * Otherwise compares group searchDetailed/search rows against the
 * reference engine with full row equality; never throws for mismatches,
 * returns them for the caller to assert on.
 */
export function differentialAgainstGroup({ groupEngine, referenceEngine, queries = [], options = {}, explain = false } = {}) {
  if (!groupEngine) {
    return {
      status: "skipped",
      reason: "no group-search engine provided; future TS/WASM engine plugs in via createGroupSearchAdapter",
      checked: 0,
      mismatches: [],
    };
  }
  const adapter = createGroupSearchAdapter(groupEngine);
  const mismatches = [];
  let checked = 0;
  for (const rawQuery of queries) {
    const expected = referenceEngine.searchDetailed(rawQuery, options);
    const actual = adapter.searchDetailed(rawQuery, options);
    checked += 1;
    try {
      assertRowsEqual(actual, expected, `group vs reference q=${JSON.stringify(rawQuery)}`, { explain });
    } catch (err) {
      mismatches.push({ query: rawQuery, message: String(err.message || err) });
    }
  }
  return { status: mismatches.length ? "failed" : "passed", checked, mismatches };
}
