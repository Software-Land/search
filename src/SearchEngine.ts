import { analyzeQuery, exactExplicitQueryIntentKeys, suggestTypoForms } from "./query/analyze.js";
// INTEGRATION (Workstream E): per-index vocab scopes for _prepareQuery only.
import { resolveIndexVocabScopes, type VocabLookup } from "./query/vocabLookup.js";
import { analyzeDocument, buildIndex, resolveSchema } from "./indexing/indexDocuments.js";
import {
  buildCorpusStaticPackedStore,
  PACKED_FEATURE_FACTS_PER_SET,
  type CorpusStaticPackedStore,
} from "./indexing/packedStore.js";
import {
  compactIndexFromAnalyzed,
  exactPruningRuntime,
  lexicalAnalyzerIdentity,
  lexicalCorpusFingerprint,
  lexicalHydrationFingerprint,
  LEXICAL_INDEX_FORMAT,
  loadLexicalIndex,
} from "./indexing/lexicalIndex.js";
import { extractFeatures } from "./features/features.js";
import { directBodyOccurrenceCount, retrievalSourcesForDocument } from "./retrieval/retrieve.js";
import { buildQueryPlan } from "./query/queryPlan.js";
import {
  applyCompleteInterpretationCollector,
  COMPLETE_INTERPRETATION_COLLECTOR,
} from "./execution/completeInterpretationCollector.js";
import { searchSessionCapabilities } from "./execution/executionSession.js";
import {
  exhaustiveFeaturePruningStats,
  featureBlockPruningFallbackReason,
  planExactFeaturePruning,
} from "./ranking/exactPruning.js";
import {
  rankCandidates,
  rankCandidatesAsync,
  scoreFeatures,
  selectTopPerBuiltinSignature,
} from "./ranking/rank.js";
import { compileRankingEvidencePlan } from "./ranking/evidence/rankingEvidencePlan.js";
import { RankingEvidenceSessionPool, rankingEvidenceStaticFor } from "./ranking/evidence/rankingEvidenceState.js";
import { finalizeRankingEvidence, finalizeRankingEvidenceAsync } from "./ranking/evidence/rankingEvidenceFinalize.js";
import { COOPERATION, checkpoint, createCooperation, isThenable, type Cooperation } from "./execution/cooperate.js";
import { createPackedDirectHits, isPackedDirectFeatures, packedDirectMasks } from "./ranking/evidence/rankingEvidencePacked.js";
import { packedSearchFallbackReason } from "./ranking/evidence/rankingEvidenceSearch.js";
import { assembleDetailedResult, withPackedSearchMeta } from "./results/resultAssembly.js";
import {
  hasRankingEvidenceRetrieverCapability,
  retrieveWithRankingEvidence,
  retrieveWithRankingEvidenceAsync,
} from "./retrieval/retrievers.js";
import { compareConstraint, constraintsForStrategy, isZeroTermRelatedNeighbor } from "./ranking/constraints.js";
import { adaptPackedLane } from "./groups/packedAdapter.js";
import { buildQueryGroups } from "./groups/queryGroups.js";
import { buildSignatureBuckets } from "./groups/ranking.js";
import { rankGrouped } from "./groups/groupRanking.js";
import { wasmKernelOrNull } from "./groups/kernel/wasm.js";
import { tsKernel } from "./groups/kernel/typescript.js";
import type { GroupEvidenceInput } from "./groups/groupEvidence.js";
import { EVIDENCE_FACT_COUNT } from "./groups/types.js";
import { buildAlignedBlockDiscovery, type AlignedDiscoveryIndex } from "./groups/alignedDiscovery.js";
import { morphology } from "./morphology.js";
import { compileConfiguredConceptPlugin } from "./relationships/configuredConcepts.js";
import { bindMorphologyDerivedEquivalences } from "./query/synonyms.js";
import {
  RelationshipGraph,
  applyRelationshipExpansion,
  pickPrimariesForExpansion,
} from "./relationships/relationships.js";
import { throwIfAborted } from "./cancel.js";
import {
  RELATIONSHIP_STRATEGIES,
  DEFAULT_RELATIONSHIP_STRATEGY,
  validateCreateOptions,
  requireStrategy,
  requireIndexed,
} from "./config.js";
import { ArtifactValidationError, InvalidDocumentError } from "./errors.js";
import type {
  AdaptiveOptions,
  AnalyzedQuery,
  GroupRankingOptions,
  FeaturedHit,
  FeatureVector,
  FinishTimings,
  IndexedDocument,
  QueryAlternative,
  QueryConcept,
  RankedHit,
  RelationshipArtifact,
  RelationshipGraphApi,
  RetrievalHit,
  RetrieveOptions,
  Schema,
  SearchDocument,
  SearchEngineOptions,
  SearchIndex,
  LexicalIndexArtifact,
  SearchOptions,
  SearchPlugin,
  SourcePolicy,
} from "./types.js";

export { RELATIONSHIP_STRATEGIES, DEFAULT_RELATIONSHIP_STRATEGY };

/**
 * FeatureVector fields materialized into producer inputs by the group
 * wiring (superset of GroupEvidenceInput + every field the production
 * predicates classifyDirect/isWeakSingleTokenBodyPack/
 * isEquivalentRecallBodyOnly read). Undefined reads are skipped so
 * absence keeps fail-closed producer semantics.
 */
const GROUP_MATERIALIZED_FIELDS = [
  "exactTitleMatch", "exactTitleTokenMatch", "typedSurfaceTitleMatch", "titleCoverage",
  "queryCoverage", "titlePrefixQuality", "contextualTitlePrefix", "matchedPrefixTokens",
  "activeFinalPrefix", "completedTitleToken", "unmatchedTitleTokensAfter",
  "titleSequenceTightness", "contextualPrefixQuality", "configuredConceptMatch",
  "configuredConceptFieldEvidence", "morphologyMatch", "typoDistance", "versionMatch",
  "shortLiteralLeadMatch", "dottedSpanComponentTitleMatch", "phraseAdjacency",
  "bodyLexicalMatch", "lexicalConceptCoverage", "coverageConceptCount",
  "ordinaryEquivalenceBodyMatch", "titleTokenCount", "configuredFormEvidence",
  "configuredFormCoverage", "configuredFormBodyMatch", "canonicalKeyTitle",
  "queryTokenCount", "normalizedQueryPhrase", "matchingPhraseKey", "bodyPhraseCount",
  "bodyPhraseFrequency", "titlePhraseFrequency", "summaryPhraseFrequency",
  "exactTitleOrSummaryPhrase", "standaloneRecallMatch", "standaloneRecallScore",
  "topicalRecallMatch", "topicalRecallFormCount", "topicalRecallTitleMatch",
  "topicalPrimaryTitleMatch", "topicalRecallPhraseMatch", "topicalRecallScore",
  "equivalentRecallMatch", "equivalentRecallFormCount", "equivalentRecallTitleMatch",
  "equivalentRecallBodyMatch", "equivalentRecallScore",
  "equivalentRecallBodyOccurrenceCount", "directBodyOccurrenceCount",
  "relationshipStrength", "relationshipType", "relationshipSourceId", "retrievalScore",
  "relevanceKind", "directClass", "configuredPrefixRecallScore",
] as const;

function packedFeatureStats(evaluated: number) {
  return {
    mode: "exhaustive" as const,
    documentBlocksVisited: 0,
    documentBlocksSkipped: 0,
    boundedBlocksSkipped: 0,
    postingBlocksVisited: 0,
    postingBlocksSkipped: 0,
    postingEntriesSkipped: 0,
    documentsFullyEvaluated: evaluated,
    documentsBoundRejected: 0,
    signaturesEncountered: 0,
    representativesRetained: 0,
    pruningFallbackReason: null,
  };
}

function missingPhraseFeatured(query: AnalyzedQuery, doc: IndexedDocument): FeaturedHit {
  const retrievalSources = retrievalSourcesForDocument(query, doc);
  return {
    document: doc,
    retrievalSources,
    features: extractFeatures(query, doc, { relationship: null, retrievalScore: 0, retrievalSources }),
  };
}

/** Executed PhraseQuery / PhrasePrefix hits are ranking candidates. Not result-set collapse. */
function unionExecutedClauseHits(
  featured: FeaturedHit[],
  plan: { exactHits: Array<{ document: IndexedDocument }>; prefixHits: Array<{ document: IndexedDocument }> },
  query: AnalyzedQuery
): FeaturedHit[] {
  const seen = new Set(featured.map((hit) => hit.document.id));
  const extra: FeaturedHit[] = [];
  for (const hit of [...plan.exactHits, ...plan.prefixHits]) {
    if (seen.has(hit.document.id)) continue;
    seen.add(hit.document.id);
    extra.push(missingPhraseFeatured(query, hit.document));
  }
  return extra.length ? featured.concat(extra) : featured;
}

type TypoCompanionConcept = QueryConcept & {
  distance: number;
};

type RuntimeRetriever = {
  name?: string;
  exactSignatureSelection?: boolean;
  retrieve: (query: AnalyzedQuery, index: SearchIndex, options?: RetrieveOptions) => RetrievalHit[];
  retrieveAsync?: (
    query: AnalyzedQuery,
    index: SearchIndex,
    options?: RetrieveOptions
  ) => Promise<RetrievalHit[]>;
  prepare?: (index: SearchIndex, extra?: { schema?: Schema; plugins?: SearchPlugin[] }) => void;
  stats?: () => Record<string, unknown>;
};

