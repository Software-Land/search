/**
 * Analyzer-level expectations from the Workstream B spec
 * (internal/correctness-oracles.md, "Analyzer-level differential"):
 * 1. Determinism under lexicon insertion permutation.
 * 2. Engine-vs-direct superset rule: engine._prepareQuery(q) matches
 *    direct analyzeQuery(q, {lexicon: titleTokenSet, prefixLexicon:
 *    surfaceVocabulary}) on tokens and all configured/prefix metadata;
 *    the engine may only add typo-companion concepts (carrying
 *    `distance`) plus their alternatives.
 */
import { analyzeQuery } from "../../dist/query/analyze.js";
import { morphology, SearchEngine } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { canonicalStringify } from "./cases.mjs";

function seededShuffle(arr, seed) {
  const out = [...arr];
  let a = seed >>> 0;
  const rnd = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe("analyzer determinism under lexicon permutation", () => {
  const lexicon = [
    "baker", "bakey", "bakes", "search", "index", "indexed", "indexing",
    "network", "security", "application", "testing", "wizard", "gizmo",
  ];
  const plugins = () => [morphology()];
  for (const q of ["bakex", "serach", "index", "wizrd"]) {
    test(`permuted lexicon gives identical analysis for ${q}`, () => {
      const base = analyzeQuery(q, { plugins: plugins(), lexicon });
      for (const seed of [7, 42, 1999]) {
        const shuffled = analyzeQuery(q, { plugins: plugins(), lexicon: seededShuffle(lexicon, seed) });
        expect(canonicalStringify(shuffled)).toBe(canonicalStringify(base));
      }
    });
  }
});

describe("engine-vs-direct superset rule", () => {
  async function makeEngine() {
    const plugins = [
      morphology(),
      compileConfiguredConceptPlugin({
        configuredConcepts: [
          { key: "appsec", aliases: [["application", "security"]] },
          { key: "ide", aliases: [["integrated", "development", "environment"]] },
        ],
      }),
    ];
    const engine = new SearchEngine({ plugins });
    await engine.index([
      { id: "a", title: "Binary Indexed Tree", body: "a binary indexed tree maintains prefix sums for searching" },
      { id: "b", title: "Application Security Guide", body: "application security testing and network defense" },
      { id: "c", title: "Virtual Private Network", body: "private network configuration and monitoring" },
    ]);
    return { engine, plugins };
  }

  const queries = [
    "binary indexed",
    "binary index",
    "serach",
    "netwrok",
    "appsec",
    "application security",
    "integrated develop",
    "wizrdunknown",
    "the virtual private network",
    "searching",
  ];

  test("prepared query equals direct analysis except distance-carrying companions", async () => {
    const { engine, plugins } = await makeEngine();
    const index = engine._index;
    for (const q of queries) {
      const direct = analyzeQuery(q, {
        plugins,
        lexicon: index.titleTokenSet,
        prefixLexicon: index.surfaceVocabulary,
      });
      const prepared = engine._prepareQuery(q);

      expect(canonicalStringify(prepared.tokens)).toBe(canonicalStringify(direct.tokens));
      for (const field of [
        "prefixCompletion", "contextualCompletion", "configuredSequenceIntent",
        "configuredSpans", "configuredPrefixSpans", "configuredPrefixRecall",
        "configuredPrefixRecallGroup", "configuredContentIdentity",
        "standaloneRecall", "topicalRecall", "lexicalPhraseKey",
      ]) {
        expect(canonicalStringify(prepared[field] ?? null)).toBe(canonicalStringify(direct[field] ?? null));
      }

      const companions = prepared.concepts.filter((c) => c.distance !== undefined);
      const preparedBase = prepared.concepts.filter((c) => c.distance === undefined);
      expect(canonicalStringify(preparedBase)).toBe(canonicalStringify(direct.concepts));

      // Engine alternatives extend direct alternatives; extras belong to companions.
      expect(prepared.alternatives.slice(0, direct.alternatives.length)).toEqual(direct.alternatives);
      const companionForms = new Set(companions.map((c) => c.id));
      for (const alt of prepared.alternatives.slice(direct.alternatives.length)) {
        expect(alt.tokens.length).toBe(1);
        expect(companionForms.has(alt.tokens[0])).toBe(true);
      }
    }
  });
});
