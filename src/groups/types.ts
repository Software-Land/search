/**
 * Group Search — shared contracts (PROTOTYPE, isolated under src/groups/).
 *
 * Nothing here is imported by SearchEngine. The contracts are proposals for
 * coordinator ratification across workstreams C/F/G/H; they are deliberately
 * stated as data shapes + invariants, not as wired behaviour.
 *
 * Terminology (normative for this prototype):
 *
 * - Evidence fact: one integer per ranking-relevant dimension, fixed-point
 *   encoded. No floats, no strings, no objects cross this boundary.
 * - Feature set: the full evidence-fact tuple for one document under one
 *   query. Two documents with the same feature set have identical rounded
 *   score AND identical constraint signature (see below), so ranking facts
 *   are computed once per feature set.
 * - Constraint signature: the banded projection of a feature set — only the
 *   fields, banded exactly where the builtin constraint functions band
 *   them (mirrors src/ranking/rankSignature.ts). Two feature sets with the
 *   same signature compare identically against every third candidate.
 * - Retrieval group: documents sharing the *retrieval* evidence only
 *   (which query concepts matched where). A retrieval group is a union of
 *   feature-set groups; sharing retrieval evidence does NOT imply sharing
 *   score/signature (phrase adjacency, counts, typo tier differ).
 * - Relationship-dependent evidence: relevanceKind + relationshipStrength
 *   band. It is part of the feature set, so a direct doc and its related
 *   neighbour can never land in the same group. Groups are split by it,
 *   never merged across it.
 */

/** Number of integer facts in one evidence tuple. Fixed by contract v1. */
export const EVIDENCE_FACT_COUNT = 24;

export const F = {
  /** Bitmask of query concepts evidenced in title (bit i = concept i). */
  TITLE_CONCEPT_MASK: 0,
  /** Bitmask of query concepts evidenced in body. */
  BODY_CONCEPT_MASK: 1,
  /** Bits: 1 exactTitle, 2 exactTitleToken, 4 typedSurface, 8 configuredKeyTitle,
   * 16 configuredKeyBody, 32 canonicalKeyTitle, 64 shortLiteralLead,
   * 128 dottedSpanComponent, 256 exactTitleOrSummaryPhrase,
   * 512 ordinaryEquivalenceBody, 1024 contextualTitlePrefix,
   * 2048 standaloneRecall, 4096 topicalRecall, 8192 equivalentRecall,
   * 16384 morphologyTitle (SCORE-ONLY: excluded from signature key, ratified §5.3),
   * 32768 multiConcept, 65536 topicalRecallTitleMatch, 131072 topicalPrimaryTitleMatch,
   * 262144 topicalRecallPhraseMatch, 524288 equivalentRecallTitleMatch,
   * 1048576 equivalentRecallBodyMatch,
   * bits 23-24 directClass: 0 absent/none, 1 weak, 2 moderate, 3 strong
   * (producer stamps from classifyDirect; packed finalize already has this column).
   * Query-constant fields (queryTokenCount band) are excluded from the per-doc
   * signature key by contract: they cannot split groups within one query. */
  FLAGS: 2,
  /** queryCoverage x 1000 (0..1000). */
  QUERY_COVERAGE_MILLI: 3,
  /** titleCoverage x 1000. */
  TITLE_COVERAGE_MILLI: 4,
  /** titlePrefixQuality x 1000. */
  TITLE_PREFIX_QUALITY_MILLI: 5,
  /** bodyLexicalMatch x 1000. */
  BODY_LEXICAL_MILLI: 6,
  /** lexicalConceptCoverage x 1000. */
  LEXICAL_COVERAGE_MILLI: 7,
  /** bodyPhraseCount raw (orders within signature; banded in signature). */
  BODY_PHRASE_COUNT: 8,
  /** directBodyOccurrenceCount raw. RATIFIED §5.2 (Phase 2): ALWAYS-COMPUTED
   * for every candidate in every group-eligible query class. 0 means the
   * computed count is truly zero. The ineligible sentinel is -1 (uncomputed),
   * which the builder REJECTS in eligible classes (see queryGroups) instead of
   * silently grouping on a conflated 0. Production note: packed finalize
   * currently leaves this 0/uncomputed unless a zero-term related neighbour
   * exists (SearchEngine._rankPackedFeatured); adoption must either compute
   * always for weak/none directs or fail closed to the non-grouped path. */
  DIRECT_BODY_OCCURRENCE_COUNT: 9,
  /** phraseAdjacency x 4 (0, 2, 4 for 0, 0.5, 1). */
  PHRASE_ADJACENCY_Q4: 10,
  /** min(typoDistance, 2) * 10 + typoTier*1000. Tier: 0 none/repair, 1 typo
   * detected-correction, 2 adjacent transposition. Decoder:
   * Math.floor((packed % 1000) / 10) = capped distance units (score term),
   * Math.floor(packed / 1000) = tier (equality only, never scored).
   * (Merged form adopts the *10 packing the original comment specified;
   * the kernel decoder and both producers/adapters use it.) */
  TYPO_PACKED: 11,
  /** version band: 0 none, 1 weak (compact-weak/dotted-weak), 2 dotted/compact-dotted. */
  VERSION_BAND: 12,
  /** configured concept class: 0 none, 1 form, 2 key-in-title. */
  CONFIGURED_CLASS: 13,
  /** 0 = direct, 1 = related. Never merged across this fact. */
  RELEVANCE_KIND: 14,
  /** relationshipStrength x 1000 (0 for directs). */
  RELATIONSHIP_STRENGTH_MILLI: 15,
  /** titleTokenCount — signature scalar, only read when exactish. */
  TITLE_TOKEN_COUNT: 16,
  /** contextualPrefixQuality x 1000 — signature scalar, only read when contextual. */
  CONTEXTUAL_PREFIX_MILLI: 17,
  /** standaloneRecallScore x 1000. */
  STANDALONE_RECALL_SCORE_MILLI: 18,
  /** topicalRecallScore x 1000. */
  TOPICAL_RECALL_SCORE_MILLI: 19,
  /** equivalentRecallScore x 1000. */
  EQUIVALENT_RECALL_SCORE_MILLI: 20,
  /** configuredFormEvidence x 1000. */
  CONFIGURED_FORM_EVIDENCE_MILLI: 21,
  /** configuredPrefixRecallScore x 1000. */
  CONFIGURED_PREFIX_RECALL_MILLI: 22,
  /** retrievalScore x 1000. */
  RETRIEVAL_SCORE_MILLI: 23,
} as const;

