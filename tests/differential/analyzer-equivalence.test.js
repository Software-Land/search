/**
 * Analyzer-level differential: analyzeQuery / engine _prepareQuery
 * outputs incl. spelling provenance, morphology, configured concepts,
 * spans/recall, and prefix completion (see tests/oracle/analyzeDiff.mjs).
 * Prerequisites: npm run build
 */
import { SearchEngine, morphology, compileAuthoredRelevance } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { analyzeQuery, suggestTypoForms } from "../../dist/query/analyze.js";
import {
  decodeLeet,
  compoundSpellSegment,
  salvageContainedTerm,
  leftoverLooksLikeJunk,
} from "../../dist/query/analyzeRepair.js";
import { SCHEMA, generateCorpus, loadSoftwareLand } from "../oracle/corpora.mjs";
import { generateQueries, adversarialQuerySet } from "../oracle/queries.mjs";
import { assertAnalyzedEqual, assertEngineAnalysisSuperset, canonicalAnalyzed } from "../oracle/analyzeDiff.mjs";
import { permuted } from "../oracle/rng.mjs";
import { prefixCorpus } from "../oracle/adversarial.mjs";

const NIST_FAMILY = [
  { key: "nist", aliases: [["national", "institute", "standards", "technology"]] },
  { key: "gatech", aliases: [["georgia", "institute", "of", "technology"]] },
];

function directAnalyze(engine, rawQuery) {
  return analyzeQuery(rawQuery, {
    plugins: engine.plugins,
    lexicon: engine._index.titleTokenSet,
    prefixLexicon: engine._index.surfaceVocabulary,
  });
}

async function miniEngine() {
  const plugins = [
    morphology(),
    compileConfiguredConceptPlugin({
      configuredConcepts: [
        { key: "tls", aliases: [["transport", "layer", "security"]] },
        ...NIST_FAMILY,
      ],
    }),
  ];
  const engine = SearchEngine.create({ schema: SCHEMA, plugins, retriever: "indexed" });
  await engine.index([
    { id: "a", title: "TLS Guide", body: "transport layer security handshake" },
    { id: "k", title: "Kubernetes Guide", body: "container orchestration searching indexes" },
    { id: "d", title: "Docker Basics", body: "containers images frames children" },
    { id: "s", title: "Searching Indexes", body: "search index document" },
  ]);
  return engine;
}

describe("analyzer determinism and engine-vs-direct differential", () => {
  let engine;
  let queries;

  beforeAll(async () => {
    engine = await miniEngine();
    queries = [
      ...generateQueries(engine._index.documents.map((d) => ({ title: d.title, body: d.body })), { count: 40, seed: 0xaa1 }),
      ...adversarialQuerySet(),
      "tls", "transport layer secur", "national", "nationa", "national inst",
      "seraching", "searching", "kubernetez", "hypertext",
    ];
  });

  test("direct analysis is repeatable and lexicon-order independent", () => {
    const lexicon = [...engine._index.titleTokenSet];
    const prefixLexicon = [...engine._index.surfaceVocabulary];
    for (const q of queries) {
      const first = directAnalyze(engine, q);
      const second = directAnalyze(engine, q);
      assertAnalyzedEqual(second, first, `repeat ${JSON.stringify(q)}`);
      const permutedDirect = analyzeQuery(q, {
        plugins: engine.plugins,
        lexicon: new Set(permuted(lexicon, 0x5eed)),
        prefixLexicon: new Set(permuted(prefixLexicon, 0x5eed + 1)),
      });
      assertAnalyzedEqual(permutedDirect, first, `lexicon-permutation ${JSON.stringify(q)}`);
    }
  });

  test("engine analysis matches direct analysis up to typo companions", () => {
    let extras = 0;
    for (const q of queries) {
      const { extraTypoCompanions } = assertEngineAnalysisSuperset(engine._prepareQuery(q), directAnalyze(engine, q), JSON.stringify(q));
      extras += extraTypoCompanions;
    }
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleAnalyzerSuperset: { queries: queries.length, extraTypoCompanions: extras } }));
  });
});