// INTEGRATION (Workstream E): typo vocabulary is now the cached per-index
// `VocabLookup` scope from `resolveIndexVocabScopes` (title words union
// plugin lexicon/lemma keys of length >= 5) — same membership, prefix, and
// <= 2-edit semantics as the former per-query Set clone + linear scans.

function isKnownOrVocabularyPrefix(token: string, vocabulary: VocabLookup | undefined) {
  if (!vocabulary || !token) return false;
  return vocabulary.has(token) || vocabulary.hasVocabularyPrefix(token);
}

function attachTypoAlternatives(
  query: AnalyzedQuery,
  vocabulary: VocabLookup,
  explicitQueryIntentKeys: Set<string>,
  {
    signal,
    prefixVocabulary,
  }: { signal?: AbortSignal; prefixVocabulary?: VocabLookup } = {}
) {
  const extra: TypoCompanionConcept[] = [];
  const alternatives: QueryAlternative[] = [...(query.alternatives || [])];
  for (const tok of query.tokens) {
    if (!tok) continue;
    if (tok.completedToken || (tok.sources || []).includes("final-token-prefix")) continue;
    const exactExplicitIntent = explicitQueryIntentKeys.has(tok.surface);
    if (
      isKnownOrVocabularyPrefix(tok.normalized, vocabulary) ||
      (prefixVocabulary !== vocabulary && isKnownOrVocabularyPrefix(tok.normalized, prefixVocabulary))
    ) {
      continue;
    }
    const suggestions = suggestTypoForms(tok.normalized, vocabulary, { signal });
    for (const s of suggestions) {
      if (s.form === tok.normalized) continue;
      if (exactExplicitIntent && explicitQueryIntentKeys.has(s.form)) continue;
      extra.push({
        id: s.form,
        kind: "term",
        forms: [s.form],
        provenance: s.provenance,
        distance: s.distance,
      });
      alternatives.push({
        tokens: [s.form],
        source: s.provenance === "edit-distance" ? "typo-correction" : s.provenance,
        confidence: s.distance <= 1 ? 0.85 : 0.6,
      });
    }
  }
  if (!extra.length) return { ...query, alternatives };
  return { ...query, concepts: [...query.concepts, ...extra], alternatives };
}

function resolveGraph(
  relationships: RelationshipArtifact | RelationshipGraphApi | null | undefined
): RelationshipGraphApi {
  if (!relationships) return RelationshipGraph(null);
  if (typeof relationships === "object" && "neighbors" in relationships && typeof relationships.neighbors === "function") {
    return relationships;
  }
  return RelationshipGraph(relationships);
}

function hybridRelatedSources(strategy: string, graph: RelationshipGraphApi) {
  if (strategy !== "hybrid" || graph.empty) return null;
  return (id: string) => graph.has(id);
}

function representativeDepthForOutput(
  ranked: RankedHit[],
  strategy: string,
  {
    limit,
    relatedLimit,
    explain,
  }: { limit: number; relatedLimit: number; explain: boolean }
) {
  const primaryTarget = Math.max(0, limit);
  const relatedTarget = Math.max(0, relatedLimit);
  let primarySeen = 0;
  let relatedSeen = 0;
  const requiredIndexes = new Set<number>();
  for (let i = 0; i < ranked.length; i++) {
    const related = ranked[i].features.relevanceKind === "related";
    const primaryEligible = strategy === "separate" || strategy === "none" ? !related : true;
    if (primaryEligible && primarySeen < primaryTarget) {
      primarySeen += 1;
      requiredIndexes.add(i);
    }
    if (related && relatedSeen < relatedTarget) {
      relatedSeen += 1;
      requiredIndexes.add(i);
    }
    if (primarySeen >= primaryTarget && relatedSeen >= relatedTarget) break;
  }
  if (explain) {
    for (const i of [...requiredIndexes]) {
      if (i + 1 < ranked.length) requiredIndexes.add(i + 1);
    }
  }
  if (requiredIndexes.size === 0) return 0;

  // Public rows expose absolute global rank, and explain mode exposes the
  // immediate global successor. Preserving those values requires the global
  // prefix through the deepest required row. Applying the proven top-R
  // theorem with that exact global depth is the smallest generally valid
  // uniform per-signature requirement; a smaller corpus-specific bucket
  // occupancy could unlock a dominated signature too early.
  const lastRequired = Math.max(...requiredIndexes);
  return lastRequired + 1;
}

export class SearchEngine {
  declare schema: Schema;
  declare plugins: SearchPlugin[];
  declare relationships: RelationshipGraphApi;
  declare lexicalIndex: LexicalIndexArtifact | null;
  declare loadedLexicalIndex: {
    fingerprint: string;
    hydrationFingerprint: string;
    analyzer: string;
    schema: [string, string];
  } | null;
  declare relationshipStrategy: string;
  declare retriever: RuntimeRetriever;
  declare candidateLimit: number | null;
  declare adaptive: AdaptiveOptions;
  declare retrievalScoreWeight: number;
  declare _index: SearchIndex | null;
  declare indexBuildMs: number;
  declare lastSearchMeta: Record<string, unknown> | null;
  declare _rankingEvidencePool: RankingEvidenceSessionPool;
  declare groupRanking: Required<GroupRankingOptions>;
  declare _groupOrdinalById: Map<string, number> | null;
  declare _groupPackedStore: CorpusStaticPackedStore | null;
  declare _groupAlignedIndex: AlignedDiscoveryIndex | null;
  declare _groupAlignedBuildMs: number;

  constructor(options: SearchEngineOptions = {}) {
    const cfg = validateCreateOptions(options);
    this.schema = cfg.schema;
    this.plugins = bindMorphologyDerivedEquivalences(cfg.plugins);
    this.lexicalIndex = cfg.lexicalIndex;
    this.loadedLexicalIndex = null;
    this.relationships = resolveGraph(cfg.relationships);
    this.relationshipStrategy = cfg.relationshipStrategy;
    this.retriever = cfg.retriever;
    this.candidateLimit = cfg.candidateLimit;
    this.adaptive = cfg.adaptive;
    this.retrievalScoreWeight = cfg.retrievalScoreWeight;
    this._index = null;
    this.indexBuildMs = 0;
    this.lastSearchMeta = null;
    this._rankingEvidencePool = new RankingEvidenceSessionPool();
    this.groupRanking = cfg.groupRanking;
    this._groupOrdinalById = null;
    this._groupPackedStore = null;
    this._groupAlignedIndex = null;
    this._groupAlignedBuildMs = 0;
  }

  static create(options?: SearchEngineOptions) {
    return new SearchEngine(options);
  }

  async index(documents: SearchDocument[] | null | undefined) {
    if (documents != null && !Array.isArray(documents)) {
      throw new InvalidDocumentError("index(documents) requires an array", { field: "documents" });
    }
    const t0 = performance.now();
    if (!this.lexicalIndex && this.loadedLexicalIndex && this._index) {
      const resolved = resolveSchema(this.schema);
      const analyzer = lexicalAnalyzerIdentity(this.plugins, { requireIdentified: true });
      const fingerprint = lexicalCorpusFingerprint(documents || [], this.schema);
      const hydrationFingerprint = lexicalHydrationFingerprint(documents || [], this.schema);
      if (
        analyzer !== this.loadedLexicalIndex.analyzer ||
        resolved.titleField !== this.loadedLexicalIndex.schema[0] ||
        resolved.bodyField !== this.loadedLexicalIndex.schema[1] ||
        fingerprint !== this.loadedLexicalIndex.fingerprint ||
        hydrationFingerprint !== this.loadedLexicalIndex.hydrationFingerprint
      ) {
        throw new ArtifactValidationError(
          "Re-index input is incompatible with the consumed lexical index",
          {
            format: LEXICAL_INDEX_FORMAT,
            field:
              fingerprint === this.loadedLexicalIndex.fingerprint &&
              hydrationFingerprint !== this.loadedLexicalIndex.hydrationFingerprint
                ? "hydration.fingerprint"
                : "corpus.fingerprint",
          }
        );
      }
      this._buildGroupIndexState();
      this.indexBuildMs = performance.now() - t0;
      return { documentCount: this._index.documents.length, buildMs: this.indexBuildMs };
    }
    const suppliedLexicalIndex = this.lexicalIndex;
    this._index = suppliedLexicalIndex
      ? loadLexicalIndex(suppliedLexicalIndex, documents || [], this.schema, this.plugins)
      : this.retriever?.name === "full-scan"
        ? buildIndex(documents, this.schema, this.plugins)
        : compactIndexFromAnalyzed(
            buildIndex(documents, this.schema, this.plugins),
            lexicalAnalyzerIdentity(this.plugins)
          );
    this._rankingEvidencePool.reset();
    this._buildGroupIndexState();
    if (this.retriever && typeof this.retriever.prepare === "function") {
      this.retriever.prepare(this._index, { schema: this.schema, plugins: this.plugins });
    }
    // Runtime terms retain only the positional arrays they need. Drop the
    // validated envelope/document tuples so Worker initialization does not
    // permanently keep both serialized and hydrated representations.
    if (suppliedLexicalIndex) {
      this.loadedLexicalIndex = {
        fingerprint: suppliedLexicalIndex.corpus.fingerprint,
        hydrationFingerprint: lexicalHydrationFingerprint(documents || [], this.schema),
        analyzer: suppliedLexicalIndex.compatibility.analyzer,
        schema: [...suppliedLexicalIndex.compatibility.schema],
      };
      this.lexicalIndex = null;
    }
    this.indexBuildMs = performance.now() - t0;
    return { documentCount: this._index.documents.length, buildMs: this.indexBuildMs };
  }

