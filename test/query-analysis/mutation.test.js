/**
 * Adversarial invalidation tests: mutating a custom plugin (lexicon set,
 * lemma keys, synonyms lookup, configured byKey) or the index vocabulary
 * between queries must never return stale scope results. Covers both the
 * direct analyzeQuery path and the engine _prepareQuery path. Same-size
 * swaps (delete + add) are included because size-only caches miss them.
 */
import { analyzeQuery } from "../../dist/query/analyze.js";
import { morphology, SearchEngine } from "../../dist/index.js";
import { synonyms } from "../../dist/query/synonyms.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { resolveIndexVocabScopes, VocabLookup } from "../../dist/query/vocabLookup.js";

describe("plugin mutation between queries (no stale scopes)", () => {
  test("direct analyzeQuery: lexicon Set add, remove, and same-size swap all take effect", () => {
    const backing = new Set(["wizard"]);
    const plugin = { name: "mutable-dict", lexicon: () => backing };
    const morph = morphology();
    const run = () => analyzeQuery("wizrd", { plugins: [morph, plugin], lexicon: [] });

    expect(run().tokens[0].normalized).toBe("wizard");
    expect(run().tokens[0].sources).toContain("typo-correction");

    // Same-size swap: wizard -> wizzrd (size unchanged).
    backing.delete("wizard");
    backing.add("wizzrd");
    expect(run().tokens[0].normalized).toBe("wizzrd");

    // Growth: a distance-1 word now wins over the distance-2 one.
    backing.add("wizrdx");
    // (wizrdx is distance 1 by insertion; wizzrd also distance 1 — lexicographic tie keeps wizzrd? "wizrdx" < "wizzrd"? compare: wizr... vs wizz... 'r'(114) < 'z'(122), so wizrdx wins.)
    expect(run().tokens[0].normalized).toBe("wizrdx");

    // Removal of the winner falls back to the remaining neighbour.
    backing.delete("wizrdx");
    backing.delete("wizzrd");
    backing.add("wzard");
    expect(run().tokens[0].normalized).toBe("wzard");
  });

  test("engine _prepareQuery: mutated plugin lexicon is picked up without re-indexing", async () => {
    const backing = new Set(["wizard"]);
    const plugin = { name: "mutable-dict", lexicon: () => backing };
    const engine = new SearchEngine({ plugins: [morphology(), plugin] });
    await engine.index([
      { id: "a", title: "Plain Title", body: "ordinary body text about engines" },
    ]);

    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizard");

    backing.delete("wizard");
    backing.add("wizzrd");
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizzrd");
  });

  test("lemmaTableKeys mutation joins/leaves the spelling scope", () => {
    const keys = [];
    const plugin = { name: "mutable-lemmas", lemmaTableKeys: () => keys };
    const morph = morphology();
    const run = () => analyzeQuery("wizrd", { plugins: [morph, plugin], lexicon: [] });

    expect(run().tokens[0].normalized).toBe("wizrd");
    keys.push("wizard");
    expect(run().tokens[0].normalized).toBe("wizard");
    keys.length = 0;
    expect(run().tokens[0].normalized).toBe("wizrd");
  });

  test("synonyms lookup mutation updates explicit-intent protection", () => {
    const syn = synonyms({ testing: ["examining"] });
    const run = () => analyzeQuery("testing", {
      plugins: [morphology(), syn],
      lexicon: ["testinf"],
    });

    // Explicit authored source: never typo-rewritten despite neighbour testinf.
    const before = run();
    expect(before.tokens[0].normalized).toBe("testing");
    expect(before.tokens[0].sources).not.toContain("typo-correction");

    syn.lookup.delete("testing");
    const after = run();
    expect(after.tokens[0].normalized).toBe("testinf");
    expect(after.tokens[0].sources).toContain("typo-correction");
  });

  test("configured byKey mutation updates configured-key typo protection", () => {
    const configured = compileConfiguredConceptPlugin({
      configuredConcepts: [{ key: "appsec", aliases: [["application", "security"]] }],
    });
    const run = () => analyzeQuery("wzard", {
      plugins: [morphology(), configured],
      lexicon: ["wizardo"],
    });

    // "wzard" is within 2 edits of lexicon word "wizardo", is not a known
    // word/prefix, and is unprotected before the mutation.
    expect(run().tokens[0].normalized).toBe("wizardo");
    expect(run().tokens[0].sources).toContain("typo-correction");

    configured.byKey.set("wzard", { key: "wzard", aliases: [["wzard"]] });
    const after = run();
    expect(after.tokens[0].normalized).toBe("wzard");
    expect(after.tokens[0].sources).not.toContain("typo-correction");
  });

  test("moving a word between lexicon() and lemmaTableKeys() invalidates scopes", () => {
    const morph = morphology();
    const lexArr = ["wizards"];
    const lemmaArr = [];
    const plugin = {
      name: "mutable-hooks",
      lexicon: () => lexArr,
      lemmaTableKeys: () => lemmaArr,
    };
    const run = () => analyzeQuery("wizard", { plugins: [morph, plugin], lexicon: [] });

    // In lexicon(): protected prefix, unique final-token completion.
    const before = run();
    expect(before.tokens[0].normalized).toBe("wizard");
    expect(before.tokens[0].sources).toContain("final-token-prefix");

    // Moved to lemmaTableKeys(): spelling-only member — now a typo target.
    lexArr.length = 0;
    lemmaArr.push("wizards");
    const after = run();
    expect(after.tokens[0].normalized).toBe("wizards");
    expect(after.tokens[0].sources).toContain("typo-correction");
    expect(after.tokens[0].sources).not.toContain("final-token-prefix");

    // Moving back restores the original interpretation.
    lemmaArr.length = 0;
    lexArr.push("wizards");
    const restored = run();
    expect(restored.tokens[0].normalized).toBe("wizard");
    expect(restored.tokens[0].sources).toContain("final-token-prefix");
  });

  test("direct lexicon Set same-size swap between calls takes effect", () => {
    const morph = morphology();
    const lexicon = new Set(["wizard"]);
    const run = () => analyzeQuery("wizrd", { plugins: [morph], lexicon });

    expect(run().tokens[0].normalized).toBe("wizard");
    lexicon.delete("wizard");
    lexicon.add("wizzrd");
    expect(run().tokens[0].normalized).toBe("wizzrd");
  });

  test("index title vocabulary same-size swap between prepares takes effect", async () => {
    const engine = new SearchEngine({ plugins: [morphology()] });
    await engine.index([
      { id: "a", title: "Plain Title", body: "ordinary body text about engines" },
    ]);
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizrd");
    expect(engine._index.titleTokenSet.has("plain")).toBe(true);
    engine._index.titleTokenSet.delete("plain");
    engine._index.titleTokenSet.add("wizard");
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizard");
  });

  test("index title vocabulary growth between prepares takes effect", async () => {
    const engine = new SearchEngine({ plugins: [morphology()] });
    await engine.index([
      { id: "a", title: "Plain Title", body: "ordinary body text about engines" },
    ]);
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizrd");
    engine._index.titleTokenSet.add("wizard");
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizard");
  });

  test("plugin fingerprint collision pair (qorzyq/jppzye) swap invalidates scopes", () => {
    // qorzyq and jppzye collide under 32-bit FNV-1a (the pre-fix
    // fingerprint); the 128-bit strong fingerprint must separate them,
    // so swapping one for the other is detected.
    const backing = new Set(["qorzyq"]);
    const plugin = { name: "mutable-dict", lexicon: () => backing };
    const morph = morphology();
    const run = () => analyzeQuery("aorzyq", { plugins: [morph, plugin], lexicon: [] });

    expect(run().tokens[0].normalized).toBe("qorzyq");
    backing.delete("qorzyq");
    backing.add("jppzye");
    // jppzye is distance 4 from aorzyq: no candidate within 2 remains.
    expect(run().tokens[0].normalized).toBe("aorzyq");
  });

  test("direct lexicon Set above the small-hash limit still fingerprint-detects swaps", () => {
    const lexicon = new Set();
    for (let i = 0; i < 6000; i++) lexicon.add(`wordnum${i}zz`);
    lexicon.add("wizard");
    const morph = morphology();
    const run = () => analyzeQuery("wizrd", { plugins: [morph], lexicon });

    expect(run().tokens[0].normalized).toBe("wizard");
    lexicon.delete("wizard");
    lexicon.add("wizzrd");
    expect(run().tokens[0].normalized).toBe("wizzrd");
  });

  test("engine large index sets are snapshots: replace-don't-mutate contract", () => {
    const morph = morphology();
    const title = new Set();
    for (let i = 0; i < 5000; i++) title.add(`titleword${i}zz`);
    title.add("plain");
    const index = { titleTokenSet: title, surfaceVocabulary: new Set(title) };
    const before = resolveIndexVocabScopes(index, [morph]);
    expect(before.lex.has("wizard")).toBe(false);

    // Same-size in-place swap of a >4096-word engine set: snapshot
    // semantics — no effect until the set is replaced or generation bumped.
    title.delete("plain");
    title.add("wizard");
    index.surfaceVocabulary.delete("plain");
    index.surfaceVocabulary.add("wizard");
    const afterSwap = resolveIndexVocabScopes(index, [morph]);
    expect(afterSwap).toBe(before);
    expect(afterSwap.lex.has("wizard")).toBe(false);

    // Replacement (the documented invalidation path) rebuilds.
    index.titleTokenSet = new Set(title);
    index.surfaceVocabulary = new Set(title);
    const afterReplace = resolveIndexVocabScopes(index, [morph]);
    expect(afterReplace).not.toBe(before);
    expect(afterReplace.lex.has("wizard")).toBe(true);

    // Generation bump also forces a rebuild from mutated-in-place sets.
    index.titleTokenSet.delete("wizard");
    index.titleTokenSet.add("warlock");
    index.surfaceVocabulary = index.titleTokenSet;
    index.vocabGeneration = 1;
    const afterGeneration = resolveIndexVocabScopes(index, [morph]);
    expect(afterGeneration).not.toBe(afterReplace);
    expect(afterGeneration.lex.has("warlock")).toBe(true);
  });

  test("identical-content scopes share one lookup object (tiny plugin aliasing)", () => {
    const morph = morphology();
    const title = new Set(["alpha", "beta", "gamma", "wizard"]);
    const index = { titleTokenSet: title, surfaceVocabulary: new Set(title) };
    // Plugin words already present in the title vocabulary: every scope
    // has identical contents and must intern to a single lookup (one set
    // of segment indexes, not five).
    const plugin = {
      name: "tiny",
      lexicon: () => ["wizard"],
      lemmaTableKeys: () => ["wizard"],
    };
    const scopes = resolveIndexVocabScopes(index, [morph, plugin]);
    expect(scopes.spelling).toBe(scopes.lex);
    expect(scopes.typo).toBe(scopes.lex);
    expect(scopes.prefix).toBe(scopes.lex);
    expect(scopes.surface).toBe(scopes.lex);
  });

  test("segment-index word cap falls back to exact scans with identical results", () => {
    const words = ["wizard", "wizzrd", "banana", "searching", "systems"];
    const original = VocabLookup.segmentIndexWordCap;
    try {
      VocabLookup.segmentIndexWordCap = 3;
      const capped = new VocabLookup(words);
      expect(capped.bestEditWithin2("wizrd")).toEqual({ form: "wizard", distance: 1 });
      expect(capped.bestEditWithin2("bananana")).toEqual({ form: "banana", distance: 2 });
      expect(capped.hasNearSingleWord("wizxrd")).toBe(true);
      expect(capped.hasNearSingleWord("zzzzzz")).toBe(false);
    } finally {
      VocabLookup.segmentIndexWordCap = original;
    }
    const uncapped = new VocabLookup(words);
    expect(uncapped.bestEditWithin2("wizrd")).toEqual({ form: "wizard", distance: 1 });
  });

  test("50k synonym keys: tokenize memo stays resident (no clear-all cliff)", () => {
    const lookup = new Map();
    for (let i = 0; i < 50000; i++) lookup.set(`synkey${i}word`, [`target${i}`]);
    const syn = synonyms({});
    syn.lookup = lookup;
    const morph = morphology();
    const run = () => analyzeQuery("synkey49999word", { plugins: [morph, syn], lexicon: [] });

    const warm = run();
    // Explicit authored source stays protected at 50k keys.
    expect(warm.tokens[0].sources).not.toContain("typo-correction");

    const times = [];
    for (let r = 0; r < 5; r++) {
      const t0 = performance.now();
      run();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[times.length >> 1];
    // Pre-fix clear-all measured 122-159 ms warm at 50k keys on the
    // review machine (baseline ~18 ms). Bounded eviction keeps the
    // working set resident; bound leaves generous machine headroom.
    expect(median).toBeLessThan(100);
  }, 30000);
});
