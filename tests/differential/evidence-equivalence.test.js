/**
 * Evidence-level differential: fused ranking-evidence facts vs the
 * extractFeatures oracle (see tests/oracle/evidenceDiff.mjs).
 * Eligible queries must match field-by-field and at 6-decimal score;
 * ineligible queries must report a known fail-closed reason.
 * Prerequisites: npm run build
 */
import { morphology } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { createLaneEngines } from "../oracle/engines.mjs";
import {
  RankingEvidenceSessionPool,
  runEvidenceDifferential,
  runEvidenceDifferentialAsync,
  releaseEvidenceDifferential,
  eligibilityReasonFor,
} from "../oracle/evidenceDiff.mjs";
import { generateCorpus, loadSoftwareLand } from "../oracle/corpora.mjs";
import { compileLexicalIndex } from "../../dist/indexing/lexicalIndex.js";
import { SearchEngine } from "../../dist/index.js";
import { generateQueries, adversarialQuerySet } from "../oracle/queries.mjs";

const KNOWN_REASONS = new Set([
  "compact-index-required", "standalone-recall", "topical-recall", "equivalent-recall",
  "configured-prefix-recall", "version-number-dotted", "bound-contextual-completion",
  "concept-count", "multiple-configured-concepts", "ordinary-phrase-concept",
  "short-literal", "token-shape", "configured-form-shape", "ineligible",
]);

const MINI_DOCS = [
  { id: "a", title: "TLS Guide", body: "transport layer security handshake certificate" },
  { id: "b", title: "VPN Settings", body: "virtual private network tunnel" },
  { id: "c", title: "Searching Indexes", body: "searching the index document" },
  { id: "d", title: "TLS 1.2 Vulnerability", body: "transport layer security version notes" },
];

async function evidenceEngine(documents, plugins) {
  const engines = await createLaneEngines({ documents, plugins });
  return engines["compiled-exhaustive"];
}