  /**
   * Workstream K group-ready index state (corpus-static):
   * - ordinal map: document id -> ordinal (rank in id-sorted order; the
   *   kernel comparator's final tie-break is ordinal asc == id asc).
   * - one corpus-static packed allocation via packedStore (27-fact stride
   *   asserted authoritative against the groups kernel width).
   * - analyzer-aligned block summaries when groupRanking.alignedSummaries
   *   (skipping itself stays disabled this phase; build cost recorded).
   */
  _buildGroupIndexState() {
    const documents = requireIndexed(this).documents;
    const sortedIds = documents.map((d) => d.id).sort();
    const byId = new Map<string, number>();
    sortedIds.forEach((id, i) => byId.set(id, i));
    this._groupOrdinalById = byId;
    if (PACKED_FEATURE_FACTS_PER_SET !== EVIDENCE_FACT_COUNT) {
      throw new Error(
        `group wiring: packed-store fact stride ${PACKED_FEATURE_FACTS_PER_SET} != groups EVIDENCE_FACT_COUNT ${EVIDENCE_FACT_COUNT}`
      );
    }
    this._groupPackedStore = buildCorpusStaticPackedStore({
      documentCount: documents.length,
      groupCount: 0,
      memberCount: 0,
      bitmapWordCount: 0,
      featureSetCount: 0,
      signatureCount: 0,
    });
    this._groupAlignedIndex = null;
    this._groupAlignedBuildMs = 0;
    if (this.groupRanking.alignedSummaries) {
      const t = performance.now();
      const lemmaFn =
        this.plugins.find((p) => typeof p.lemma === "function")?.lemma || ((t: string) => t);
      const analyzed = documents.map((doc, i) => {
        const a = analyzeDocument(doc, this.schema, { lemma: lemmaFn, index: i });
        return {
          ordinal: byId.get(a.id) as number,
          titleTokens: a.titleTokens,
          titleLemmas: a.titleLemmas,
          bodyTokens: a.bodyTokens,
          bodyLemmas: a.bodyLemmas,
          summaryTokens: a.summaryTokens,
          summaryLemmas: a.summaryLemmas,
          nonStopTitleCount: a.nonStopTitle.length,
          related: false,
        };
      });
      this._groupAlignedIndex = buildAlignedBlockDiscovery(analyzed);
      this._groupAlignedBuildMs = performance.now() - t;
    }
  }

  /**
   * Default OSS API: returns an array. Same ranking as searchDetailed().results.
   */
  search(rawQuery: unknown, opts: SearchOptions = {}) {
    return this._searchDetailedSync(rawQuery, opts, false).results;
  }

  /**
   * Richer API for UIs and debugging. `results` uses the same strategy as search().
   * `related` is always the relationship-derived channel (empty when strategy is none
   * or no graph is configured).
   */
  searchDetailed(rawQuery: unknown, opts: SearchOptions = {}) {
    return this._searchDetailedSync(rawQuery, opts, true);
  }

  async searchAsync(rawQuery: unknown, opts: SearchOptions = {}) {
    return (await this._searchDetailedAsync(rawQuery, opts, false)).results;
  }

  async searchDetailedAsync(rawQuery: unknown, opts: SearchOptions = {}) {
    return this._searchDetailedAsync(rawQuery, opts, true);
  }

  _prepareQuery(rawQuery: unknown, { signal }: { signal?: AbortSignal } = {}) {
    throwIfAborted(signal);
    const index = requireIndexed(this);
    const explicitQueryIntentKeys = exactExplicitQueryIntentKeys(this.plugins);
    // INTEGRATION (Workstream E): cached per-index scopes replace the former
    // per-query title/surface Set clones and typo-vocabulary clone. Scope
    // contents are identical (see query/vocabLookup.ts).
    const vocabScopes = resolveIndexVocabScopes(index, this.plugins);
    let query = analyzeQuery(rawQuery, {
      plugins: this.plugins,
      vocabScopes,
      signal,
    });
    query = attachTypoAlternatives(query, vocabScopes.typo, explicitQueryIntentKeys, {
      signal,
      prefixVocabulary: vocabScopes.surface,
    });
    return query;
  }

  _expandAndFeature(
    retrieved: RetrievalHit[],
    query: AnalyzedQuery,
    strategy: string,
    options: {
      signal?: AbortSignal;
      sourcePolicy?: SourcePolicy;
      exactDiagnostics?: boolean;
      pruningMode?: "auto" | "exhaustive";
      requiredDepth?: number;
      cooperation?: Cooperation | null;
    } = {}
  ) {
    const featureBox: {
      settled: boolean;
      value?: Awaited<ReturnType<SearchEngine["_expandAndFeatureAsync"]>>;
      error?: unknown;
    } = { settled: false };
    const featurePending = this._expandAndFeatureAsync(retrieved, query, strategy, options, featureBox);
    featurePending.catch(() => {});
    if (!featureBox.settled || !featureBox.value) {
      throw featureBox.error ?? new Error("synchronous feature expansion suspended");
    }
    if (featureBox.error) throw featureBox.error;
    return featureBox.value;
  }

