/**
 * Group evidence producer (Phase 3).
 *
 * The single adapter from production `FeatureVector`-shaped evidence to the
 * packed 18-fact tuples the group builder/kernel consume. Responsibilities
 * the Phase 1/2 prototype deferred to "the producer", now made explicit:
 *
 * 1. directClass is ALWAYS stamped (band bits 23-24 of FLAGS). If the caller
 *    did not stamp one, it is derived with production `classifyDirect` — never
 *    silently defaulted to band 0. This closes the absent-vs-"none"
 *    conflation: production `constraintSignature` distinguishes absent ("")
 *    from "none", and the kernel band cannot; the producer resolves absence
 *    to a real class before banding, so two docs that differ absent-vs-none
 *    in production still land in one kernel group only when both truly
 *    classify as "none".
 * 2. directBodyOccurrenceCount is ALWAYS-COMPUTED (ratified Phase 2). The
 *    producer throws on missing/negative/`OCCURRENCE_UNCOMPUTED` values
 *    instead of grouping on a conflated 0. `extractFeatures` computes it for
 *    every candidate (features.ts finishFeatures), so the contract is
 *    satisfiable on the real path.
 * 3. Score terms beyond the original 18 facts (recall scores,
 *    configuredFormEvidence, configuredPrefixRecallScore, retrievalScore)
 *    are MODELLED as score-only facts 18-23 (schema v2, merged from the
 *    Bugbot autofix): they split feature sets and enter the score with
 *    production coefficients, but not the signature key (morphology
 *    precedent). `producerEligibility` stays fail-closed for uncomputed
 *    occurrence / invalid class / tier; `stampEvidenceFacts` throws.
 *    NOTE: 18->24 exceeds ratified schema v1 — flagged for coordinator
 *    ratification (§11.5); sound under either schema (full-tuple equality).
 *
 * No SearchEngine wiring here (workstream K). This module imports production
 * `classifyDirect` — the one sanctioned cross-boundary dependency — so the
 * class definition can never drift from ranking.
 */
import { classifyDirect } from "../features/features.js";
import { isEquivalentRecallBodyOnly } from "../ranking/constraints.js";
import { isWeakSingleTokenBodyPack } from "../ranking/rankTieBreak.js";
import type { DirectClass, RelevanceKind } from "../types.js";
// DirectClass already includes "none" (types.d.ts); the stamped band is 0
// only for a genuinely classified "none", never for absent.
import {
  DIRECT_CLASS_SHIFT,
  EVIDENCE_FACT_COUNT,
  F,
  FLAG,
  OCCURRENCE_UNCOMPUTED,
} from "./types.js";

export type DirectClassName = DirectClass;

export const DIRECT_CLASS_NAMES: readonly DirectClassName[] = ["strong", "moderate", "weak", "none"];

/** Structural subset of production FeatureVector the producer reads. */
export type GroupEvidenceInput = {
  exactTitleMatch?: boolean;
  exactTitleTokenMatch?: boolean;
  typedSurfaceTitleMatch?: boolean;
  canonicalKeyTitle?: boolean;
  shortLiteralLeadMatch?: boolean;
  dottedSpanComponentTitleMatch?: boolean;
  exactTitleOrSummaryPhrase?: boolean;
  ordinaryEquivalenceBodyMatch?: boolean;
  contextualTitlePrefix?: boolean;
  standaloneRecallMatch?: boolean;
  topicalRecallMatch?: boolean;
  equivalentRecallMatch?: boolean;
  morphologyMatch?: boolean;
  coverageConceptCount?: number;
  /** Attestation that directBodyOccurrenceCount was COMPUTED for this
   * candidate (production 0 conflates uncomputed and true zero). Required
   * true by the producer (Phase 4-A); absence fails closed. */
  occurrenceComputed?: boolean;
  /** Tier-3 order count (fact 24). Required integer >= 0. */
  equivalentRecallBodyOccurrenceCount?: number;
  /** Consumed by the weak-pack predicate; required [0,1] 4dp. */
  configuredFormCoverage?: number;
  /** Consumed by the weak-pack predicate; required integer >= 1. */
  queryTokenCount?: number;
  topicalRecallTitleMatch?: boolean;
  topicalPrimaryTitleMatch?: boolean;
  topicalRecallPhraseMatch?: boolean;
  equivalentRecallTitleMatch?: boolean;
  equivalentRecallBodyMatch?: boolean;
  queryCoverage?: number;
  titleCoverage?: number;
  titlePrefixQuality?: number;
  bodyLexicalMatch?: number;
  lexicalConceptCoverage?: number;
  bodyPhraseCount?: number;
  /** ALWAYS-COMPUTED (ratified). Required by the producer. */
  directBodyOccurrenceCount: number;
  phraseAdjacency?: number;
  typoDistance?: number;
  /** 0 none/repair, 1 typo correction, 2 transposition. Default 0. */
  typoTier?: 0 | 1 | 2;
  versionMatch?: false | string;
  configuredConceptMatch?: false | "form" | "key-in-title";
  relevanceKind?: RelevanceKind;
  relationshipStrength?: number;
  titleTokenCount?: number;
  contextualPrefixQuality?: number;
  /** Read by classifyDirect (configured-form body match classifies moderate);
   * carried from Bugbot autofix 266d963's type hunk, kept after its revert. */
  configuredFormBodyMatch?: boolean;
  /** Read by classifyDirect (summary/body mentions classify as weak). */
  configuredConceptFieldEvidence?: {
    title: false | "key" | "form";
    summary: false | "key" | "form";
    body: false | "key" | "form";
  };
  /** Stamped class; derived via classifyDirect when absent. */
  directClass?: DirectClassName;
  // Score-only modelled terms (facts 18-23, schema v2):
  standaloneRecallScore?: number;
  topicalRecallScore?: number;
  equivalentRecallScore?: number;
  configuredPrefixRecallScore?: number;
  configuredFormEvidence?: number;
  retrievalScore?: number;
};