describe("analyzer superset oracle fails closed (regression)", () => {
  const baseConcept = { id: "search", kind: "term", forms: ["searching", "search"], provenance: "surface" };
  const baseAlternative = { tokens: ["search"], source: "typo-correction", confidence: 0.85 };
  const direct = () => ({ concepts: [{ ...baseConcept }], alternatives: [{ ...baseAlternative, tokens: [...baseAlternative.tokens] }] });

  test("dropped direct concept throws", () => {
    expect(() => assertEngineAnalysisSuperset({ concepts: [], alternatives: direct().alternatives }, direct(), "missing-concept"))
      .toThrow(/dropped direct concept/);
  });

  test("dropped direct alternative throws", () => {
    expect(() => assertEngineAnalysisSuperset({ concepts: direct().concepts, alternatives: [] }, direct(), "missing-alternative"))
      .toThrow(/dropped direct alternative/);
  });

  test("extra non-typo or multi-token alternative throws", () => {
    const withPrefix = { concepts: direct().concepts, alternatives: [...direct().alternatives, { tokens: ["x", "y"], source: "final-token-prefix", confidence: 0.9 }] };
    expect(() => assertEngineAnalysisSuperset(withPrefix, direct(), "extra-prefix-alternative")).toThrow(/non-typo alternative/);
    const withMultiTypo = { concepts: direct().concepts, alternatives: [...direct().alternatives, { tokens: ["a", "b"], source: "typo-correction", confidence: 0.85 }] };
    expect(() => assertEngineAnalysisSuperset(withMultiTypo, direct(), "extra-multi-token-alternative")).toThrow(/non-typo alternative/);
  });

  test("extra non-typo concept throws", () => {
    const engine = {
      concepts: [...direct().concepts, { id: "other", kind: "term", forms: ["other"], provenance: "surface" }],
      alternatives: direct().alternatives,
    };
    expect(() => assertEngineAnalysisSuperset(engine, direct(), "extra-concept")).toThrow(/non-typo concept/);
  });

  test("added typo companion concept + alternative passes", () => {
    const engine = {
      concepts: [...direct().concepts, { id: "searching", kind: "term", forms: ["searching"], provenance: "edit-distance", distance: 1 }],
      alternatives: [...direct().alternatives, { tokens: ["searching"], source: "typo-correction", confidence: 0.85 }],
    };
    expect(assertEngineAnalysisSuperset(engine, direct(), "typo-companion-ok"))
      .toEqual({ extraTypoCompanions: 1, extraTypoAlternatives: 1 });
  });
});

describe("morphology semantics (lemma vs canonical)", () => {
  test("built-in heuristic stems are lemma-only; table lemmas are canonical", () => {
    const heuristic = analyzeQuery("searching", { plugins: [morphology()] });
    expect(heuristic.tokens[0].normalized).toBe("searching");
    expect(heuristic.tokens[0].lemma).toBe("search");
    expect(heuristic.tokens[0].sources).toContain("morphology");

    const tabled = analyzeQuery("indexes", { plugins: [morphology({ lemmas: { indexes: "index" } })] });
    expect(tabled.tokens[0].normalized).toBe("index");
    expect(tabled.tokens[0].lemma).toBe("index");
  });

  test("custom lemma-only plugin does not rewrite normalized", () => {
    const plugin = { name: "lemma-only-test", lemma: (t) => (t === "frames" ? "frame" : t) };
    const q = analyzeQuery("frames", { plugins: [plugin] });
    expect(q.tokens[0].normalized).toBe("frames");
    expect(q.tokens[0].lemma).toBe("frame");
    expect(q.tokens[0].sources).toContain("morphology");
  });

  test("custom canonicalLemma plugin rewrites normalized", () => {
    const plugin = {
      name: "canonical-test",
      canonicalLemma: (t) => (t === "children" ? "child" : null),
      lemma: (t) => (t === "children" ? "child" : t),
    };
    const q = analyzeQuery("children", { plugins: [plugin] });
    expect(q.tokens[0].normalized).toBe("child");
    expect(q.tokens[0].lemma).toBe("child");
  });

  test("spelling provenance: typo correction vs clean morphology", async () => {
    const engine = await miniEngine();
    const typo = directAnalyze(engine, "seraching");
    expect(typo.tokens[0].sources).toContain("typo-correction");
    expect(typo.alternatives.some((a) => a.source === "typo-correction")).toBe(true);
    const clean = directAnalyze(engine, "searching");
    expect(clean.tokens[0].sources).not.toContain("typo-correction");
    expect(clean.tokens[0].sources).toContain("morphology");
  });
});