  async _expandAndFeatureAsync(
    retrieved: RetrievalHit[],
    query: AnalyzedQuery,
    strategy: string,
    {
      signal,
      sourcePolicy,
      exactDiagnostics = true,
      pruningMode = "auto",
      requiredDepth = 0,
      cooperation = null,
    }: {
      signal?: AbortSignal;
      sourcePolicy?: SourcePolicy;
      exactDiagnostics?: boolean;
      pruningMode?: "auto" | "exhaustive";
      requiredDepth?: number;
      cooperation?: Cooperation | null;
    } = {},
    box: { settled: boolean; value?: any; error?: unknown } | null = null
  ) {
    try {
    throwIfAborted(signal);
    const weight = this.retrievalScoreWeight;
    let maxRet = 0;
    if (weight) {
      for (const hit of retrieved) maxRet = Math.max(maxRet, hit.retrievalScore || 0);
    }
    const retrievalScoreOf = (hit: RetrievalHit) => (weight && maxRet ? weight * ((hit.retrievalScore || 0) / maxRet) : 0);
    const tFeat = performance.now();
    let featureVectorsConstructed = 0;
    const toFeatured = (hit: RetrievalHit): FeaturedHit => ({
      ...hit,
      features: extractFeatures(query, hit.document, {
        relationship: hit.relationship || null,
        retrievalScore: retrievalScoreOf(hit),
        retrievalSources: hit.retrievalSources,
      }),
    });
    const featureHits = (hits: RetrievalHit[]): FeaturedHit[] | Promise<FeaturedHit[]> => {
      if (!cooperation) {
        return hits.map((hit, i) => {
          if (i % 8 === 0) throwIfAborted(signal);
          featureVectorsConstructed += 1;
          return toFeatured(hit);
        });
      }
      const out: FeaturedHit[] = [];
      let i = 0;
      const run = (): FeaturedHit[] | Promise<FeaturedHit[]> => {
        while (i < hits.length) {
          if (i % 8 === 0) {
            const pending = checkpoint(cooperation, signal, 8);
            if (pending) return pending.then(run);
          }
          featureVectorsConstructed += 1;
          out.push(toFeatured(hits[i]));
          i += 1;
        }
        return out;
      };
      return run();
    };
    const mergeFeatured = (...groups: FeaturedHit[][]) => {
      const byId = new Map<string, FeaturedHit>();
      for (const group of groups) {
        for (const hit of group) byId.set(hit.document.id, hit);
      }
      return retrieved
        .map((hit) => byId.get(hit.document.id))
        .filter((hit): hit is FeaturedHit => Boolean(hit));
    };
    const index = requireIndexed(this);
    let pruningStats = exhaustiveFeaturePruningStats(retrieved.length, "disabled");
    let featured: FeaturedHit[];
    const compiledRuntime = exactPruningRuntime(index);
    const retrieverKind = this.retriever.stats?.().kind;
    const fallbackReason = featureBlockPruningFallbackReason({
      session: searchSessionCapabilities({
        exactDiagnostics,
        pruningMode,
        retrievalScoreWeight: weight,
        sourcePolicy,
        rankingEvidenceRetriever: hasRankingEvidenceRetrieverCapability(
          this.retriever as import("./types.js").Retriever
        ),
      }),
      compiledIndexedRetriever:
        Boolean(this.retriever.exactSignatureSelection) && retrieverKind === "compiled-indexed",
      hasExactPruningRuntime: Boolean(compiledRuntime),
      relationshipStrategy: strategy,
    });

    if (fallbackReason || !compiledRuntime) {
      const fallbackFeatured = featureHits(retrieved);
      featured = isThenable(fallbackFeatured) ? await fallbackFeatured : fallbackFeatured;
      pruningStats = exhaustiveFeaturePruningStats(
        retrieved.length,
        fallbackReason || "missing-pruning-extension"
      );
    } else {
      const plan = planExactFeaturePruning({
        retrieved,
        query,
        requiredDepth,
        extension: compiledRuntime.extension,
      });
      if (!plan.bounded.length) {
        const directFeatured = featureHits(retrieved);
        featured = isThenable(directFeatured) ? await directFeatured : directFeatured;
        pruningStats = exhaustiveFeaturePruningStats(
          retrieved.length,
          plan.stats.pruningFallbackReason || "no-provable-candidates"
        );
      } else {
        let unboundedFeatured = featureHits(plan.unbounded);
        if (isThenable(unboundedFeatured)) unboundedFeatured = await unboundedFeatured;
        const constraints = constraintsForStrategy(strategy);
        const primaries =
          strategy === "none"
            ? []
            : pickPrimariesForExpansion(unboundedFeatured, {
                sourcePolicy,
                constraints,
                signal,
              });
        const activeRelationships = primaries.some((primary) =>
          this.relationships.has(primary.document.id)
        );
        if (activeRelationships) {
          let boundedFeatured = featureHits(plan.bounded.map((candidate) => candidate.hit));
          if (isThenable(boundedFeatured)) boundedFeatured = await boundedFeatured;
          featured = mergeFeatured(unboundedFeatured, boundedFeatured);
          pruningStats = exhaustiveFeaturePruningStats(
            retrieved.length,
            "active-relationships"
          );
        } else {
          let retainedFeatured = featureHits(plan.retainedBounded);
          if (isThenable(retainedFeatured)) retainedFeatured = await retainedFeatured;
          featured = mergeFeatured(unboundedFeatured, retainedFeatured);
          pruningStats = plan.stats;
        }
      }
    }
    const featureMs = performance.now() - tFeat;

    const finish = (value: {
      featured: FeaturedHit[];
      applied: { featured: FeaturedHit[]; relatedHits: RetrievalHit[]; primaries: FeaturedHit[] };
      featureMs: number;
      relationshipMs: number;
      pruningStats: typeof pruningStats;
      featureVectorsConstructed: number;
    }) => {
      if (box) {
        box.value = value;
        box.settled = true;
      }
      return value;
    };

    if (strategy === "none") {
      return finish({
        featured,
        applied: { featured, relatedHits: [], primaries: [] },
        featureMs,
        relationshipMs: 0,
        pruningStats,
        featureVectorsConstructed,
      });
    }

    {
      const pending = checkpoint(cooperation, signal, 0);
      if (pending) await pending;
    }
    const tRel = performance.now();
    let applied = applyRelationshipExpansion({
      featured,
      query,
      extractFeatures,
      scoreFeatures,
      index,
      graph: this.relationships,
      sourcePolicy,
      signal,
      constraints: constraintsForStrategy(strategy),
      cooperation,
    });
    if (isThenable(applied)) applied = await applied;
    featured = applied.featured;
    for (const hit of applied.relatedHits) {
      const pending = checkpoint(cooperation, signal, 1);
      if (pending) await pending;
      const features = extractFeatures(query, hit.document, {
        relationship: hit.relationship,
        retrievalSources: hit.retrievalSources,
      });
      featured.push({
        ...hit,
        features,
        score: scoreFeatures(features),
      });
    }
    const relationshipMs = performance.now() - tRel;
    return finish({ featured, applied, featureMs, relationshipMs, pruningStats, featureVectorsConstructed });
    } catch (error) {
      if (box) {
        box.error = error;
        box.settled = true;
      }
      throw error;
    }
  }

  _expandPacked(
    packedDirects: FeaturedHit[],
    query: AnalyzedQuery,
    strategy: string,
    {
      signal,
      sourcePolicy,
      cooperation = null,
    }: {
      signal?: AbortSignal;
      sourcePolicy?: SourcePolicy;
      cooperation?: Cooperation | null;
    } = {}
  ) {
    throwIfAborted(signal);
    const tFeat = performance.now();
    let directFeatureVectorsConstructed = 0;
    let relationshipOnlyFeatureVectorsConstructed = 0;
    let featured = packedDirects;
    const featureMs = performance.now() - tFeat;
    if (strategy === "none") {
      return {
        featured,
        applied: { featured, relatedHits: [], primaries: [] },
        featureMs,
        relationshipMs: 0,
        directFeatureVectorsConstructed,
        relationshipOnlyFeatureVectorsConstructed,
      };
    }

    throwIfAborted(signal);
    const tRel = performance.now();
    const extractDirectOverlay: import("./types.js").ExtractFeaturesFn = (
      overlayQuery,
      document,
      extra
    ) => {
      directFeatureVectorsConstructed += 1;
      return extractFeatures(overlayQuery, document, extra);
    };
    const appliedValue = applyRelationshipExpansion({
      featured,
      query,
      extractFeatures: extractDirectOverlay,
      scoreFeatures,
      index: requireIndexed(this),
      graph: this.relationships,
      sourcePolicy,
      signal,
      constraints: constraintsForStrategy(strategy),
      cooperation,
    });
    const finishApplied = (applied: Exclude<typeof appliedValue, Promise<unknown>>) => {
      featured = applied.featured;
      let i = 0;
      const hits = applied.relatedHits;
      const run = (): ReturnType<typeof finish> | Promise<ReturnType<typeof finish>> => {
        while (i < hits.length) {
          const pending = checkpoint(cooperation, signal, 1);
          if (pending) return pending.then(run);
          const hit = hits[i]!;
          i += 1;
          relationshipOnlyFeatureVectorsConstructed += 1;
          const features = extractFeatures(query, hit.document, {
            relationship: hit.relationship,
            retrievalSources: hit.retrievalSources,
          });
          featured.push({
            ...hit,
            features,
            score: scoreFeatures(features),
          });
        }
        return finish(applied);
      };
      return run();
    };
    const finish = (applied: Exclude<typeof appliedValue, Promise<unknown>>) => {
      const relationshipMs = performance.now() - tRel;
      return {
        featured,
        applied,
        featureMs,
        relationshipMs,
        directFeatureVectorsConstructed,
        relationshipOnlyFeatureVectorsConstructed,
      };
    };
    if (isThenable(appliedValue)) return appliedValue.then(finishApplied);
    return finishApplied(appliedValue);
  }

  _finishPacked(
    ranked: RankedHit[],
    query: AnalyzedQuery,
    strategy: string,
    timings: FinishTimings & {
      rankingEvidenceFallbackReason?: string | null;
      optimizedDirectCandidates?: number;
      directFeatureVectorsConstructed?: number;
      relationshipOnlyFeatureVectorsConstructed?: number;
      groupRanking?: string | null;
      groupFallbackReason?: string | null;
    }
  ) {
    const finished = this._finish(ranked, query, false, strategy, timings);
    const meta = withPackedSearchMeta(finished.meta as Record<string, unknown>, timings);
    this.lastSearchMeta = meta;
    return finished;
  }

