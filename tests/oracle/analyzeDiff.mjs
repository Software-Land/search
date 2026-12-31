/**
 * Analyzer-level oracles: canonical projections of AnalyzedQuery and
 * repair-function outputs (analyze.ts / analyzeRepair.ts semantics).
 *
 * Strict projection preserves code order everywhere. Unordered
 * projection additionally sorts the collections whose order carries no
 * semantics (forms, aliases, concept lists, alternatives), for
 * plugin-order / lexicon-order permutation checks.
 */
import { stableStringify } from "./compare.mjs";

function canonToken(tok) {
  if (!tok) return null;
  return {
    surface: tok.surface ?? null,
    surfaceNormalized: tok.surfaceNormalized ?? null,
    normalized: tok.normalized ?? null,
    lemma: tok.lemma ?? null,
    sources: [...(tok.sources || [])],
    completedToken: tok.completedToken ?? null,
  };
}

function canonConcept(c, unordered) {
  const forms = [...(c.forms || [])];
  const aliases = (c.aliases || []).map((a) => [...a]);
  const matchedForm = c.matchedForm ? [...c.matchedForm] : null;
  if (unordered) {
    forms.sort();
    aliases.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  }
  return {
    id: c.id ?? null,
    kind: c.kind ?? null,
    forms,
    lemmaOnlyForms: c.lemmaOnlyForms ? [...c.lemmaOnlyForms] : null,
    provenance: c.provenance ?? null,
    matchedForm,
    aliases: c.aliases ? aliases : null,
    matchedFormTokens: c.matchedFormTokens ?? null,
    formTokenCount: c.formTokenCount ?? null,
    formCoverage: c.formCoverage ?? null,
    distance: c.distance ?? null,
  };
}

export function canonicalAnalyzed(query, { unordered = false } = {}) {
  const concepts = (query.concepts || []).map((c) => canonConcept(c, unordered));
  if (unordered) concepts.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  const alternatives = (query.alternatives || []).map((a) => ({
    tokens: [...(a.tokens || [])],
    source: a.source ?? null,
    confidence: a.confidence ?? null,
  }));
  if (unordered) alternatives.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  const recallList = (list) =>
    list == null
      ? null
      : list.map((r) => ({
          key: r.key ?? null,
          form: r.form ? [...r.form] : null,
          exactCount: r.exactCount ?? null,
          formLength: r.formLength ?? null,
          coverage: r.coverage ?? null,
          lastExact: r.lastExact ?? null,
          partialCompleteness: r.partialCompleteness ?? null,
        }));
  const group = recallList(query.configuredPrefixRecallGroup);
  if (unordered && group) group.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  return {
    raw: query.raw ?? null,
    originalSurface: [...(query.originalSurface || [])],
    tokens: (query.tokens || []).map(canonToken),
    concepts,
    alternatives,
    dottedSpans: [...(query.dottedSpans || [])],
    prefixCompletion: query.prefixCompletion
      ? {
          activePrefix: query.prefixCompletion.activePrefix ?? null,
          completedToken: query.prefixCompletion.completedToken ?? null,
          canonicalToken: query.prefixCompletion.canonicalToken ?? null,
          completedTokens: [...(query.prefixCompletion.completedTokens || [])],
          canonicalTokens: [...(query.prefixCompletion.canonicalTokens || [])],
          source: query.prefixCompletion.source ?? null,
          ambiguous: query.prefixCompletion.ambiguous ?? null,
        }
      : null,
    contextualCompletion: query.contextualCompletion
      ? {
          activePrefix: query.contextualCompletion.activePrefix ?? null,
          completedToken: query.contextualCompletion.completedToken ?? null,
          canonicalToken: query.contextualCompletion.canonicalToken ?? null,
          source: query.contextualCompletion.source ?? null,
        }
      : null,
    configuredSequenceIntent: query.configuredSequenceIntent
      ? {
          key: query.configuredSequenceIntent.key ?? null,
          matchedForm: [...(query.configuredSequenceIntent.matchedForm || [])],
          matchedKinds: [...(query.configuredSequenceIntent.matchedKinds || [])],
        }
      : null,
    configuredSpans: (query.configuredSpans || []).map((s) => ({
      key: s.key ?? null,
      start: s.start ?? null,
      end: s.end ?? null,
      matchedKinds: [...(s.matchedKinds || [])],
    })),
    configuredPrefixSpans: (query.configuredPrefixSpans || []).map((s) => ({
      key: s.key ?? null,
      start: s.start ?? null,
      end: s.end ?? null,
      matchedKinds: [...(s.matchedKinds || [])],
      usedPrefix: s.usedPrefix ?? null,
    })),
    configuredPrefixRecall: recallList(query.configuredPrefixRecall ? [query.configuredPrefixRecall] : null)?.[0] ?? null,
    configuredPrefixRecallGroup: group && group.length ? group : null,
    configuredContentIdentity: query.configuredContentIdentity
      ? { key: query.configuredContentIdentity.key ?? null }
      : null,
    standaloneRecall: query.standaloneRecall
      ? {
          key: query.standaloneRecall.key ?? null,
          sourceToken: query.standaloneRecall.sourceToken ?? null,
          expansion: [...(query.standaloneRecall.expansion || [])],
          aliases: (query.standaloneRecall.aliases || []).map((a) => [...a]),
          forms: [...(query.standaloneRecall.forms || [])],
        }
      : null,
    topicalRecall: query.topicalRecall
      ? {
          key: query.topicalRecall.key ?? null,
          forms: (query.topicalRecall.forms || []).map((f) => [...f]),
          primaryForms: (query.topicalRecall.primaryForms || []).map((f) => [...f]),
        }
      : null,
    equivalentRecall: query.equivalentRecall
      ? query.equivalentRecall.map((p) => ({ source: p.source ?? null, target: p.target ?? null }))
      : null,
    lexicalTokens: (query.lexicalTokens || []).map(canonToken),
    lexicalPhraseTokens: [...(query.lexicalPhraseTokens || [])],
    lexicalPhraseKey: query.lexicalPhraseKey ?? null,
    peerFormLexical: query.peerFormLexical ? query.peerFormLexical.map((f) => [...f]) : null,
    stopstripped: (query.stopstripped || []).map(canonToken),
  };
}