describe("repair primitives (analyzeRepair.ts)", () => {
  test("decodeLeet gates short, numeric, and digit-free tokens", () => {
    expect(decodeLeet("s3cr3t")).toBe("secret");
    expect(decodeLeet("s3")).toBeNull();
    expect(decodeLeet("123456")).toBeNull();
    expect(decodeLeet("hello")).toBeNull();
  });

  test("suggestTypoForms edit-distance, lexicographic tie-break, repeat-collapse", () => {
    const hits = suggestTypoForms("serach", new Set(["search", "other"]));
    expect(hits).toContainEqual(expect.objectContaining({ form: "search", provenance: "edit-distance" }));
    const tie = suggestTypoForms("abcde", new Set(["abxde", "abqde"]));
    expect(tie.find((h) => h.provenance === "edit-distance")?.form).toBe("abqde");
    const collapsed = suggestTypoForms("searchhhh", new Set());
    expect(collapsed).toContainEqual(expect.objectContaining({ form: "search", provenance: "repeat-collapse" }));
    expect(suggestTypoForms("s3", new Set(["search"]))).toEqual([]);
  });

  test("compound spell segmentation and junk salvage", () => {
    expect(compoundSpellSegment("searchindexxx", new Set(["search", "index", "guide"]))).toEqual({
      tokens: ["search", "index"],
      distances: [0, 2],
      source: "compound-spell-segmentation",
    });
    expect(salvageContainedTerm("zzzznetworkzzzz", { lexicon: new Set(["network"]), configuredConceptKeys: new Set(["tls"]) })).toEqual({
      tokens: ["network"],
      source: "junk-token-salvage",
      matched: "network",
    });
    expect(leftoverLooksLikeJunk("aaaaaa")).toBe(true);
    expect(leftoverLooksLikeJunk("abc")).toBe(false);
  });
});

describe("prefix completion (unique, ambiguous, overflow, too-short)", () => {
  let engine;
  beforeAll(async () => {
    engine = SearchEngine.create({ schema: SCHEMA, plugins: [], retriever: "indexed" });
    await engine.index(prefixCorpus());
  });

  test("unique completion rewrites final token with provenance", () => {
    const q = engine._prepareQuery("alphab");
    expect(q.prefixCompletion).toMatchObject({ completedToken: "alphabet", canonicalToken: "alphabet", ambiguous: false });
    expect(q.tokens[0].normalized).toBe("alphabet");
    expect(q.tokens[0].sources).toContain("final-token-prefix");
    expect(q.alternatives).toContainEqual(expect.objectContaining({ source: "final-token-prefix", confidence: 0.9 }));
  });

  test("ambiguous completion leaves tokens unchanged and reports candidates", () => {
    const q = engine._prepareQuery("alph");
    expect(q.prefixCompletion?.ambiguous).toBe(true);
    expect(q.prefixCompletion?.completedToken).toBeNull();
    expect(q.prefixCompletion?.canonicalTokens).toEqual(expect.arrayContaining(["alpha", "alphabet"]));
    expect(q.tokens[0].normalized).toBe("alph");
  });

  test("stub shorter than 4 never completes", () => {
    const q = engine._prepareQuery("alp");
    expect(q.prefixCompletion).toBeNull();
    expect(q.tokens[0].normalized).toBe("alp");
  });

  test("more than 48 completions overflow to no completion", async () => {
    const alphaDocs = Array.from({ length: 60 }, (_, i) => ({
      id: `ov-${i}`,
      title: `Zzprefix${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))} Topic`,
      body: "filler",
    }));
    const overflow = SearchEngine.create({ schema: SCHEMA, plugins: [], retriever: "indexed" });
    await overflow.index(alphaDocs);
    const q = overflow._prepareQuery("zzprefi");
    expect(q.prefixCompletion).toBeNull();
    expect(q.tokens[0].normalized).toBe("zzprefi");
  });
});

