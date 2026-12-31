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

describe("plugin mutation between queries (no stale scopes)", () => {
  test("direct analyzeQuery: lexicon Set add, remove, and same-size swap all take effect", () => {
    const backing = new Set(["wizard"]);
    const plugin = { name: "mutable-dict", lexicon: () => backing };
    const run = () => analyzeQuery("wizrd", { plugins: [morphology(), plugin], lexicon: [] });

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
    const run = () => analyzeQuery("wizrd", { plugins: [morphology(), plugin], lexicon: [] });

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

  test("index title vocabulary growth between prepares takes effect", async () => {
    const engine = new SearchEngine({ plugins: [morphology()] });
    await engine.index([
      { id: "a", title: "Plain Title", body: "ordinary body text about engines" },
    ]);
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizrd");
    engine._index.titleTokenSet.add("wizard");
    expect(engine._prepareQuery("wizrd").tokens[0].normalized).toBe("wizard");
  });
});