  _rankPackedFeatured(
    featured: FeaturedHit[],
    query: AnalyzedQuery,
    plan: ReturnType<typeof buildQueryPlan>,
    strategy: string,
    {
      signal,
      limit,
      relatedLimit,
      cooperation = null,
    }: {
      signal?: AbortSignal;
      limit: number;
      relatedLimit: number;
      cooperation?: Cooperation | null;
    }
  ) {
    const seen = new Set(featured.map((hit) => hit.document.id));
    let extraDirectFeatureVectors = 0;
    for (const hit of [...plan.exactHits, ...plan.prefixHits]) {
      if (seen.has(hit.document.id)) continue;
      seen.add(hit.document.id);
      extraDirectFeatureVectors += 1;
      featured.push(missingPhraseFeatured(query, hit.document));
    }

    // Packed columns do not store this count. Compute the same body measurement
    // the feature-vector path uses, and only once a zero-term neighbor makes
    // the repeated-evidence constraint able to change order. Queries with no
    // such neighbor leave the count uncomputed. The count is not a score term.
    if (featured.some((hit) => isZeroTermRelatedNeighbor(hit.features))) {
      for (const hit of featured) {
        const features = hit.features;
        if (features.relevanceKind === "related") continue;
        if (features.directClass !== "weak" && features.directClass !== "none") continue;
        if (typeof features.directBodyOccurrenceCount === "number") continue;
        features.directBodyOccurrenceCount = directBodyOccurrenceCount(query, hit.document);
      }
    }

    const constraints = constraintsForStrategy(strategy);
    const fullRelatedCount = featured.filter((hit) => hit.features.relevanceKind === "related").length;
    const selectAndRank = (planningRanked: RankedHit[] | null, ranked: RankedHit[], tSelect: number) => {
      let representativeStats: Record<string, unknown> | null = null;
      if (this.retriever.exactSignatureSelection) {
        let representativeDepth = Math.max(0, limit, relatedLimit);
        if (planningRanked) {
          representativeDepth = Math.max(
            representativeDepth,
            representativeDepthForOutput(planningRanked, strategy, { limit, relatedLimit, explain: false })
          );
        }
        const selected = selectTopPerBuiltinSignature(featured, representativeDepth, constraints);
        featured = selected.candidates;
        representativeStats = {
          ...selected.stats,
          outputDepth: representativeDepth,
          plannedFullRanking: false,
        };
      }
      const selectionMs = performance.now() - tSelect;
      const tRank = performance.now();
      const rankMs = () => performance.now() - tRank;
      return {
        featured,
        ranked,
        representativeStats,
        fullRelatedCount,
        selectionMs,
        rankMs: rankMs(),
        extraDirectFeatureVectors,
      };
    };
    const needsPlanningRank = () => {
      if (!this.retriever.exactSignatureSelection) return false;
      const publicDepth = Math.max(0, limit, relatedLimit);
      const hasRelated = fullRelatedCount > 0;
      return publicDepth > 0 && ((relatedLimit > 0 && hasRelated) || (strategy === "separate" && limit > 0 && hasRelated));
    };
    if (!cooperation) {
      const tSelect = performance.now();
      const planningRanked = needsPlanningRank() ? rankCandidates(featured, { constraints, signal }) : null;
      const selected = selectAndRank(planningRanked, [] as RankedHit[], tSelect);
      const tRank = performance.now();
      const ranked = rankCandidates(selected.featured, { constraints, signal });
      selected.ranked = ranked;
      selected.rankMs = performance.now() - tRank;
      return selected;
    }
    return (async () => {
      const tSelect = performance.now();
      const planningRanked = needsPlanningRank()
        ? await rankCandidatesAsync(featured, { constraints, signal, cooperation })
        : null;
      const selected = selectAndRank(planningRanked, [] as RankedHit[], tSelect);
      const tRank = performance.now();
      const ranked = await rankCandidatesAsync(selected.featured, { constraints, signal, cooperation });
      selected.ranked = ranked;
      selected.rankMs = performance.now() - tRank;
      return selected;
    })();
  }

  /**
   * Workstream K: early group eligibility. Decided right after query
   * preparation (before buildQueryPlan) from the same packed-lane gate the
   * packed attempt uses; execution still requires the plan (finalize and
   * phrase extras consume it). Unsupported shapes never reach here because
   * the packed gate already excludes them (full-scan/custom retrievers,
   * weighted retrieval, diagnostics/explain, complete-interpretation).
   */
  _groupEligible(packedGateReason: string | null) {
    return this.groupRanking.enabled && !packedGateReason && this._groupOrdinalById != null;
  }

  /**
   * Mirror of _rankPackedFeatured's pre-steps: plan phrase extras appended
   * in plan order, then the zero-term-neighbor occurrence backfill.
   * Idempotent — the production fallback re-runs its own pre-steps and the
   * seen-set dedups extras already appended here.
   */
  _groupPrepareFeatured(
    featured: FeaturedHit[],
    query: AnalyzedQuery,
    plan: ReturnType<typeof buildQueryPlan>
  ) {
    const seen = new Set(featured.map((hit) => hit.document.id));
    let extraDirectFeatureVectors = 0;
    for (const hit of [...plan.exactHits, ...plan.prefixHits]) {
      if (seen.has(hit.document.id)) continue;
      seen.add(hit.document.id);
      extraDirectFeatureVectors += 1;
      featured.push(missingPhraseFeatured(query, hit.document));
    }
    if (featured.some((hit) => isZeroTermRelatedNeighbor(hit.features))) {
      for (const hit of featured) {
        const features = hit.features as FeatureVector & { directBodyOccurrenceCount?: number };
        if (features.relevanceKind === "related") continue;
        if (features.directClass !== "weak" && features.directClass !== "none") continue;
        if (typeof features.directBodyOccurrenceCount === "number") continue;
        features.directBodyOccurrenceCount = directBodyOccurrenceCount(query, hit.document);
      }
    }
    const fullRelatedCount = featured.filter(
      (hit) => hit.features.relevanceKind === "related"
    ).length;
    return { extraDirectFeatureVectors, fullRelatedCount };
  }

  /**
   * Build packed-adapter candidates in ENCOUNTER order (= featured array
   * order at ranking time: packed directs, related appends, phrase extras).
   * Occurrence is attested compute-always: packed columns do not store
   * directBodyOccurrenceCount, so any missing/non-integer count is computed
   * with the production counter; counts already present came from
   * extractFeatures/finalize computation. Packed directs take concept masks
   * from the evidence session registry and lane-constant zero recall-score
   * fields (packed eligibility rejects those query shapes; mirrors
   * PackedDirectFeatures' constant getters). Appended hits carry mask 0 —
   * the session never computed masks for them and production rows are
   * mask-independent (signature/score exclude masks; only the retrieval
   * hash includes them, which no production output depends on).
   * Producer-ineligible batches throw (GroupEvidenceError) -> caller falls
   * back to production ranking.
   */
  _groupAdapterCandidates(featured: FeaturedHit[], query: AnalyzedQuery) {
    const ordinalById = this._groupOrdinalById;
    if (!ordinalById) throw new Error("group wiring: ordinal map not built (index() required)");
    const hitByOrdinal = new Map<number, FeaturedHit>();
    const candidates = featured.map((hit, encounter) => {
      const ordinal = ordinalById.get(hit.document.id);
      if (ordinal === undefined) {
        throw new Error(`group wiring: document ${hit.document.id} missing from ordinal map`);
      }
      hitByOrdinal.set(ordinal, hit);
      // Materialize by explicit reads: PackedDirectFeatures exposes most
      // fields as prototype getters, which object spread would miss.
      const fv: Record<string, unknown> = {};
      const src = hit.features as unknown as Record<string, unknown>;
      for (const field of GROUP_MATERIALIZED_FIELDS) {
        const v = src[field];
        if (v !== undefined) fv[field] = v;
      }
      let titleConceptMask = 0;
      let bodyConceptMask = 0;
      if (isPackedDirectFeatures(hit.features)) {
        const m = packedDirectMasks(hit);
        if (!m) throw new Error("group wiring: packed direct hit without registered concept masks");
        titleConceptMask = m.titleConceptMask;
        bodyConceptMask = m.bodyConceptMask;
      }
      // Packed-lane eligibility (rankingEvidenceEligibilityReason) rejects
      // standalone/topical/equivalent recall queries, so the recall-score
      // fields and the equivalent-recall occurrence count are lane-constant
      // zero for every hit on this query (packed directs lack the getters;
      // appended extractFeatures hits omit the fields when absent). Filling
      // an absent field with 0 here asserts exactly that eligibility fact.
      fv.standaloneRecallScore ??= 0;
      fv.topicalRecallScore ??= 0;
      fv.equivalentRecallScore ??= 0;
      fv.equivalentRecallBodyOccurrenceCount ??= 0;
      const occ = fv.directBodyOccurrenceCount;
      if (typeof occ !== "number" || !Number.isInteger(occ) || occ < 0) {
        fv.directBodyOccurrenceCount = directBodyOccurrenceCount(query, hit.document);
      }
      fv.occurrenceComputed = true;
      return {
        input: fv as unknown as GroupEvidenceInput,
        ordinal,
        encounter,
        titleConceptMask,
        bodyConceptMask,
      };
    });
    return { candidates, hitByOrdinal };
  }