describe("configured analyzer fields", () => {
  const plugins = () => [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: NIST_FAMILY })];

  test("unique form prefix is weak recall, not occupancy", () => {
    const q = analyzeQuery("national", { plugins: plugins() });
    expect(q.configuredSequenceIntent).toBeNull();
    expect(q.concepts.some((c) => c.kind === "configured-concept")).toBe(false);
    expect(q.configuredPrefixRecall).toMatchObject({ key: "nist", exactCount: 1, formLength: 4, coverage: 0.25, lastExact: true });
  });

  test("prefix recall grading is monotonic toward occupancy", () => {
    const coverages = ["nationa", "national", "national i", "national in", "national inst"]
      .map((raw) => analyzeQuery(raw, { plugins: plugins() }).configuredPrefixRecall?.coverage);
    expect(coverages[0]).toBeGreaterThan(0);
    for (let i = 1; i < coverages.length; i++) expect(coverages[i]).toBeGreaterThanOrEqual(coverages[i - 1]);
    const full = analyzeQuery("national institute standards technology", { plugins: plugins() });
    expect(full.configuredSequenceIntent?.key).toBe("nist");
    expect(full.configuredPrefixRecall).toBeNull();
  });

  test("standalone recall from authored entry", async () => {
    const authored = compileAuthoredRelevance({
      configuredConcepts: [{ key: "http", aliases: [["hypertext", "transfer", "protocol"]] }],
      relationshipMap: { hypertext: [{ to: { concept: "http" }, kind: "related" }] },
    });
    const engine = SearchEngine.create({ schema: SCHEMA, plugins: [morphology(), ...authored.plugins], retriever: "indexed" });
    await engine.index([{ id: "h", title: "Hypertext Transfer Protocol", body: "http hypertext" }]);
    const q = engine._prepareQuery("hypertext");
    expect(q.standaloneRecall?.key).toBe("http");
    expect(q.standaloneRecall?.sourceToken).toBe("hypertext");
    assertEngineAnalysisSuperset(q, directAnalyze(engine, "hypertext"), "standalone hypertext");
  });

  test("topical and equivalent recall from relationshipMap", async () => {
    const authored = compileAuthoredRelevance({
      configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }],
      relationshipMap: {
        tls: [{ to: { form: "certificate" }, kind: "related" }],
        qa: [{ to: { form: "quality assurance" }, kind: "equivalent" }],
      },
    });
    const engine = SearchEngine.create({ schema: SCHEMA, plugins: [morphology(), ...authored.plugins], retriever: "indexed" });
    await engine.index([
      { id: "a", title: "TLS Guide", body: "transport layer security certificate" },
      { id: "b", title: "Quality Assurance", body: "quality assurance" },
    ]);
    const tlsQ = engine._prepareQuery("tls");
    expect(tlsQ.topicalRecall).toMatchObject({ key: "tls", forms: [["certificate"]] });
    const qaQ = engine._prepareQuery("qa");
    expect(qaQ.equivalentRecall).toEqual([{ source: "qa", target: "quality assurance" }]);
  });

  test("Software.Land analyzer field coverage over frozen queries", async () => {
    const inputs = loadSoftwareLand();
    const engine = SearchEngine.create({
      schema: inputs.schema,
      plugins: [
        morphology({ lemmas: inputs.lemmas }),
        compileConfiguredConceptPlugin({ configuredConcepts: inputs.rawConfiguredConcepts }),
      ],
      documentRelationships: inputs.relationships,
      retriever: "full-scan",
    });
    await engine.index(inputs.indexedDocuments);
    const fields = ["configuredSequenceIntent", "configuredSpans", "configuredPrefixSpans", "prefixCompletion", "contextualCompletion", "configuredPrefixRecall", "configuredPrefixRecallGroup", "configuredContentIdentity", "standaloneRecall", "topicalRecall", "equivalentRecall"];
    const counts = Object.fromEntries(fields.map((f) => [f, 0]));
    let typoTokens = 0;
    for (const raw of inputs.frozenQueries) {
      const q = engine._prepareQuery(raw);
      const canon = canonicalAnalyzed(q);
      if (canon.configuredSequenceIntent) counts.configuredSequenceIntent += 1;
      if (canon.configuredSpans.length) counts.configuredSpans += 1;
      if (canon.configuredPrefixSpans.length) counts.configuredPrefixSpans += 1;
      if (canon.prefixCompletion) counts.prefixCompletion += 1;
      if (canon.contextualCompletion) counts.contextualCompletion += 1;
      if (canon.configuredPrefixRecall) counts.configuredPrefixRecall += 1;
      if (canon.configuredPrefixRecallGroup) counts.configuredPrefixRecallGroup += 1;
      if (canon.configuredContentIdentity) counts.configuredContentIdentity += 1;
      if (canon.standaloneRecall) counts.standaloneRecall += 1;
      if (canon.topicalRecall) counts.topicalRecall += 1;
      if (canon.equivalentRecall?.length) counts.equivalentRecall += 1;
      if (q.tokens.some((t) => (t.sources || []).includes("typo-correction"))) typoTokens += 1;
      // Differential on every frozen query: engine vs direct must satisfy superset rule.
      assertEngineAnalysisSuperset(q, directAnalyze(engine, raw), `software-land ${JSON.stringify(raw)}`);
    }
    expect(counts.configuredSequenceIntent).toBeGreaterThan(0);
    expect(counts.configuredSpans).toBeGreaterThan(0);
    expect(counts.prefixCompletion).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleAnalyzerCoverage: { total: inputs.frozenQueries.length, counts, typoTokens } }));
  }, 600_000);
});

describe("generated-corpus analyzer determinism sweep", () => {
  test("mixed DF corpus queries analyze identically under lexicon permutation", async () => {
    const documents = generateCorpus({ n: 220, dfClass: "mixed", seed: 0xaa2 });
    const engine = SearchEngine.create({ schema: SCHEMA, plugins: [morphology()], retriever: "indexed" });
    await engine.index(documents);
    const queries = generateQueries(documents, { count: 48, seed: 0xaa3 });
    const lexicon = [...engine._index.titleTokenSet];
    for (const q of queries) {
      const base = directAnalyze(engine, q);
      const permutedDirect = analyzeQuery(q, {
        plugins: engine.plugins,
        lexicon: new Set(permuted(lexicon, 99)),
        prefixLexicon: new Set(permuted([...engine._index.surfaceVocabulary], 100)),
      });
      assertAnalyzedEqual(permutedDirect, base, `mixed-permutation ${JSON.stringify(q)}`);
      assertEngineAnalysisSuperset(engine._prepareQuery(q), base, `mixed-engine ${JSON.stringify(q)}`);
    }
  }, 300_000);
});