/** First differing top-level field between two analyzed queries. */
export function diffAnalyzed(actual, expected, opts) {
  const a = canonicalAnalyzed(actual, opts);
  const e = canonicalAnalyzed(expected, opts);
  for (const field of Object.keys(e)) {
    if (stableStringify(a[field]) !== stableStringify(e[field])) {
      return { equal: false, field, actual: a[field], expected: e[field] };
    }
  }
  return { equal: true, field: null, actual: null, expected: null };
}

export function assertAnalyzedEqual(actual, expected, label, opts) {
  const diff = diffAnalyzed(actual, expected, opts);
  if (!diff.equal) {
    throw new Error(
      `analyzer mismatch [${label}] field=${diff.field} actual=${JSON.stringify(diff.actual)?.slice(0, 500)} expected=${JSON.stringify(diff.expected)?.slice(0, 500)}`,
    );
  }
  return diff;
}

/**
 * Engine _prepareQuery superset rule: analyze step (token identities,
 * configured occupancy, prefix/completion metadata) must match direct
 * analyzeQuery exactly; the engine may only ADD typo-companion concepts
 * (marked with `distance`) plus their alternatives.
 */
export function assertEngineAnalysisSuperset(engineQuery, directQuery, label) {
  const e = canonicalAnalyzed(engineQuery);
  const d = canonicalAnalyzed(directQuery);
  for (const field of ["raw", "originalSurface", "tokens", "dottedSpans", "prefixCompletion", "contextualCompletion", "configuredSequenceIntent", "configuredSpans", "configuredPrefixSpans", "configuredPrefixRecall", "configuredPrefixRecallGroup", "configuredContentIdentity", "standaloneRecall", "topicalRecall", "equivalentRecall", "lexicalTokens", "lexicalPhraseTokens", "lexicalPhraseKey", "peerFormLexical", "stopstripped"]) {
    if (stableStringify(e[field]) !== stableStringify(d[field])) {
      throw new Error(`engine-vs-direct analyzer mismatch [${label}] field=${field} engine=${JSON.stringify(e[field])?.slice(0, 400)} direct=${JSON.stringify(d[field])?.slice(0, 400)}`);
    }
  }
  const directKeys = new Set(d.concepts.map((c) => stableStringify(c)));
  const extra = e.concepts.filter((c) => !directKeys.has(stableStringify(c)));
  for (const c of extra) {
    if (typeof c.distance !== "number") {
      throw new Error(`engine added non-typo concept [${label}] ${JSON.stringify(c).slice(0, 300)}`);
    }
  }
  return { extraTypoCompanions: extra.length };
}