  _rankGroupedTable(
    table: ReturnType<typeof buildQueryGroups>,
    hitByOrdinal: Map<number, FeaturedHit>,
    strategy: string,
    { signal, limit, relatedLimit, examined }: { signal?: AbortSignal; limit: number; relatedLimit: number; examined: number }
  ) {
    const repHitBySig = new Map<number, FeaturedHit>();
    let maxBucket = 0;
    for (const b of buildSignatureBuckets(table)) {
      repHitBySig.set(b.sigId, hitByOrdinal.get(b.membersEncounter[0] as number) as FeaturedHit);
      if (b.membersEncounter.length > maxBucket) maxBucket = b.membersEncounter.length;
    }
    const strategyConstraints = constraintsForStrategy(strategy);
    const cmpSigs = (a: number, b: number) =>
      compareConstraint(repHitBySig.get(a) as never, repHitBySig.get(b) as never, strategyConstraints).order;
    const certified = this.groupRanking.certified === true;
    const grouped = rankGrouped(table, cmpSigs, {
      limit,
      relatedLimit,
      strategy: strategy as "hybrid" | "separate" | "none",
      signal,
      occurrenceAlwaysComputed: true,
      depthMode: certified ? "certified" : "uniform",
      allowCertifiedDepth: certified,
    });
    if (grouped.mode === "fail-closed") {
      throw new Error(`group wiring: facade fail-closed (${grouped.reasons.join(", ")})`);
    }
    // RankedHit annotations mirror production rankCandidates (rank.ts):
    // rank = full-order position+1 (certified: required-row position+1),
    // constraintVsNext = production compare vs the next ranked hit,
    // constraintMeta cycles from the kernel SCC mirror mapped to rep ids.
    // conflictCount diagnosis is production-graph work not mirrored here
    // (meta-only field; explain is excluded from the group path).
    const constraints = strategyConstraints;
    const annotate = (
      hits: FeaturedHit[],
      cycles: number[][],
      ranks?: readonly number[]
    ): RankedHit[] => {
      const constraintMeta = {
        cycles: cycles.map((cyc) =>
          cyc.map((sigId) => (repHitBySig.get(sigId)?.document.id ?? sigId) as unknown)
        ),
        conflictCount: 0,
      };
      return hits.map((c, i) => ({
        ...c,
        // Production rankCandidates overwrites every candidate's score with
        // the 6dp-rounded scoreFeatures value; mirror it exactly (related
        // hits/extras carry the raw unrounded result until ranking).
        score: Number(scoreFeatures(c.features as never).toFixed(6)),
        rank: ranks ? (ranks[i] as number) : i + 1,
        constraintVsNext:
          i + 1 < hits.length
            ? compareConstraint(c as never, hits[i + 1] as never, constraints)
            : { order: 0, applied: [], conflict: false, resolution: "unordered" as const },
        constraintMeta: constraintMeta as RankedHit["constraintMeta"],
      }));
    };
    if (grouped.mode === "uniform") {
      const hits = grouped.order.ordinals.map((o) => hitByOrdinal.get(o) as FeaturedHit);
      const ranked = annotate(hits, grouped.order.cycles);
      return {
        ranked,
        groupMode: "uniform" as const,
        representativeStats: {
          exact: true,
          requestedDepth: grouped.uniformDepth,
          outputDepth: grouped.uniformDepth,
          plannedFullRanking: false,
          examined,
          signatures: table.signatureCount,
          retained: ranked.length,
          maxRepresentativesPerSignature: maxBucket,
          fallback: "none",
          grouped: true,
        },
      };
    }
    const hits = grouped.certified.rows.map((r) => hitByOrdinal.get(r.ordinal) as FeaturedHit);
    const ranked = annotate(hits, [], grouped.certified.rows.map((r) => r.rank));
    return {
      ranked,
      groupMode: "certified" as const,
      representativeStats: {
        exact: true,
        requestedDepth: grouped.certified.uniformDepth,
        outputDepth: grouped.certified.uniformDepth,
        plannedFullRanking: false,
        examined,
        signatures: grouped.certified.signatureCount,
        retained: grouped.certified.materializedTotal,
        maxRepresentativesPerSignature: maxBucket,
        fallback: "none",
        grouped: true,
        exhausted: grouped.certified.exhausted,
      },
    };
  }

  _rankGroupedFeatured(
    featured: FeaturedHit[],
    query: AnalyzedQuery,
    plan: ReturnType<typeof buildQueryPlan>,
    strategy: string,
    { signal, limit, relatedLimit }: { signal?: AbortSignal; limit: number; relatedLimit: number }
  ) {
    const tSelect = performance.now();
    const { extraDirectFeatureVectors, fullRelatedCount } = this._groupPrepareFeatured(
      featured,
      query,
      plan
    );
    throwIfAborted(signal);
    const { candidates, hitByOrdinal } = this._groupAdapterCandidates(featured, query);
    const adapted = adaptPackedLane(candidates);
    const kernel = this.groupRanking.wasm ? wasmKernelOrNull() ?? tsKernel : tsKernel;
    const table = buildQueryGroups(adapted.facts, adapted.ordinals, featured.length, kernel, signal);
    const selectionMs = performance.now() - tSelect;
    const tRank = performance.now();
    const rankedPack = this._rankGroupedTable(table, hitByOrdinal, strategy, {
      signal,
      limit,
      relatedLimit,
      examined: featured.length,
    });
    throwIfAborted(signal);
    return {
      featured,
      ranked: rankedPack.ranked,
      representativeStats: rankedPack.representativeStats,
      fullRelatedCount,
      selectionMs,
      rankMs: performance.now() - tRank,
      extraDirectFeatureVectors,
      groupMode: rankedPack.groupMode as string,
    };
  }

  async _rankGroupedFeaturedAsync(
    featured: FeaturedHit[],
    query: AnalyzedQuery,
    plan: ReturnType<typeof buildQueryPlan>,
    strategy: string,
    {
      signal,
      limit,
      relatedLimit,
      cooperation,
    }: { signal?: AbortSignal; limit: number; relatedLimit: number; cooperation: Cooperation }
  ) {
    const tSelect = performance.now();
    const { extraDirectFeatureVectors, fullRelatedCount } = this._groupPrepareFeatured(
      featured,
      query,
      plan
    );
    {
      const pending = checkpoint(cooperation, signal, 0);
      if (pending) await pending;
    }
    const { candidates, hitByOrdinal } = this._groupAdapterCandidates(featured, query);
    const adapted = adaptPackedLane(candidates);
    throwIfAborted(signal);
    const kernel = this.groupRanking.wasm ? wasmKernelOrNull() ?? tsKernel : tsKernel;
    const table = buildQueryGroups(adapted.facts, adapted.ordinals, featured.length, kernel, signal);
    {
      const pending = checkpoint(cooperation, signal, 0);
      if (pending) await pending;
    }
    const selectionMs = performance.now() - tSelect;
    const tRank = performance.now();
    const rankedPack = this._rankGroupedTable(table, hitByOrdinal, strategy, {
      signal,
      limit,
      relatedLimit,
      examined: featured.length,
    });
    throwIfAborted(signal);
    return {
      featured,
      ranked: rankedPack.ranked,
      representativeStats: rankedPack.representativeStats,
      fullRelatedCount,
      selectionMs,
      rankMs: performance.now() - tRank,
      extraDirectFeatureVectors,
      groupMode: rankedPack.groupMode as string,
    };
  }

  _searchPackedSync(
    query: AnalyzedQuery,
    plan: ReturnType<typeof buildQueryPlan>,
    opts: SearchOptions,
    strategy: string,
    retrieveOpts: {
      signal?: AbortSignal;
      candidateLimit?: number | null;
      skipDuplicatePostingLists?: boolean;
      exactBlockSkip: Exclude<RetrieveOptions["exactBlockSkip"], undefined>;
    },
    t0: number,
    useGroups = false
  ) {
    const compiled = compileRankingEvidencePlan(rankingEvidenceStaticFor(requireIndexed(this)), query);
    if (!compiled.eligible || !compiled.plan) return null;
    const session = this._rankingEvidencePool.acquire(compiled.plan);
    try {
      const tRetrieve = performance.now();
      const retrieved = retrieveWithRankingEvidence(
        this.retriever as import("./types.js").Retriever,
        query,
        requireIndexed(this),
        session,
        retrieveOpts
      );
      const retrieveMs = performance.now() - tRetrieve;
      if (!retrieved) {
        session.abort();
        return null;
      }
      const tFeat = performance.now();
      const finalized = finalizeRankingEvidence(session, retrieved, plan);
      const packedDirects = createPackedDirectHits(retrieved, finalized);
      const packedMs = performance.now() - tFeat;
      const {
        limit = 10,
        relatedLimit = 5,
        sourcePolicy = "top1-strong",
        signal,
      } = opts;
      const expandedValue = this._expandPacked(packedDirects, query, strategy, {
        signal,
        sourcePolicy,
      });
      if (isThenable(expandedValue)) throw new Error("synchronous packed expansion suspended");
      const expanded = expandedValue;
      let rankedPack: {
        featured: FeaturedHit[];
        ranked: RankedHit[];
        representativeStats: Record<string, unknown> | null;
        fullRelatedCount: number;
        selectionMs: number;
        rankMs: number;
        extraDirectFeatureVectors: number;
        groupMode?: string;
      };
      let groupFallbackReason: string | null = null;
      if (useGroups) {
        try {
          rankedPack = this._rankGroupedFeatured(expanded.featured, query, plan, strategy, {
            signal,
            limit,
            relatedLimit,
          });
        } catch (groupError) {
          if (signal?.aborted) throw groupError;
          groupFallbackReason =
            groupError instanceof Error ? groupError.message : String(groupError);
          const rankedPackValue = this._rankPackedFeatured(expanded.featured, query, plan, strategy, {
            signal,
            limit,
            relatedLimit,
          });
          if (isThenable(rankedPackValue)) throw new Error("synchronous packed ranking suspended");
          rankedPack = rankedPackValue;
        }
      } else {
        const rankedPackValue = this._rankPackedFeatured(expanded.featured, query, plan, strategy, {
          signal,
          limit,
          relatedLimit,
        });
        if (isThenable(rankedPackValue)) throw new Error("synchronous packed ranking suspended");
        rankedPack = rankedPackValue;
      }
      const finished = this._finishPacked(rankedPack.ranked, query, strategy, {
        limit,
        relatedLimit,
        retrieveMs,
        featureMs: packedMs + expanded.featureMs,
        relationshipMs: expanded.relationshipMs,
        selectionMs: rankedPack.selectionMs,
        rankMs: rankedPack.rankMs,
        totalMs: performance.now() - t0,
        candidateCount: rankedPack.featured.length,
        relationshipExpanded: expanded.applied.relatedHits.length,
        relatedCount: rankedPack.fullRelatedCount,
        primaryId: expanded.applied.primaries[0]?.document?.id || null,
        primaryIds: expanded.applied.primaries.map((p) => p.document.id),
        matchCount: retrieved.length,
        representativeStats: rankedPack.representativeStats,
        diagnosticRanked: null,
        pruningStats: packedFeatureStats(
          expanded.directFeatureVectorsConstructed +
            expanded.relationshipOnlyFeatureVectorsConstructed +
            rankedPack.extraDirectFeatureVectors
        ),
        featureVectorsConstructed:
          expanded.directFeatureVectorsConstructed +
          expanded.relationshipOnlyFeatureVectorsConstructed +
          rankedPack.extraDirectFeatureVectors,
        rankingEvidenceFallbackReason: null,
        optimizedDirectCandidates: packedDirects.filter((hit) =>
          isPackedDirectFeatures(hit.features)
        ).length,
        directFeatureVectorsConstructed:
          expanded.directFeatureVectorsConstructed + rankedPack.extraDirectFeatureVectors,
        relationshipOnlyFeatureVectorsConstructed:
          expanded.relationshipOnlyFeatureVectorsConstructed,
        groupRanking: rankedPack.groupMode ?? null,
        groupFallbackReason,
      });
      session.release();
      return finished;
    } catch (error) {
      session.abort();
      throw error;
    }
  }

