/**
 * Column-backed direct ranking views for the PROD-1 fused evidence path.
 *
 * These adapters are not extractFeatures FeatureVectors. They read finalized
 * numeric columns so builtin ranking/selection/hybrid expansion can run without
 * reconstructing a FeatureVector for every retrieved direct.
 */
import {
  RANKING_FINAL_CANONICAL_KEY_TITLE,
  RANKING_FINAL_CONFIGURED_FORM_BODY,
  RANKING_FINAL_CONTEXTUAL,
  RANKING_FINAL_EXACT_TITLE,
  RANKING_FINAL_EXACT_TITLE_OR_SUMMARY_PHRASE,
  RANKING_FINAL_EXACT_TITLE_TOKEN,
  RANKING_FINAL_MORPHOLOGY,
  RANKING_FINAL_TYPED_SURFACE,
} from "./rankingEvidenceState.js";
import {
  decodeConfiguredConceptMatch,
  decodeDirectClass,
  unpackConfiguredFieldEvidence,
} from "./rankingEvidenceCodec.js";
import { EMPTY_MATCHED_PREFIX_TOKENS } from "../../features/featureDefaults.js";
import type { RankingEvidenceFinalized } from "./rankingEvidenceFinalize.js";
import type {
  DirectClass,
  FeaturedHit,
  FeatureVector,
  RetrievalHit,
} from "../../types.js";

/**
 * Packed column view. Getters are the production ranking adapter; they are not
 * counted as FeatureVector construction.
 */
export class PackedDirectFeatures {
  readonly configuredConceptFieldEvidence: FeatureVector["configuredConceptFieldEvidence"];
  readonly configuredConceptMatch: FeatureVector["configuredConceptMatch"];
  readonly directClass: DirectClass;
  readonly matchingPhraseKey: string | null;
  readonly completedTitleToken: string | null;
  readonly matchedPrefixTokens: string[];
  readonly activeFinalPrefix: string | null;
  readonly normalizedQueryPhrase: string;

  constructor(
    private readonly finalized: RankingEvidenceFinalized,
    private readonly candidate: number
  ) {
    const session = finalized.session;
    const plan = finalized.plan;
    const fieldEvidence = session.finalFieldEvidence[candidate];
    this.configuredConceptFieldEvidence = unpackConfiguredFieldEvidence(fieldEvidence);
    this.configuredConceptMatch = decodeConfiguredConceptMatch(
      session.finalConfiguredClass[candidate]
    );
    this.directClass = decodeDirectClass(session.finalDirectClass[candidate]);
    const matchingPhraseCode = session.finalMatchingPhrase[candidate];
    this.matchingPhraseKey =
      matchingPhraseCode > 0
        ? plan.facts.feature.phraseKeys[matchingPhraseCode - 1]
        : null;
    const contextualCode = session.finalContextualChoice[candidate];
    const contextual = contextualCode ? plan.contextual : null;
    this.completedTitleToken =
      contextual && contextualCode
        ? contextual.final[contextualCode - 1].aligned
        : null;
    this.matchedPrefixTokens = contextual
      ? [...contextual.matchedPrefixTokens]
      : EMPTY_MATCHED_PREFIX_TOKENS;
    this.activeFinalPrefix = contextual?.activeFinalPrefix || null;
    this.normalizedQueryPhrase = plan.facts.feature.primaryPhrase;
  }

  private get flags() {
    return this.finalized.session.finalFlags[this.candidate];
  }