export class GroupEvidenceError extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(`group evidence ineligible: ${reasons.join("; ")}`);
    this.name = "GroupEvidenceError";
    this.reasons = reasons;
  }
}

export function directClassBand(name: DirectClassName): number {
  return name === "strong" ? 3 : name === "moderate" ? 2 : name === "weak" ? 1 : 0;
}

/** Resolve the stamped class: caller's, else production classifyDirect. */
export function stampDirectClass(input: GroupEvidenceInput): DirectClassName {
  if (input.directClass !== undefined) {
    if (!(DIRECT_CLASS_NAMES as readonly string[]).includes(input.directClass)) {
      throw new GroupEvidenceError([`invalid directClass ${String(input.directClass)}`]);
    }
    return input.directClass;
  }
  return classifyDirect(input);
}

/**
 * Non-throwing eligibility check (Phase 4-A strictness, review §3c/§4).
 * Fail-closed rules: (a) the six score fields (facts 18-23), all fraction
 * fields, and the consumed count fields must be PRESENT — silent default-0
 * is forbidden because absence means "unmodelled", not zero evidence;
 * (b) every float must be exactly representable on the production 4dp grid
 * (kernel fx10000 facts are exact iff inputs are; strengths/contextual
 * prefix are raw floats in production signatures, so arbitrary precision
 * fails closed rather than merging); (c) ranges/enums validated
 * (versionMatch banana, negative/fractional counts, strength overflow all
 * rejected); (d) occurrence requires the occurrenceComputed attestation.
 * Reasons are stable machine-readable tags.
 */
const VERSION_MATCH_VALUES: readonly string[] = ["compact-weak", "dotted-weak", "dotted", "compact-dotted"];
const FRACTION_FIELDS: readonly (readonly [string, number, number])[] = [
  ["queryCoverage", 0, 1],
  ["titleCoverage", 0, 1],
  ["titlePrefixQuality", 0, 1],
  ["bodyLexicalMatch", 0, 1],
  ["lexicalConceptCoverage", 0, 1],
  ["contextualPrefixQuality", 0, 1],
  ["configuredFormCoverage", 0, 1],
  ["configuredFormEvidence", 0, 1],
  ["relationshipStrength", 0, 1.5],
  ["standaloneRecallScore", 0, 10],
  ["topicalRecallScore", 0, 10],
  ["equivalentRecallScore", 0, 10],
  ["configuredPrefixRecallScore", 0, 10],
  ["retrievalScore", -10, 10],
];
const COUNT_FIELDS: readonly string[] = [
  "bodyPhraseCount",
  "directBodyOccurrenceCount",
  "equivalentRecallBodyOccurrenceCount",
  "titleTokenCount",
  "typoDistance",
  "queryTokenCount",
  "coverageConceptCount",
];

