/**
 * Evidence-level differential: fused ranking-evidence facts (packed
 * path internals) vs the extractFeatures oracle, field by field.
 * Mirrors the contract of test/helpers/ranking-evidence-equivalence.js
 * with an independent implementation for this harness.
 *
 * Prerequisites: dist internals + `npm run build:oracles` not required
 * (imports below are production dist modules, incl. the test-only
 * readRankingEvidenceFactsForTest export).
 */
import { buildQueryPlan } from "../../dist/query/queryPlan.js";
import {
  compileRankingEvidencePlan,
  rankingEvidenceEligibilityReason,
} from "../../dist/ranking/evidence/rankingEvidencePlan.js";
import {
  RankingEvidenceSessionPool,
  rankingEvidenceStaticFor,
} from "../../dist/ranking/evidence/rankingEvidenceState.js";
import {
  finalizeRankingEvidence,
  readRankingEvidenceFactsForTest,
} from "../../dist/ranking/evidence/rankingEvidenceFinalize.js";
import {
  retrieveWithRankingEvidence,
  retrieveWithRankingEvidenceAsync,
} from "../../dist/retrieval/retrievers.js";
import { extractFeatures } from "../../dist/features/features.js";
import { scoreFeatures } from "../../dist/ranking/rank.js";

export { RankingEvidenceSessionPool, rankingEvidenceStaticFor, rankingEvidenceEligibilityReason };

export const REPRESENTED_FIELDS = Object.freeze([
  "exactTitleMatch", "exactTitleTokenMatch", "typedSurfaceTitleMatch",
  "titleCoverage", "queryCoverage", "titlePrefixQuality",
  "contextualTitlePrefix", "matchedPrefixTokens", "activeFinalPrefix",
  "completedTitleToken", "unmatchedTitleTokensAfter", "titleSequenceTightness",
  "contextualPrefixQuality", "configuredConceptMatch", "morphologyMatch",
  "typoDistance", "versionMatch", "shortLiteralLeadMatch",
  "dottedSpanComponentTitleMatch", "phraseAdjacency", "bodyLexicalMatch",
  "lexicalConceptCoverage", "coverageConceptCount", "ordinaryEquivalenceBodyMatch",
  "titleTokenCount", "configuredFormEvidence", "configuredFormCoverage",
  "configuredFormBodyMatch", "canonicalKeyTitle", "queryTokenCount",
  "normalizedQueryPhrase", "matchingPhraseKey", "bodyPhraseCount",
  "bodyPhraseFrequency", "titlePhraseFrequency", "summaryPhraseFrequency",
  "exactTitleOrSummaryPhrase", "relationshipStrength", "relationshipType",
  "relationshipSourceId", "retrievalScore", "relevanceKind", "directClass",
]);

function sameValue(left, right) {
  if (!Array.isArray(left) && !Array.isArray(right)) return left === right;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((v, i) => v === right[i]);
}

export function diffFinalizedEvidence(query, hits, finalized) {
  let primitiveMismatches = 0;
  let scoreMismatches = 0;
  const samples = [];
  const note = (sample) => {
    primitiveMismatches += 1;
    if (samples.length < 12) samples.push(sample);
  };
  for (let candidate = 0; candidate < hits.length; candidate++) {
    const actual = readRankingEvidenceFactsForTest(finalized, candidate);
    const oracle = extractFeatures(query, hits[candidate].document, {
      relationship: null,
      retrievalScore: 0,
    });
    for (const field of REPRESENTED_FIELDS) {
      if (!sameValue(actual.features[field], oracle[field])) {
        note({ id: hits[candidate].document.id, field, actual: actual.features[field], oracle: oracle[field] });
      }
    }
    const aField = actual.features.configuredConceptFieldEvidence || {};
    const oField = oracle.configuredConceptFieldEvidence || {};
    if (aField.title !== oField.title || aField.summary !== oField.summary || aField.body !== oField.body) {
      note({ id: hits[candidate].document.id, field: "configuredConceptFieldEvidence", actual: aField, oracle: oField });
    }
    const oracleScore = Number(scoreFeatures(oracle).toFixed(6));
    if (actual.score !== oracleScore) {
      scoreMismatches += 1;
      if (samples.length < 12) {
        samples.push({ id: hits[candidate].document.id, field: "score", actual: actual.score, oracle: oracleScore });
      }
    }
  }
  return { candidates: hits.length, primitiveMismatches, scoreMismatches, samples };
}

export function prepareEvidenceDifferential(engine, rawQuery) {
  const query = engine._prepareQuery(rawQuery);
  const queryPlan = buildQueryPlan(query, engine._index);
  const staticState = rankingEvidenceStaticFor(engine._index);
  const compiled = compileRankingEvidencePlan(staticState, query);
  return { query, queryPlan, staticState, compiled };
}

/**
 * Runs one fused-evidence search on `engine`. Caller owns the session:
 * releaseEvidenceDifferential(run) must be called (or abort on error).
 * Retrieval options default to the aggressive skip set used by the
 * existing equivalence helper, so pruning paths are exercised here and
 * cross-checked against exhaustive lanes at the public-row level.
 */
export function runEvidenceDifferential(engine, rawQuery, {
  pool = new RankingEvidenceSessionPool(),
  retrievalOptions = { skipDuplicatePostingLists: true, exactBlockSkip: { requiredDepth: 10 } },
} = {}) {
  const prepared = prepareEvidenceDifferential(engine, rawQuery);
  if (!prepared.compiled.eligible) {
    return { ...prepared, eligible: false, reason: prepared.compiled.reason, hits: [], finalized: null, diff: null, session: null };
  }
  const session = pool.acquire(prepared.compiled.plan);
  try {
    const hits = retrieveWithRankingEvidence(engine.retriever, prepared.query, engine._index, session, retrievalOptions);
    if (!hits) throw new Error("compiled retriever evidence capability missing");
    const finalized = finalizeRankingEvidence(session, hits, prepared.queryPlan);
    const diff = diffFinalizedEvidence(prepared.query, hits, finalized);
    return { ...prepared, eligible: true, reason: null, session, hits, finalized, diff, retrievalStats: engine.retriever.stats?.() || {} };
  } catch (error) {
    session.abort();
    throw error;
  }
}

export async function runEvidenceDifferentialAsync(engine, rawQuery, pool, retrievalOptions = {
  skipDuplicatePostingLists: true,
  exactBlockSkip: { requiredDepth: 10 },
}) {
  const prepared = prepareEvidenceDifferential(engine, rawQuery);
  if (!prepared.compiled.eligible) {
    return { ...prepared, eligible: false, reason: prepared.compiled.reason, session: null };
  }
  const session = pool.acquire(prepared.compiled.plan);
  try {
    const hits = await retrieveWithRankingEvidenceAsync(engine.retriever, prepared.query, engine._index, session, retrievalOptions);
    if (!hits) throw new Error("compiled retriever evidence capability missing");
    const finalized = finalizeRankingEvidence(session, hits, prepared.queryPlan);
    return { ...prepared, eligible: true, reason: null, session, hits, finalized, diff: diffFinalizedEvidence(prepared.query, hits, finalized) };
  } catch (error) {
    session.abort();
    throw error;
  }
}

export function releaseEvidenceDifferential(run) {
  if (run?.session) run.session.release();
}

export function eligibilityReasonFor(engine, rawQuery) {
  const query = engine._prepareQuery(rawQuery);
  return rankingEvidenceEligibilityReason(query, rankingEvidenceStaticFor(engine._index));
}