  async _searchPackedAsync(
    query: AnalyzedQuery,
    plan: ReturnType<typeof buildQueryPlan>,
    opts: SearchOptions,
    strategy: string,
    retrieveOpts: {
      signal?: AbortSignal;
      candidateLimit?: number | null;
      skipDuplicatePostingLists?: boolean;
      exactBlockSkip: Exclude<RetrieveOptions["exactBlockSkip"], undefined>;
    },
    t0: number,
    cooperation: Cooperation,
    useGroups = false
  ) {
    const compiled = compileRankingEvidencePlan(rankingEvidenceStaticFor(requireIndexed(this)), query);
    if (!compiled.eligible || !compiled.plan) return null;
    const session = this._rankingEvidencePool.acquire(compiled.plan);
    try {
      const tRetrieve = performance.now();
      const retrieved = await retrieveWithRankingEvidenceAsync(
        this.retriever as import("./types.js").Retriever,
        query,
        requireIndexed(this),
        session,
        retrieveOpts
      );
      const retrieveMs = performance.now() - tRetrieve;
      if (!retrieved) {
        session.abort();
        return null;
      }
      {
        const pending = checkpoint(cooperation, retrieveOpts.signal, 0);
        if (pending) await pending;
      }
      const tFeat = performance.now();
      const finalized = await finalizeRankingEvidenceAsync(session, retrieved, plan, retrieveOpts.signal, cooperation);
      const packedDirects = createPackedDirectHits(retrieved, finalized);
      const packedMs = performance.now() - tFeat;
      const {
        limit = 10,
        relatedLimit = 5,
        sourcePolicy = "top1-strong",
        signal,
      } = opts;
      const expandedValue = this._expandPacked(packedDirects, query, strategy, {
        signal,
        sourcePolicy,
        cooperation,
      });
      const expanded = isThenable(expandedValue) ? await expandedValue : expandedValue;
      {
        const pending = checkpoint(cooperation, signal, 0);
        if (pending) await pending;
      }
      let rankedPack: {
        featured: FeaturedHit[];
        ranked: RankedHit[];
        representativeStats: Record<string, unknown> | null;
        fullRelatedCount: number;
        selectionMs: number;
        rankMs: number;
        extraDirectFeatureVectors: number;
        groupMode?: string;
      };
      let groupFallbackReason: string | null = null;
      if (useGroups) {
        try {
          rankedPack = await this._rankGroupedFeaturedAsync(expanded.featured, query, plan, strategy, {
            signal,
            limit,
            relatedLimit,
            cooperation,
          });
        } catch (groupError) {
          if (signal?.aborted) throw groupError;
          groupFallbackReason =
            groupError instanceof Error ? groupError.message : String(groupError);
          const rankedPackValue = this._rankPackedFeatured(expanded.featured, query, plan, strategy, {
            signal,
            limit,
            relatedLimit,
            cooperation,
          });
          rankedPack = isThenable(rankedPackValue) ? await rankedPackValue : rankedPackValue;
        }
      } else {
        const rankedPackValue = this._rankPackedFeatured(expanded.featured, query, plan, strategy, {
          signal,
          limit,
          relatedLimit,
          cooperation,
        });
        rankedPack = isThenable(rankedPackValue) ? await rankedPackValue : rankedPackValue;
      }
      throwIfAborted(signal);
      const finished = this._finishPacked(rankedPack.ranked, query, strategy, {
        limit,
        relatedLimit,
        retrieveMs,
        featureMs: packedMs + expanded.featureMs,
        relationshipMs: expanded.relationshipMs,
        selectionMs: rankedPack.selectionMs,
        rankMs: rankedPack.rankMs,
        totalMs: performance.now() - t0,
        candidateCount: rankedPack.featured.length,
        relationshipExpanded: expanded.applied.relatedHits.length,
        relatedCount: rankedPack.fullRelatedCount,
        primaryId: expanded.applied.primaries[0]?.document?.id || null,
        primaryIds: expanded.applied.primaries.map((p) => p.document.id),
        matchCount: retrieved.length,
        representativeStats: rankedPack.representativeStats,
        diagnosticRanked: null,
        pruningStats: packedFeatureStats(
          expanded.directFeatureVectorsConstructed +
            expanded.relationshipOnlyFeatureVectorsConstructed +
            rankedPack.extraDirectFeatureVectors
        ),
        featureVectorsConstructed:
          expanded.directFeatureVectorsConstructed +
          expanded.relationshipOnlyFeatureVectorsConstructed +
          rankedPack.extraDirectFeatureVectors,
        rankingEvidenceFallbackReason: null,
        optimizedDirectCandidates: packedDirects.filter((hit) =>
          isPackedDirectFeatures(hit.features)
        ).length,
        directFeatureVectorsConstructed:
          expanded.directFeatureVectorsConstructed + rankedPack.extraDirectFeatureVectors,
        relationshipOnlyFeatureVectorsConstructed:
          expanded.relationshipOnlyFeatureVectorsConstructed,
        groupRanking: rankedPack.groupMode ?? null,
        groupFallbackReason,
      });
      session.release();
      return finished;
    } catch (error) {
      session.abort();
      throw error;
    }
  }


  _finish(ranked: RankedHit[], query: AnalyzedQuery, explain: boolean, strategy: string, timings: FinishTimings) {
    const finished = assembleDetailedResult({
      ranked,
      query,
      explain,
      strategy,
      timings,
      retrievalStats: this.retriever?.stats?.() || {},
      indexBuildMs: this.indexBuildMs || 0,
      retrieverName: this.retriever?.name || "indexed-lexical",
    });
    this.lastSearchMeta = finished.meta;
    return finished;
  }