export function producerEligibility(input: GroupEvidenceInput): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const rec = input as unknown as Record<string, unknown>;
  for (const [name, lo, hi] of FRACTION_FIELDS) {
    const v = rec[name];
    if (v === undefined) {
      reasons.push(`missing:${name}`);
    } else if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v * 10000 - Math.round(v * 10000)) >= 1e-6) {
      reasons.push(`not-4dp:${name}`);
    } else if (v < lo || v > hi) {
      reasons.push(`range:${name}`);
    }
  }
  for (const name of COUNT_FIELDS) {
    const v = rec[name];
    if (v === undefined) {
      reasons.push(`missing:${name}`);
    } else if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      reasons.push(`invalid-count:${name}`);
    }
  }
  const occ = input.directBodyOccurrenceCount;
  if (typeof occ !== "number" || !Number.isInteger(occ) || occ < 0 || input.occurrenceComputed !== true) {
    reasons.push("occurrence-uncomputed");
  }
  if (typeof input.titleTokenCount === "number" && input.titleTokenCount > 65535) {
    reasons.push("range:titleTokenCount");
  }
  if (
    input.versionMatch !== undefined &&
    input.versionMatch !== false &&
    !VERSION_MATCH_VALUES.includes(input.versionMatch as string)
  ) {
    reasons.push("invalid-version-match");
  }
  if (input.relevanceKind !== "direct" && input.relevanceKind !== "related") {
    reasons.push("invalid-relevance-kind");
  }
  if (input.directClass !== undefined && !(DIRECT_CLASS_NAMES as readonly string[]).includes(input.directClass)) {
    reasons.push("invalid-direct-class");
  }
  if (input.typoTier !== undefined && input.typoTier !== 0 && input.typoTier !== 1 && input.typoTier !== 2) {
    reasons.push("invalid-typo-tier");
  }
  if (
    input.phraseAdjacency !== undefined &&
    input.phraseAdjacency !== 0 &&
    input.phraseAdjacency !== 0.5 &&
    input.phraseAdjacency !== 1
  ) {
    reasons.push("invalid-phrase-adjacency");
  }
  return { eligible: reasons.length === 0, reasons };
}

function fx(v: number | undefined): number {
  return Math.round((v || 0) * 10000);
}

/**
 * Stamp one evidence tuple into `out[slot * EVIDENCE_FACT_COUNT .. +EVIDENCE_FACT_COUNT)`.
 * Throws GroupEvidenceError when ineligible (fail-closed).
 */
