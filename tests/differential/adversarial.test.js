/**
 * Adversarial differentials: corrupt artifacts, duplicate ids,
 * relationship cycles, ties/deep ranks, custom-constraint cycles,
 * ambiguous prefixes, cancellation, and session memory reuse.
 * Prerequisites: npm run build && npm run build:oracles
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SearchEngine,
  morphology,
  parseRelationships,
  isAbortError,
  ArtifactValidationError,
  InvalidDocumentError,
} from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { compileLexicalIndex, parseLexicalIndex } from "../../dist/indexing/lexicalIndex.js";
import { DEFAULT_CONSTRAINTS, HYBRID_CONSTRAINTS } from "../../dist/ranking/constraints.js";
import { rankCandidates } from "../../dist/ranking/rank.js";
import { createLaneEngines, differentialAcrossLanes, runLane } from "../oracle/engines.mjs";
import { SCHEMA, generateCorpus } from "../oracle/corpora.mjs";
import { assertRowsEqual, canonicalRows } from "../oracle/compare.mjs";
import {
  corruptLexicalCases,
  corruptRelationshipCases,
  duplicateIdCorpus,
  cycleRelationships,
  cycleCorpus,
  deepRankCorpus,
  prefixCorpus,
  LIMIT_SWEEP,
  STRATEGY_SWEEP,
} from "../oracle/adversarial.mjs";
import { mulberry32, pick } from "../oracle/rng.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function expectThrowName(fn, errorName) {
  try {
    fn();
  } catch (err) {
    expect(err.name).toBe(errorName);
    return err;
  }
  throw new Error(`expected throw ${errorName}, got success`);
}

async function expectRejectName(promise, errorName) {
  try {
    await promise;
  } catch (err) {
    expect(err.name).toBe(errorName);
    return err;
  }
  throw new Error(`expected rejection ${errorName}, got success`);
}

describe("corrupt lexical artifacts fail closed", () => {
  const docs = [
    { id: "a", title: "TLS Guide", body: "transport layer security" },
    { id: "b", title: "VPN Settings", body: "virtual private network" },
  ];
  const plugins = [morphology()];

  test("parseLexicalIndex rejects corrupt variants with typed errors", () => {
    const valid = compileLexicalIndex(docs, { schema: SCHEMA, plugins });
    expect(parseLexicalIndex(valid).artifact.format).toBe("search-lexical-index");
    for (const c of corruptLexicalCases(valid)) {
      if (c.errorName === null) {
        // Legacy spelling parses and normalizes to the current format.
        expect(parseLexicalIndex(c.artifact).artifact.format).toBe("search-lexical-index");
      } else {
        expectThrowName(() => parseLexicalIndex(c.artifact), c.errorName);
      }
    }
  });

  test("engine index() rejects tampered artifacts; valid control searches", async () => {
    const valid = compileLexicalIndex(docs, { schema: SCHEMA, plugins });
    // lexicalIndex: null means "absent artifact" by design at engine level
    // (parseLexicalIndex(null) still fails closed, asserted above).
    const absent = SearchEngine.create({ schema: SCHEMA, plugins, lexicalIndex: null, retriever: "indexed" });
    await absent.index(docs);
    expect(absent.search("tls").map((r) => r.id)).toEqual(["a"]);
    for (const c of corruptLexicalCases(valid).filter((x) => x.errorName === "ArtifactValidationError" && x.label !== "null")) {
      const engine = SearchEngine.create({ schema: SCHEMA, plugins, lexicalIndex: c.artifact, retriever: "indexed" });
      const err = await expectRejectName(engine.index(docs), "ArtifactValidationError");
      expect(err).toBeInstanceOf(ArtifactValidationError);
    }
    const ok = SearchEngine.create({ schema: SCHEMA, plugins, lexicalIndex: valid, retriever: "indexed" });
    await ok.index(docs);
    expect(ok.search("tls").map((r) => r.id)).toEqual(["a"]);
    // Legacy format spelling is accepted end-to-end.
    const legacy = SearchEngine.create({
      schema: SCHEMA,
      plugins,
      lexicalIndex: { ...valid, format: "search-v2-lexical-index" },
      retriever: "indexed",
    });
    await legacy.index(docs);
    expect(legacy.search("tls").map((r) => r.id)).toEqual(["a"]);
  });
});

describe("corrupt relationship artifacts fail closed", () => {
  test("parseRelationships rejects corrupt variants with typed errors", () => {
    for (const c of corruptRelationshipCases()) {
      expectThrowName(() => parseRelationships(c.artifact), c.errorName);
    }
  });

  test("null/undefined parse to empty graph; legacy spelling accepted", () => {
    expect(parseRelationships(null).relationships).toEqual({});
    expect(parseRelationships(undefined).relationships).toEqual({});
    const legacy = parseRelationships({
      format: "search-v2-relationships",
      version: 1,
      relationships: { a: [{ target: "b" }] },
    });
    expect(legacy.format).toBe("search-relationships");
    expect(legacy.relationships.a).toEqual([
      expect.objectContaining({ target: "b", type: "related", strength: 1, provenance: null }),
    ]);
  });

  test("forbidden keys are dropped without prototype pollution", () => {
    const parsed = parseRelationships(
      JSON.parse('{"format":"search-relationships","version":1,"relationships":{"__proto__":[{"target":"b"}],"constructor":[{"target":"c"}],"ok":[{"target":"d"}]}}'),
    );
    expect(Object.prototype.hasOwnProperty.call(parsed.relationships, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed.relationships, "constructor")).toBe(false);
    expect(parsed.relationships.ok).toHaveLength(1);
    expect({}.polluted).toBeUndefined();
  });
});

describe("duplicate and invalid document ids", () => {
  test("duplicate ids: last wins identically on every lane incl. artifact lane", async () => {
    const docs = duplicateIdCorpus();
    const engines = await createLaneEngines({ documents: docs, plugins: [morphology()] });
    for (const lane of Object.keys(engines)) {
      const info = await engines[lane].index(docs);
      expect(info.documentCount).toBe(2);
    }
    differentialAcrossLanes(engines, ["first", "second", "gamma", "duplicate", "alpha"], { limit: 10, relatedLimit: 5 });
    for (const lane of ["fullscan-ref", "compiled-exhaustive", "compiled-packed"]) {
      expect(runLane(engines[lane], lane, "first").results).toEqual([]);
      expect(runLane(engines[lane], lane, "gamma").results.map((r) => r.id)).toEqual(["dup-x"]);
      expect(runLane(engines[lane], lane, "second").results.map((r) => r.id)).toEqual(["dup-x"]);
    }
  });

  test("missing id and non-array index input throw InvalidDocumentError", async () => {
    const engine = SearchEngine.create({ schema: SCHEMA, plugins: [] });
    const err = await expectRejectName(engine.index([{ title: "No Id", body: "x" }]), "InvalidDocumentError");
    expect(err).toBeInstanceOf(InvalidDocumentError);
    await expectRejectName(engine.index("not-an-array"), "InvalidDocumentError");
  });
});

describe("relationship cycles and self-loops", () => {
  test("cycle graph terminates, ids unique, lanes agree under every strategy", async () => {
    const engines = await createLaneEngines({
      documents: cycleCorpus(),
      plugins: [],
      documentRelationships: cycleRelationships(),
    });
    for (const strategy of STRATEGY_SWEEP) {
      differentialAcrossLanes(engines, ["tls", "vpn", "certificate"], { limit: 10, relatedLimit: 5, relationshipStrategy: strategy });
    }
    const rows = engines["fullscan-ref"].search("tls", { limit: 10 });
    const ids = rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("a");
  });
});

describe("deep ranks, ties, and representative-selection prefix property", () => {
  test("60 same-signature documents: lanes agree at every swept limit", async () => {
    const engines = await createLaneEngines({ documents: deepRankCorpus(60), plugins: [morphology()] });
    for (const limit of LIMIT_SWEEP) {
      const expected = runLane(engines["fullscan-ref"], "fullscan-ref", "deep rank topic", { limit, relatedLimit: 0 });
      for (const lane of ["baseline-default", "compiled-exhaustive", "compiled-packed", "adaptive"]) {
        assertRowsEqual(runLane(engines[lane], lane, "deep rank topic", { limit, relatedLimit: 0 }), expected, `deep ${lane} limit=${limit}`);
      }
    }
  });

  test("packed results are a prefix of the deep-limit results", async () => {
    const engines = await createLaneEngines({ documents: deepRankCorpus(60), plugins: [morphology()] });
    const packed = engines["compiled-packed"];
    const full = canonicalRows(runLane(packed, "compiled-packed", "deep rank topic", { limit: 1000, relatedLimit: 0 }).results);
    expect(full.length).toBe(60);
    for (const k of LIMIT_SWEEP) {
      const sliced = canonicalRows(runLane(packed, "compiled-packed", "deep rank topic", { limit: k, relatedLimit: 0 }).results);
      expect(sliced).toEqual(full.slice(0, k));
    }
    // Deep ranks beyond the public window still resolve by id order among equals.
    expect(full.map((r) => r.id)).toEqual([...full.map((r) => r.id)].sort());
  });
});

describe("custom-constraint cycles vs frozen pairwise ranking oracle", () => {
  test("rankCandidates matches rankCandidatesPairwise on cyclic constraints", async () => {
    const oraclePath = path.join(ROOT, "..", "..", "build", "test", "oracles", "rankOracle.js");
    if (!existsSync(oraclePath)) {
      throw new Error("missing build/test/oracles/rankOracle.js — run: npm run build:oracles");
    }
    const { rankCandidatesPairwise } = await import(oraclePath);
    const blank = {
      exactTitleMatch: false, exactTitleTokenMatch: false, typedSurfaceTitleMatch: false,
      titleCoverage: 0, queryCoverage: 0, titlePrefixQuality: 0, contextualTitlePrefix: false,
      contextualPrefixQuality: 0, configuredConceptMatch: false, ordinaryEquivalenceBodyMatch: false,
      morphologyMatch: false, typoDistance: 0, versionMatch: false, shortLiteralLeadMatch: false,
      dottedSpanComponentTitleMatch: false, phraseAdjacency: 0, bodyLexicalMatch: 0, titleTokenCount: 3,
      configuredFormEvidence: 0, canonicalKeyTitle: false, queryTokenCount: 1, bodyPhraseCount: 0,
      relationshipStrength: 0, relationshipType: null, relationshipSourceId: null, retrievalScore: 0,
      relevanceKind: "direct", directClass: "none",
    };
    const hit = (id, over = {}) => ({ document: { id, title: id }, features: { ...blank, ...over } });
    const surface = (ranked) => ({
      ids: ranked.map((r) => r.document.id),
      scores: ranked.map((r) => r.score),
      cycles: ranked[0]?.constraintMeta?.cycles ?? [],
      conflictCount: ranked[0]?.constraintMeta?.conflictCount ?? 0,
    });
    const cycleAmong = (ids) => {
      const order = Object.fromEntries(ids.map((id, i) => [id, i]));
      const n = ids.length;
      return (a, b) => {
        if (!(a.document.id in order) || !(b.document.id in order)) return 0;
        const d = (order[b.document.id] - order[a.document.id] + n) % n;
        return d === 1 ? -1 : d === n - 1 ? 1 : 0;
      };
    };
    const cyclic = [
      { id: "cycle", invariant: "test", class: "strong", fn: cycleAmong(["b", "c", "a"]) },
      { id: "cycle2", invariant: "test", class: "strong", fn: cycleAmong(["e", "f", "d"]) },
    ];
    const six = ["a", "b", "c", "d", "e", "f"].map((id) => hit(id));
    expect(surface(rankCandidates(six, { constraints: cyclic }))).toEqual(surface(rankCandidatesPairwise(six, { constraints: cyclic })));

    const rng = mulberry32(0xc7c1e);
    const randomHit = (id) =>
      hit(id, {
        queryCoverage: pick(rng, [0, 0.5, 1]),
        titleCoverage: pick(rng, [0, 0.8, 1]),
        exactTitleMatch: rng() < 0.2,
        retrievalScore: rng() * 3,
        relevanceKind: pick(rng, ["direct", "direct", "related"]),
        directClass: pick(rng, ["none", "weak", "strong"]),
      });
    for (const size of [8, 20]) {
      const cands = Array.from({ length: size }, (_, i) => randomHit(`d${String(i).padStart(2, "0")}`));
      for (const constraints of [DEFAULT_CONSTRAINTS, HYBRID_CONSTRAINTS]) {
        expect(surface(rankCandidates(cands, { constraints }))).toEqual(surface(rankCandidatesPairwise(cands, { constraints })));
      }
    }
  });
});

describe("ambiguous prefix corpus lane differential", () => {
  test("prefix-family queries agree across lanes", async () => {
    const engines = await createLaneEngines({
      documents: prefixCorpus(),
      plugins: [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }] })],
    });
    differentialAcrossLanes(engines, ["alph", "alphab", "alp", "alphabet", "beta", "bet", "betam"], { limit: 10, relatedLimit: 5 });
  });
});

describe("cooperative cancellation", () => {
  let engine;
  beforeAll(async () => {
    engine = SearchEngine.create({ schema: SCHEMA, plugins: [morphology()], retriever: "indexed" });
    await engine.index(generateCorpus({ n: 4000, dfClass: "mixed", seed: 0xca9ce1 }));
  }, 300_000);

  function expectAbort(err) {
    expect(isAbortError(err)).toBe(true);
    expect(err.name).toBe("AbortError");
  }

  test("pre-aborted signal throws AbortError synchronously", () => {
    const controller = new AbortController();
    controller.abort();
    for (const fn of [
      () => engine.search("search index", { signal: controller.signal }),
      () => engine.searchDetailed("search index", { signal: controller.signal }),
    ]) {
      try {
        fn();
        throw new Error("expected AbortError");
      } catch (err) {
        expectAbort(err);
      }
    }
  });

  test("pre-aborted signal rejects asynchronously", async () => {
    const controller = new AbortController();
    controller.abort();
    await engine.searchAsync("search index", { signal: controller.signal }).then(
      () => { throw new Error("expected AbortError rejection"); },
      (err) => expectAbort(err),
    );
  });

  test("abort immediately after async invocation rejects and engine stays usable", async () => {
    const controller = new AbortController();
    const pending = engine.searchAsync("search index document query", { signal: controller.signal, limit: 10 });
    controller.abort();
    await pending.then(
      () => { throw new Error("expected AbortError rejection"); },
      (err) => expectAbort(err),
    );
    const after = engine.search("search index", { limit: 3 });
    expect(Array.isArray(after)).toBe(true);
    expect(engine._rankingEvidencePool.memory().activeSessions).toBe(0);
  });
});

describe("session memory reuse", () => {
  test("repeated packed searches are stable and leave no active sessions", async () => {
    const engines = await createLaneEngines({
      documents: generateCorpus({ n: 300, dfClass: "mixed", seed: 0x9e40 }),
      plugins: [morphology()],
    });
    const packed = engines["compiled-packed"];
    const first = new Map();
    for (const q of ["search index", "tls", "document query"]) {
      first.set(q, canonicalRows(packed.search(q, { limit: 10, relatedLimit: 5 })));
    }
    for (let round = 0; round < 6; round++) {
      for (const q of first.keys()) {
        expect(canonicalRows(packed.search(q, { limit: 10, relatedLimit: 5 }))).toEqual(first.get(q));
      }
    }
    expect(packed._rankingEvidencePool.memory().activeSessions).toBe(0);
  }, 300_000);
});