describe("ranking-evidence equivalence (evidence-level oracle)", () => {
  let engine;
  let queries;
  const pool = new RankingEvidenceSessionPool();

  beforeAll(async () => {
    const plugins = [
      morphology(),
      compileConfiguredConceptPlugin({
        configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }],
      }),
    ];
    const docs = [
      ...MINI_DOCS,
      ...generateCorpus({ n: 260, dfClass: "mixed", seed: 0xe71d }),
    ];
    engine = await evidenceEngine(docs, plugins);
    queries = [
      ...generateQueries(docs, {
        count: 72,
        seed: 0xe72,
        configuredQueries: ["tls", "transport layer security", "transport layer secur", "searching", "search index"],
      }),
      ...adversarialQuerySet(),
    ];
  });

  test("eligible queries match the feature oracle exactly; ineligible fail closed", () => {
    let eligible = 0;
    let ineligible = 0;
    let candidates = 0;
    const reasons = {};
    for (const q of queries) {
      const run = runEvidenceDifferential(engine, q, { pool });
      try {
        if (!run.eligible) {
          ineligible += 1;
          reasons[run.reason] = (reasons[run.reason] || 0) + 1;
          expect(KNOWN_REASONS.has(run.reason)).toBe(true);
          expect(run.hits).toEqual([]);
          continue;
        }
        eligible += 1;
        candidates += run.diff.candidates;
        expect({ q, primitive: run.diff.primitiveMismatches, score: run.diff.scoreMismatches, samples: run.diff.samples })
          .toEqual({ q, primitive: 0, score: 0, samples: [] });
      } finally {
        releaseEvidenceDifferential(run);
      }
      expect(pool.memory().activeSessions).toBe(0);
    }
    expect(eligible).toBeGreaterThan(0);
    expect(candidates).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleEvidence: { queries: queries.length, eligible, ineligible, candidates, reasons } }));
  }, 300_000);

  test("dotted and numeric queries are version-number-dotted ineligible", () => {
    expect(eligibilityReasonFor(engine, "1.2")).toBe("version-number-dotted");
    expect(eligibilityReasonFor(engine, "2")).toBe("version-number-dotted");
  });

  test("aggressive skip options and exhaustive options retrieve identical hit sets", () => {
    for (const q of ["tls", "transport layer security", "searching", "search"]) {
      const aggressive = runEvidenceDifferential(engine, q, { pool, retrievalOptions: { skipDuplicatePostingLists: true, exactBlockSkip: { requiredDepth: 2 } } });
      const exhaustive = runEvidenceDifferential(engine, q, { pool, retrievalOptions: {} });
      try {
        if (!aggressive.eligible) continue;
        expect(aggressive.diff.primitiveMismatches + aggressive.diff.scoreMismatches).toBe(0);
        expect(exhaustive.diff.primitiveMismatches + exhaustive.diff.scoreMismatches).toBe(0);
        const shape = (hits) => hits.map((h) => `${h.document.id}|${(h.retrievalSources || []).join(",")}`).sort();
        expect(shape(aggressive.hits)).toEqual(shape(exhaustive.hits));
      } finally {
        releaseEvidenceDifferential(aggressive);
        releaseEvidenceDifferential(exhaustive);
      }
    }
  });

  test("async evidence runs match sync candidate counts and diffs", async () => {
    for (const q of ["tls", "searching", "transport layer security"]) {
      const sync = runEvidenceDifferential(engine, q, { pool });
      const asyncRun = await runEvidenceDifferentialAsync(engine, q, pool);
      try {
        expect(asyncRun.eligible).toBe(sync.eligible);
        if (sync.eligible) {
          expect(asyncRun.diff.candidates).toBe(sync.diff.candidates);
          expect(asyncRun.diff.primitiveMismatches + asyncRun.diff.scoreMismatches).toBe(0);
        }
      } finally {
        releaseEvidenceDifferential(sync);
        releaseEvidenceDifferential(asyncRun);
      }
    }
  });

  test("shared pool reuse is stable across repeated eligible queries", () => {
    const q = "transport layer security";
    let firstHits = null;
    for (let i = 0; i < 10; i++) {
      const run = runEvidenceDifferential(engine, q, { pool });
      try {
        expect(run.eligible).toBe(true);
        expect(run.diff.primitiveMismatches + run.diff.scoreMismatches).toBe(0);
        const ids = run.hits.map((h) => h.document.id);
        if (firstHits === null) firstHits = ids;
        expect(ids).toEqual(firstHits);
      } finally {
        releaseEvidenceDifferential(run);
      }
    }
    const mem = pool.memory();
    expect(mem.activeSessions).toBe(0);
    expect(Number.isFinite(mem.retainedBytes)).toBe(true);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleEvidencePool: mem }));
  });
});

describe("ranking-evidence equivalence on Software.Land (frozen corpus)", () => {
  test("first 48 frozen queries: eligible diffs are zero, reasons known", async () => {
    const inputs = loadSoftwareLand();
    const plugins = [
      morphology({ lemmas: inputs.lemmas }),
      compileConfiguredConceptPlugin({ configuredConcepts: inputs.rawConfiguredConcepts }),
    ];
    const lexicalIndex = compileLexicalIndex(inputs.indexedDocuments, { schema: inputs.schema, plugins });
    const engine = SearchEngine.create({
      schema: inputs.schema,
      plugins,
      lexicalIndex,
      documentRelationships: inputs.relationships,
      relationshipStrategy: "hybrid",
      retriever: "indexed",
    });
    await engine.index(inputs.indexedDocuments);
    const pool = new RankingEvidenceSessionPool();
    let eligible = 0;
    let candidates = 0;
    for (const row of inputs.oracleRows.slice(0, 48)) {
      const run = runEvidenceDifferential(engine, row.query, { pool });
      try {
        if (!run.eligible) {
          expect(KNOWN_REASONS.has(run.reason)).toBe(true);
          continue;
        }
        eligible += 1;
        candidates += run.diff.candidates;
        expect({ q: row.query, diff: run.diff }).toEqual({
          q: row.query,
          diff: expect.objectContaining({ primitiveMismatches: 0, scoreMismatches: 0, samples: [] }),
        });
      } finally {
        releaseEvidenceDifferential(run);
      }
    }
    expect(eligible).toBeGreaterThan(0);
    expect(pool.memory().activeSessions).toBe(0);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ oracleEvidenceSoftwareLand: { eligible, candidates } }));
  }, 600_000);
});