/** Named FLAGS bits (see F.FLAGS). directClass occupies bits 23-24. */
export const FLAG = {
  EXACT_TITLE: 1,
  EXACT_TITLE_TOKEN: 2,
  TYPED_SURFACE: 4,
  CONFIGURED_KEY_TITLE: 8,
  CONFIGURED_KEY_BODY: 16,
  CANONICAL_KEY_TITLE: 32,
  SHORT_LITERAL_LEAD: 64,
  DOTTED_SPAN: 128,
  EXACT_TITLE_OR_SUMMARY_PHRASE: 256,
  ORDINARY_EQUIVALENCE_BODY: 512,
  CONTEXTUAL_TITLE_PREFIX: 1024,
  STANDALONE_RECALL: 2048,
  TOPICAL_RECALL: 4096,
  EQUIVALENT_RECALL: 8192,
  MORPHOLOGY_TITLE: 16384,
  MULTI_CONCEPT: 32768,
  TOPICAL_RECALL_TITLE: 65536,
  TOPICAL_PRIMARY_TITLE: 131072,
  TOPICAL_RECALL_PHRASE: 262144,
  EQUIVALENT_RECALL_TITLE: 524288,
  EQUIVALENT_RECALL_BODY: 1048576,
} as const;

export const DIRECT_CLASS_SHIFT = 23;
export const DIRECT_CLASS_NONE = 0;
export const DIRECT_CLASS_WEAK = 1;
export const DIRECT_CLASS_MODERATE = 2;
export const DIRECT_CLASS_STRONG = 3;

/** Sentinel for DIRECT_BODY_OCCURRENCE_COUNT when uncomputed. Forbidden in
 * group-eligible classes (builder rejects); see F.DIRECT_BODY_OCCURRENCE_COUNT. */
export const OCCURRENCE_UNCOMPUTED = -1;

/** Read/write one fact tuple. Tuples live in typed arrays, never objects. */
export type EvidenceArrays = {
  /** facts[docSlot * EVIDENCE_FACT_COUNT + factIndex] */
  facts: Int32Array;
  docCount: number;
};

export type MembershipEncoding = "range" | "slice" | "bitmap" | "list";

/**
 * Packed membership for one group over document ordinals.
 * - range: ordinals are exactly [start, start+length) (contiguous run).
 * - slice: members stored contiguously in the shared members array at
 *   [offset, offset+length). No per-group array object.
 * - bitmap: words at [offset, offset+ceil(docCount/32)) in the shared
 *   bitmap pool, where offset is a WORD offset (unscaled); bit o of the
 *   word at offset + (o>>5) set <=> ordinal o is a member.
 * - list: alias of slice for tiny groups (kept distinct in stats only).
 */
export type GroupMembership = {
  encoding: MembershipEncoding;
  start: number;
  length: number;
  offset: number;
};

export type FeatureSetGroup = {
  groupId: number;
  featureSetId: number;
  signatureId: number;
  membership: GroupMembership;
  /** Rounded score x 1e6, computed once per feature set. */
  scoreQ6: number;
  /** Raw bodyPhraseCount (feature-set fact; all members share it). */
  bodyPhraseCount: number;
  size: number;
};

export type GroupBuildStats = {
  docCount: number;
  retrievalGroups: number;
  featureSetGroups: number;
  signatureGroups: number;
  /** Members whose feature set is shared with >=1 other doc. */
  docsInSharedFeatureSets: number;
  /** score computations avoided by computing once per feature set. */
  scoreComputationsAvoided: number;
  /** signature computations avoided (signature derived from feature set). */
  signatureComputationsAvoided: number;
  membershipBytesSlice: number;
  membershipBytesChosen: number;
  membershipBytesBitmapWorst: number;
  ranges: number;
  bitmaps: number;
  slices: number;
  /** Physical typed-array bytes for the whole packed group table. */
  packedBytes: number;
  /** Allocations used for the group table (contract target: 1 buffer). */
  allocations: number;
  /** Builder used: "typed" (open-addressing typed arrays) or "map" (Phase 1 baseline). */
  builderKind?: "typed" | "map";
  /** Total probes in the typed hash table (typed builder only). */
  hashTableProbes?: number;
};

export type PackedLayoutSection = {
  name: string;
  byteOffset: number;
  byteLength: number;
  elementType: "u8" | "u32" | "i32" | "f64";
  elements: number;
};