export function stampEvidenceFacts(input: GroupEvidenceInput, out: Int32Array, slot: number): void {
  const { eligible, reasons } = producerEligibility(input);
  if (!eligible) throw new GroupEvidenceError(reasons);
  const dcName = stampDirectClass(input);
  let flags = 0;
  if (input.exactTitleMatch) flags |= FLAG.EXACT_TITLE;
  if (input.exactTitleTokenMatch) flags |= FLAG.EXACT_TITLE_TOKEN;
  if (input.typedSurfaceTitleMatch) flags |= FLAG.TYPED_SURFACE;
  if (input.canonicalKeyTitle) flags |= FLAG.CANONICAL_KEY_TITLE;
  if (input.shortLiteralLeadMatch) flags |= FLAG.SHORT_LITERAL_LEAD;
  if (input.dottedSpanComponentTitleMatch) flags |= FLAG.DOTTED_SPAN;
  if (input.exactTitleOrSummaryPhrase) flags |= FLAG.EXACT_TITLE_OR_SUMMARY_PHRASE;
  if (input.ordinaryEquivalenceBodyMatch) flags |= FLAG.ORDINARY_EQUIVALENCE_BODY;
  if (input.contextualTitlePrefix) flags |= FLAG.CONTEXTUAL_TITLE_PREFIX;
  if (input.standaloneRecallMatch) flags |= FLAG.STANDALONE_RECALL;
  if (input.topicalRecallMatch) flags |= FLAG.TOPICAL_RECALL;
  if (input.equivalentRecallMatch) flags |= FLAG.EQUIVALENT_RECALL;
  if (input.morphologyMatch) flags |= FLAG.MORPHOLOGY_TITLE;
  if ((input.coverageConceptCount || 0) >= 2) flags |= FLAG.MULTI_CONCEPT;
  if (input.topicalRecallTitleMatch) flags |= FLAG.TOPICAL_RECALL_TITLE;
  if (input.topicalPrimaryTitleMatch) flags |= FLAG.TOPICAL_PRIMARY_TITLE;
  if (input.topicalRecallPhraseMatch) flags |= FLAG.TOPICAL_RECALL_PHRASE;
  if (input.equivalentRecallTitleMatch) flags |= FLAG.EQUIVALENT_RECALL_TITLE;
  if (input.equivalentRecallBodyMatch) flags |= FLAG.EQUIVALENT_RECALL_BODY;
  flags |= directClassBand(dcName) << DIRECT_CLASS_SHIFT;

  const b = slot * EVIDENCE_FACT_COUNT;
  out[b + F.TITLE_CONCEPT_MASK] = 0; // filled by caller-side concept wiring (see packEvidenceInputs)
  out[b + F.BODY_CONCEPT_MASK] = 0;
  out[b + F.FLAGS] = flags;
  out[b + F.QUERY_COVERAGE_MILLI] = fx(input.queryCoverage);
  out[b + F.TITLE_COVERAGE_MILLI] = fx(input.titleCoverage);
  out[b + F.TITLE_PREFIX_QUALITY_MILLI] = fx(input.titlePrefixQuality);
  out[b + F.BODY_LEXICAL_MILLI] = fx(input.bodyLexicalMatch);
  out[b + F.LEXICAL_COVERAGE_MILLI] = fx(input.lexicalConceptCoverage);
  out[b + F.BODY_PHRASE_COUNT] = input.bodyPhraseCount || 0;
  out[b + F.DIRECT_BODY_OCCURRENCE_COUNT] = input.directBodyOccurrenceCount | 0;
  out[b + F.PHRASE_ADJACENCY_Q4] = Math.round((input.phraseAdjacency || 0) * 4);
  out[b + F.TYPO_PACKED] = Math.min(Math.round(input.typoDistance || 0), 2) * 10 + (input.typoTier || 0) * 1000;
  out[b + F.VERSION_BAND] = input.versionMatch === "dotted" || input.versionMatch === "compact-dotted" ? 2 : input.versionMatch ? 1 : 0;
  out[b + F.CONFIGURED_CLASS] = input.configuredConceptMatch === "key-in-title" ? 2 : input.configuredConceptMatch === "form" ? 1 : 0;
  // (configuredConceptMatch false/absent ⇒ class 0, matching fvToFacts.)
  out[b + F.RELEVANCE_KIND] = input.relevanceKind === "related" ? 1 : 0;
  out[b + F.RELATIONSHIP_STRENGTH_MILLI] = fx(input.relationshipStrength);
  out[b + F.TITLE_TOKEN_COUNT] = input.titleTokenCount || 0;
  out[b + F.CONTEXTUAL_PREFIX_MILLI] = fx(input.contextualPrefixQuality);
  // Schema v2 score-only facts (18-23): modelled, split feature sets, scored
  // with production coefficients, excluded from the signature key.
  out[b + F.STANDALONE_RECALL_SCORE_MILLI] = fx(input.standaloneRecallScore);
  out[b + F.TOPICAL_RECALL_SCORE_MILLI] = fx(input.topicalRecallScore);
  out[b + F.EQUIVALENT_RECALL_SCORE_MILLI] = fx(input.equivalentRecallScore);
  out[b + F.CONFIGURED_FORM_EVIDENCE_MILLI] = fx(input.configuredFormEvidence);
  out[b + F.CONFIGURED_PREFIX_RECALL_MILLI] = fx(input.configuredPrefixRecallScore);
  out[b + F.RETRIEVAL_SCORE_MILLI] = fx(input.retrievalScore);
  // Facts 24-26 (Phase 4-A): production order model, computed by the
  // production predicates themselves — never caller-asserted booleans.
  // N1 (re-review @d3e0ba8): predicates must see the STAMPED class.
  // isWeakSingleTokenBodyPack requires directClass in {weak,none}; on the
  // unstamped input a derived-"weak" doc read as absent-class and stamped
  // fact25=0 (mode-B set diffs, T2b failures). Evaluate on the stamped view.
  const asFv = { ...input, directClass: dcName } as unknown as Parameters<typeof isWeakSingleTokenBodyPack>[0];
  out[b + F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] = (input.equivalentRecallBodyOccurrenceCount || 0) | 0;
  out[b + F.WEAK_PACK_ELIGIBLE] = isWeakSingleTokenBodyPack(asFv) ? 1 : 0;
  out[b + F.EQUIVALENT_BODY_ONLY] = isEquivalentRecallBodyOnly(asFv) ? 1 : 0;
}

/**
 * Pack a batch, filling concept masks from `masks[i] = [titleMask, bodyMask]`
 * (the producer does not derive concept masks from FeatureVector booleans —
 * they are per-query wiring owned by the retrieval layer, workstream K).
 * Eligibility is checked for every input first; one ineligible input fails
 * the whole batch closed (grouping must never silently drop a candidate).
 */
export function packEvidenceInputs(
  inputs: readonly GroupEvidenceInput[],
  masks: readonly (readonly [number, number])[],
): Int32Array {
  if (inputs.length !== masks.length) {
    throw new GroupEvidenceError([`mask-count-mismatch:${inputs.length}!=${masks.length}`]);
  }
  const allReasons: string[] = [];
  inputs.forEach((input, i) => {
    for (const r of producerEligibility(input).reasons) allReasons.push(`[${i}]${r}`);
  });
  if (allReasons.length) throw new GroupEvidenceError(allReasons);
  const out = new Int32Array(inputs.length * EVIDENCE_FACT_COUNT);
  inputs.forEach((input, i) => {
    stampEvidenceFacts(input, out, i);
    const m = masks[i] as readonly [number, number];
    out[i * EVIDENCE_FACT_COUNT + F.TITLE_CONCEPT_MASK] = m[0] | 0;
    out[i * EVIDENCE_FACT_COUNT + F.BODY_CONCEPT_MASK] = m[1] | 0;
  });
  return out;
}