  _searchDetailedSync(
    rawQuery: unknown,
    opts: SearchOptions = {},
    exactDiagnostics = true,
    pruningMode: "auto" | "exhaustive" = "auto",
    skipDuplicatePostingLists?: boolean
  ) {
    const {
      limit = 10,
      explain = false,
      relationshipStrategy,
      relatedLimit = 5,
      sourcePolicy = "top1-strong",
      signal,
    } = opts;
    throwIfAborted(signal);
    const strategy =
      relationshipStrategy == null
        ? this.relationshipStrategy
        : requireStrategy(relationshipStrategy);
    const t0 = performance.now();
    const query = this._prepareQuery(rawQuery, { signal });
    const index = requireIndexed(this);
    // Early eligibility (pre-plan): packed-lane gate + group wiring state.
    const packedGateReason = packedSearchFallbackReason({
      exactDiagnostics,
      pruningMode,
      retrievalScoreWeight: this.retrievalScoreWeight,
      sourcePolicy,
      retriever: this.retriever as import("./types.js").Retriever,
      opts,
      query,
      index,
    });
    const groupEligible = this._groupEligible(packedGateReason);
    const plan = buildQueryPlan(query, index);

    const publicDepth = Math.max(0, limit, relatedLimit);
    const initialRepresentativeDepth =
      publicDepth + (explain && publicDepth > 0 ? 1 : 0);
    const retrieveOpts = {
      signal,
      candidateLimit: opts.candidateLimit || this.candidateLimit,
      skipDuplicatePostingLists:
        skipDuplicatePostingLists ??
        (this.retrievalScoreWeight === 0 && pruningMode === "auto" && !exactDiagnostics),
      exactBlockSkip: (
        !exactDiagnostics &&
        pruningMode === "auto" &&
        this.retrievalScoreWeight === 0 &&
        sourcePolicy !== "all-strong"
          ? {
              requiredDepth: initialRepresentativeDepth,
              relatedExpansionSources: hybridRelatedSources(strategy, this.relationships),
            }
          : false
      ) as Exclude<RetrieveOptions["exactBlockSkip"], undefined>,
    };
    if (!packedGateReason) {
      const packed = this._searchPackedSync(query, plan, opts, strategy, retrieveOpts, t0, groupEligible);
      if (packed) return packed;
    }

    const tRetrieve = performance.now();
    const retrieved = this.retriever.retrieve(query, index, retrieveOpts);
    const retrieveMs = performance.now() - tRetrieve;

    const expanded = this._expandAndFeature(retrieved, query, strategy, {
      signal,
      sourcePolicy,
      exactDiagnostics,
      pruningMode,
      requiredDepth: initialRepresentativeDepth,
    });
    let featured = unionExecutedClauseHits(expanded.featured, plan, query);
    const { applied, featureMs, relationshipMs, pruningStats, featureVectorsConstructed } = expanded;
    if (opts.resultCollector === COMPLETE_INTERPRETATION_COLLECTOR) {
      featured = applyCompleteInterpretationCollector(
        featured,
        plan,
        index,
        (doc) => missingPhraseFeatured(query, doc),
        query
      ).featured;
    }

    const constraints = constraintsForStrategy(strategy);
    let representativeStats: Record<string, unknown> | null = null;
    let planningRanked: RankedHit[] | null = null;
    const fullRelatedCount = featured.filter((hit) => hit.features.relevanceKind === "related").length;
    const tSelect = performance.now();
    if (this.retriever.exactSignatureSelection) {
      if (exactDiagnostics) {
        planningRanked = rankCandidates(featured, { constraints, signal });
      }
      let representativeDepth = publicDepth + (explain && publicDepth > 0 ? 1 : 0);
      const hasRelated = fullRelatedCount > 0;
      if (
        publicDepth > 0 &&
        (explain || (relatedLimit > 0 && hasRelated) || (strategy === "separate" && limit > 0 && hasRelated))
      ) {
        planningRanked ||= rankCandidates(featured, { constraints, signal });
        representativeDepth = Math.max(
          representativeDepth,
          representativeDepthForOutput(planningRanked, strategy, { limit, relatedLimit, explain })
        );
      }
      const selected = selectTopPerBuiltinSignature(featured, representativeDepth, constraints);
      featured = selected.candidates;
      representativeStats = {
        ...selected.stats,
        outputDepth: representativeDepth,
        plannedFullRanking: Boolean(planningRanked),
      };
    }
    const selectionMs = performance.now() - tSelect;

    const tRank = performance.now();
    const ranked = rankCandidates(featured, { constraints, signal });
    if (planningRanked?.[0]?.constraintMeta) {
      for (const hit of ranked) hit.constraintMeta = planningRanked[0].constraintMeta;
    }
    const rankMs = performance.now() - tRank;

    return this._finish(ranked, query, explain, strategy, {
      limit,
      relatedLimit,
      retrieveMs,
      featureMs,
      relationshipMs,
      selectionMs,
      rankMs,
      totalMs: performance.now() - t0,
      candidateCount: featured.length,
      relationshipExpanded: applied.relatedHits.length,
      relatedCount: fullRelatedCount,
      primaryId: applied.primaries[0]?.document?.id || null,
      primaryIds: applied.primaries.map((p) => p.document.id),
      matchCount: retrieved.length,
      representativeStats,
      diagnosticRanked: exactDiagnostics ? planningRanked : null,
      pruningStats,
      featureVectorsConstructed,
    });
  }

  async _searchDetailedAsync(
    rawQuery: unknown,
    opts: SearchOptions = {},
    exactDiagnostics = true,
    pruningMode: "auto" | "exhaustive" = "auto",
    skipDuplicatePostingLists?: boolean
  ) {
    const {
      limit = 10,
      explain = false,
      relationshipStrategy,
      relatedLimit = 5,
      sourcePolicy = "top1-strong",
      signal,
    } = opts;
    throwIfAborted(signal);
    await Promise.resolve();
    throwIfAborted(signal);
    const cooperation = createCooperation();
    const strategy =
      relationshipStrategy == null
        ? this.relationshipStrategy
        : requireStrategy(relationshipStrategy);
    const t0 = performance.now();
    const query = this._prepareQuery(rawQuery, { signal });
    const index = requireIndexed(this);
    // Early eligibility (pre-plan): packed-lane gate + group wiring state.
    const packedGateReason = packedSearchFallbackReason({
      exactDiagnostics,
      pruningMode,
      retrievalScoreWeight: this.retrievalScoreWeight,
      sourcePolicy,
      retriever: this.retriever as import("./types.js").Retriever,
      opts,
      query,
      index,
    });
    const groupEligible = this._groupEligible(packedGateReason);
    const plan = buildQueryPlan(query, index);
    {
      const pending = checkpoint(cooperation, signal, 0);
      if (pending) await pending;
    }

    const publicDepth = Math.max(0, limit, relatedLimit);
    const initialRepresentativeDepth =
      publicDepth + (explain && publicDepth > 0 ? 1 : 0);
    const retrieveOpts = {
      signal,
      candidateLimit: opts.candidateLimit || this.candidateLimit,
      skipDuplicatePostingLists:
        skipDuplicatePostingLists ??
        (this.retrievalScoreWeight === 0 && pruningMode === "auto" && !exactDiagnostics),
      exactBlockSkip: (
        !exactDiagnostics &&
        pruningMode === "auto" &&
        this.retrievalScoreWeight === 0 &&
        sourcePolicy !== "all-strong"
          ? {
              requiredDepth: initialRepresentativeDepth,
              relatedExpansionSources: hybridRelatedSources(strategy, this.relationships),
            }
          : false
      ) as Exclude<RetrieveOptions["exactBlockSkip"], undefined>,
    };
    (retrieveOpts as { [COOPERATION]?: Cooperation })[COOPERATION] = cooperation;
    if (!packedGateReason) {
      const packed = await this._searchPackedAsync(query, plan, opts, strategy, retrieveOpts, t0, cooperation, groupEligible);
      if (packed) return packed;
    }
    const tRetrieve = performance.now();
    const retrieved =
      typeof this.retriever.retrieveAsync === "function"
        ? await this.retriever.retrieveAsync(query, index, retrieveOpts)
        : this.retriever.retrieve(query, index, retrieveOpts);
    throwIfAborted(signal);
    const retrieveMs = performance.now() - tRetrieve;

    {
      const pending = checkpoint(cooperation, signal, 0);
      if (pending) await pending;
    }

    const expanded = await this._expandAndFeatureAsync(retrieved, query, strategy, {
      signal,
      sourcePolicy,
      exactDiagnostics,
      pruningMode,
      requiredDepth: initialRepresentativeDepth,
      cooperation,
    });
    let featured = unionExecutedClauseHits(expanded.featured, plan, query);
    const { applied, featureMs, relationshipMs, pruningStats, featureVectorsConstructed } = expanded;
    if (opts.resultCollector === COMPLETE_INTERPRETATION_COLLECTOR) {
      featured = applyCompleteInterpretationCollector(
        featured,
        plan,
        index,
        (doc) => missingPhraseFeatured(query, doc),
        query
      ).featured;
    }

    {
      const pending = checkpoint(cooperation, signal, 0);
      if (pending) await pending;
    }

    const constraints = constraintsForStrategy(strategy);
    let representativeStats: Record<string, unknown> | null = null;
    let planningRanked: RankedHit[] | null = null;
    const fullRelatedCount = featured.filter((hit) => hit.features.relevanceKind === "related").length;
    const tSelect = performance.now();
    if (this.retriever.exactSignatureSelection) {
      if (exactDiagnostics) {
        planningRanked = await rankCandidatesAsync(featured, { constraints, signal, cooperation });
      }
      let representativeDepth = publicDepth + (explain && publicDepth > 0 ? 1 : 0);
      const hasRelated = fullRelatedCount > 0;
      if (
        publicDepth > 0 &&
        (explain || (relatedLimit > 0 && hasRelated) || (strategy === "separate" && limit > 0 && hasRelated))
      ) {
        planningRanked ||= await rankCandidatesAsync(featured, { constraints, signal, cooperation });
        representativeDepth = Math.max(
          representativeDepth,
          representativeDepthForOutput(planningRanked, strategy, { limit, relatedLimit, explain })
        );
      }
      const selected = selectTopPerBuiltinSignature(featured, representativeDepth, constraints);
      featured = selected.candidates;
      representativeStats = {
        ...selected.stats,
        outputDepth: representativeDepth,
        plannedFullRanking: Boolean(planningRanked),
      };
    }
    const selectionMs = performance.now() - tSelect;

    const tRank = performance.now();
    const ranked = await rankCandidatesAsync(featured, { constraints, signal, cooperation });
    if (planningRanked?.[0]?.constraintMeta) {
      for (const hit of ranked) hit.constraintMeta = planningRanked[0].constraintMeta;
    }
    const rankMs = performance.now() - tRank;

    throwIfAborted(signal);
    return this._finish(ranked, query, explain, strategy, {
      limit,
      relatedLimit,
      retrieveMs,
      featureMs,
      relationshipMs,
      selectionMs,
      rankMs,
      totalMs: performance.now() - t0,
      candidateCount: featured.length,
      relationshipExpanded: applied.relatedHits.length,
      relatedCount: fullRelatedCount,
      primaryId: applied.primaries[0]?.document?.id || null,
      primaryIds: applied.primaries.map((p) => p.document.id),
      matchCount: retrieved.length,
      representativeStats,
      diagnosticRanked: exactDiagnostics ? planningRanked : null,
      pruningStats,
      featureVectorsConstructed,
    });
  }
}

export { morphology, compileConfiguredConceptPlugin };
