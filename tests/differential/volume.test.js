/**
 * Volume gate for the correctness-oracle harness.
 *
 * Gated by the same RUN_RANKING_EVIDENCE_VOLUME=1 variable as the
 * existing ranking-evidence volume tests (skipped otherwise).
 * Overrides: ORACLE_VOLUME_DOCS (default 25000, cap 1000000),
 * ORACLE_VOLUME_QUERIES (default 120, cap 1000). The 1M preset is a
 * manual run only; CI uses the defaults.
 *
 * Full-scan reference is capped to a query subsample above 5000 docs
 * (full-scan cost is linear per query); indexed lanes run every query.
 * Prerequisites: npm run build && npm run build:oracles
 */
import { morphology } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { createLaneEngines, differentialAcrossLanes, runLane } from "../oracle/engines.mjs";
import { generateCorpus, assertDfClass } from "../oracle/corpora.mjs";
import { generateQueries } from "../oracle/queries.mjs";
import {
  RankingEvidenceSessionPool,
  runEvidenceDifferential,
  releaseEvidenceDifferential,
} from "../oracle/evidenceDiff.mjs";
import { assertRowsEqual } from "../oracle/compare.mjs";

const volumeTest = process.env.RUN_RANKING_EVIDENCE_VOLUME === "1" ? test : test.skip;

function boundedInt(raw, fallback, cap) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, cap);
}

const DOCS = boundedInt(process.env.ORACLE_VOLUME_DOCS, 25000, 1000000);
const QUERIES = boundedInt(process.env.ORACLE_VOLUME_QUERIES, 120, 1000);
const FULLSCAN_SUBSAMPLE = 15;

describe("oracle volume differential", () => {
  volumeTest(
    `${QUERIES} generated queries on ${DOCS} mixed-DF documents agree across lanes + evidence oracle`,
    async () => {
      const documents = generateCorpus({ n: DOCS, dfClass: "mixed", seed: 0x9010 });
      expect(assertDfClass(documents, "mixed").n).toBe(DOCS);
      const plugins = [
        morphology(),
        compileConfiguredConceptPlugin({
          configuredConcepts: [
            { key: "tls", aliases: [["transport", "layer", "security"]] },
            { key: "ide", aliases: [["integrated", "development", "environment"]] },
          ],
        }),
      ];
      const engines = await createLaneEngines({ documents, plugins });
      const queries = generateQueries(documents, {
        count: QUERIES,
        seed: 0x9011,
        configuredQueries: ["tls", "transport layer security", "search index", "integ"],
      });
      expect(queries.length).toBe(QUERIES);

      const indexedLanes = {
        "baseline-default": engines["baseline-default"],
        "compiled-exhaustive": engines["compiled-exhaustive"],
        "compiled-packed": engines["compiled-packed"],
        adaptive: engines.adaptive,
      };
      // differentialAcrossLanes keys its reference off fullscan-ref; run the
      // indexed lanes against compiled-exhaustive by temporarily folding the
      // reference in, then check full-scan on the subsample separately.
      const summary = differentialAcrossLanes(
        { ...indexedLanes, "fullscan-ref": engines["compiled-exhaustive"] },
        queries,
        { limit: 10, relatedLimit: 5 },
      );

      const subsample = DOCS > 5000 ? queries.slice(0, FULLSCAN_SUBSAMPLE) : queries;
      for (const q of subsample) {
        const expected = runLane(engines["fullscan-ref"], "fullscan-ref", q, { limit: 10, relatedLimit: 5 });
        assertRowsEqual(runLane(engines["compiled-packed"], "compiled-packed", q, { limit: 10, relatedLimit: 5 }), expected, `volume-fullscan ${q}`);
      }

      const engine = engines["compiled-exhaustive"];
      const pool = new RankingEvidenceSessionPool();
      let eligible = 0;
      let candidates = 0;
      for (const q of queries.slice(0, Math.min(40, queries.length))) {
        const run = runEvidenceDifferential(engine, q, { pool });
        try {
          if (!run.eligible) continue;
          eligible += 1;
          candidates += run.diff.candidates;
          expect({ q, diff: run.diff }).toEqual({
            q,
            diff: expect.objectContaining({ primitiveMismatches: 0, scoreMismatches: 0 }),
          });
        } finally {
          releaseEvidenceDifferential(run);
        }
      }
      expect(pool.memory().activeSessions).toBe(0);
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({
        oracleVolume: { docs: DOCS, queries: queries.length, ...summary, fullscanSubsample: subsample.length, evidenceEligible: eligible, evidenceCandidates: candidates },
      }));
    },
    1_800_000,
  );
});