  get exactTitleMatch() {
    return Boolean(this.flags & RANKING_FINAL_EXACT_TITLE);
  }
  get exactTitleTokenMatch() {
    return Boolean(this.flags & RANKING_FINAL_EXACT_TITLE_TOKEN);
  }
  get typedSurfaceTitleMatch() {
    return Boolean(this.flags & RANKING_FINAL_TYPED_SURFACE);
  }
  get titleCoverage() {
    return this.finalized.session.finalTitleCoverage[this.candidate];
  }
  get queryCoverage() {
    return this.finalized.session.finalQueryCoverage[this.candidate];
  }
  get titlePrefixQuality() {
    return this.finalized.session.finalTitlePrefixQuality[this.candidate];
  }
  get contextualTitlePrefix() {
    return Boolean(this.flags & RANKING_FINAL_CONTEXTUAL);
  }
  get unmatchedTitleTokensAfter() {
    return this.finalized.session.finalUnmatchedTitleTokensAfter[this.candidate];
  }
  get titleSequenceTightness() {
    return this.finalized.session.finalTitleSequenceTightness[this.candidate];
  }
  get contextualPrefixQuality() {
    return this.finalized.session.finalContextualPrefixQuality[this.candidate];
  }
  get morphologyMatch() {
    return Boolean(this.flags & RANKING_FINAL_MORPHOLOGY);
  }
  get typoDistance() {
    return this.finalized.session.finalTypoDistance[this.candidate];
  }
  get versionMatch() {
    // Packed eligibility rejects version queries. Not a DEFAULT_FEATURE_VALUES lookup.
    return false as const;
  }
  get shortLiteralLeadMatch() {
    return false;
  }
  get dottedSpanComponentTitleMatch() {
    return false;
  }
  get phraseAdjacency() {
    return this.finalized.session.finalPhraseAdjacency[this.candidate];
  }
  get bodyLexicalMatch() {
    return this.finalized.session.finalBodyLexicalMatch[this.candidate];
  }
  get lexicalConceptCoverage() {
    return this.finalized.session.finalLexicalConceptCoverage[this.candidate];
  }
  get coverageConceptCount() {
    return this.finalized.session.finalCoverageConceptCount[this.candidate];
  }
  get ordinaryEquivalenceBodyMatch() {
    // Packed eligibility rejects equivalent-recall queries.
    return false;
  }
  get titleTokenCount() {
    return this.finalized.session.finalTitleTokenCount[this.candidate];
  }
  get configuredFormEvidence() {
    return this.finalized.session.finalConfiguredFormEvidence[this.candidate];
  }
  get configuredFormCoverage() {
    return this.finalized.session.finalConfiguredFormCoverage[this.candidate];
  }
  get configuredFormBodyMatch() {
    return Boolean(this.flags & RANKING_FINAL_CONFIGURED_FORM_BODY);
  }
  get canonicalKeyTitle() {
    return Boolean(this.flags & RANKING_FINAL_CANONICAL_KEY_TITLE);
  }
  get queryTokenCount() {
    return this.finalized.session.finalQueryTokenCount[this.candidate];
  }
  get bodyPhraseCount() {
    return this.finalized.session.finalBodyPhraseCount[this.candidate];
  }
  get bodyPhraseFrequency() {
    return this.finalized.session.finalBodyPhraseFrequency[this.candidate];
  }
  get titlePhraseFrequency() {
    return this.finalized.session.finalTitlePhraseFrequency[this.candidate];
  }
  get summaryPhraseFrequency() {
    return this.finalized.session.finalSummaryPhraseFrequency[this.candidate];
  }
  get exactTitleOrSummaryPhrase() {
    return Boolean(this.flags & RANKING_FINAL_EXACT_TITLE_OR_SUMMARY_PHRASE);
  }
  get relationshipStrength() {
    // Packed path is direct-only; relationships are a FeatureVector overlay.
    return 0;
  }
  get relationshipType() {
    return null;
  }
  get relationshipSourceId() {
    return null;
  }
  get retrievalScore() {
    return this.finalized.session.finalRetrievalScore[this.candidate];
  }
  get configuredPrefixRecallScore() {
    // Packed eligibility rejects weak configured-prefix recall.
    return 0;
  }
  get relevanceKind() {
    return "direct" as const;
  }
}

export function isPackedDirectFeatures(
  value: unknown
): value is PackedDirectFeatures {
  return value instanceof PackedDirectFeatures;
}

/**
 * Concept masks per packed direct hit (workstream K group wiring).
 * The evidence session owns title/body concept masks per candidate slot
 * (rankingEvidenceState, configured bit ORed at finalize); PackedDirectFeatures
 * does not expose them (production ranking ignores masks), but the groups
 * 27-fact tuples carry them (retrieval hash). Registered by hit identity so
 * downstream expansion appends/reorders cannot misalign slots.
 */
export type PackedDirectMasks = { titleConceptMask: number; bodyConceptMask: number };

const masksByHit = new WeakMap<object, PackedDirectMasks>();

export function packedDirectMasks(hit: FeaturedHit): PackedDirectMasks | undefined {
  return masksByHit.get(hit);
}

export function createPackedDirectHit(
  hit: RetrievalHit,
  finalized: RankingEvidenceFinalized,
  candidate: number
): FeaturedHit {
  const featured: FeaturedHit = {
    ...hit,
    features: new PackedDirectFeatures(finalized, candidate) as unknown as FeatureVector,
    score: finalized.session.finalScore[candidate],
  };
  masksByHit.set(featured, {
    titleConceptMask: finalized.session.titleConceptMask[candidate] as number,
    bodyConceptMask: finalized.session.bodyConceptMask[candidate] as number,
  });
  return featured;
}

export function createPackedDirectHits(
  hits: readonly RetrievalHit[],
  finalized: RankingEvidenceFinalized
): FeaturedHit[] {
  const featured: FeaturedHit[] = new Array(hits.length);
  for (let candidate = 0; candidate < hits.length; candidate++) {
    featured[candidate] = createPackedDirectHit(hits[candidate], finalized, candidate);
  }
  return featured;
}
