/**
 * Shared statistics / memory / meta-extraction helpers for the baseline
 * benchmark harness. Self-contained (no repo-internal imports) so the
 * harness stays portable across checkouts: the only repo surface it
 * touches is the public SearchEngine API plus documented meta counters.
 */
import v8 from "node:v8";

export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}

export function summarizeSamples(values) {
  if (!values.length) {
    return { n: 0, minMs: null, p50Ms: null, p95Ms: null, p99Ms: null, meanMs: null, maxMs: null };
  }
  const round = (x) => (x == null ? null : Number(x.toFixed(3)));
  return {
    n: values.length,
    minMs: round(Math.min(...values)),
    p50Ms: round(percentile(values, 0.5)),
    p95Ms: round(percentile(values, 0.95)),
    p99Ms: round(percentile(values, 0.99)),
    meanMs: round(values.reduce((s, v) => s + v, 0) / values.length),
    maxMs: round(Math.max(...values)),
  };
}

export function snapMemory(label, { gc = false } = {}) {
  if (gc && typeof globalThis.gc === "function") {
    globalThis.gc();
    globalThis.gc(); // second pass collects incrementally-marked survivors
  }
  const mu = process.memoryUsage();
  const hs = v8.getHeapStatistics();
  return {
    label,
    gcForced: Boolean(gc && typeof globalThis.gc === "function"),
    rssMb: Number((mu.rss / 1048576).toFixed(2)),
    heapUsedMb: Number((mu.heapUsed / 1048576).toFixed(2)),
    heapTotalMb: Number((mu.heapTotal / 1048576).toFixed(2)),
    externalMb: Number((mu.external / 1048576).toFixed(2)),
    arrayBuffersMb: Number((mu.arrayBuffers / 1048576).toFixed(2)),
    heapSizeLimitMb: Number((hs.heap_size_limit / 1048576).toFixed(2)),
  };
}

/**
 * Extract the documented experimental meta counters used for work
 * accounting. Every field is read defensively: absent surfaces record
 * null (or the meta default) instead of throwing. `rankingEvidence`
 * absent means the legacy FeatureVector lane ran for that call.
 */
export function extractMeta(meta) {
  const m = meta || {};
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const pick = (...keys) => {
    for (const k of keys) if (m[k] !== undefined) return m[k];
    return null;
  };
  const repSel = m.representativeSelection && typeof m.representativeSelection === "object"
    ? m.representativeSelection
    : null;
  return {
    matchCount: num(pick("matchCount")),
    candidateCount: num(pick("candidateCount")),
    distinctDocumentsExamined: num(pick("distinctDocumentsExamined")),
    candidateDocumentsMaterialized: num(pick("candidateDocumentsMaterialized")),
    documentsFullyEvaluated: num(pick("documentsFullyEvaluated")),
    documentsBoundRejected: num(pick("documentsBoundRejected")),
    provenanceDocumentsScanned: num(pick("provenanceDocumentsScanned")),
    rawDocumentScans: num(pick("rawDocumentScans")),
    postingEntriesVisited: num(pick("postingEntriesVisited")),
    postingEntriesDecoded: num(pick("postingEntriesDecoded")),
    postingEntriesSkipped: num(pick("postingEntriesSkipped")),
    duplicatePostingEntriesAvoided: num(pick("duplicatePostingEntriesAvoided")),
    postingBlocksVisited: num(pick("postingBlocksVisited")),
    postingBlocksSkipped: num(pick("postingBlocksSkipped")),
    duplicatePostingBlocksAvoided: num(pick("duplicatePostingBlocksAvoided")),
    postingBlocksTotal: num(pick("postingBlocksTotal")),
    postingBlocksDecoded: num(pick("postingBlocksDecoded")),
    postingBlocksClassifiedFromMasks: num(pick("postingBlocksClassifiedFromMasks")),
    postingBlocksSkippedUnread: num(pick("postingBlocksSkippedUnread")),
    documentBlocksVisited: num(pick("documentBlocksVisited")),
    documentBlocksSkipped: num(pick("documentBlocksSkipped")),
    boundedBlocksSkipped: num(pick("boundedBlocksSkipped")),
    signaturesDiscovered: num(pick("signaturesDiscovered")),
    pruningSignaturesEncountered: num(pick("pruningSignaturesEncountered")),
    representativesInserted: num(pick("representativesInserted")),
    pruningRepresentativesRetained: num(pick("pruningRepresentativesRetained")),
    representativeSelectionRetained: repSel ? num(repSel.retained) : null,
    representativeSelectionSignatures: repSel ? num(repSel.signatures) : null,
    featureVectorsConstructed: num(pick("featureVectorsConstructed")),
    directFeatureVectorsConstructed: num(pick("directFeatureVectorsConstructed")),
    relationshipOnlyFeatureVectorsConstructed: num(pick("relationshipOnlyFeatureVectorsConstructed")),
    explainOnlyFeatureVectorsConstructed: num(pick("explainOnlyFeatureVectorsConstructed")),
    optimizedDirectCandidates: num(pick("optimizedDirectCandidates")),
    rankingEvidence: typeof m.rankingEvidence === "string" ? m.rankingEvidence : null,
    rankingEvidenceFallbackReason:
      typeof m.rankingEvidenceFallbackReason === "string" ? m.rankingEvidenceFallbackReason : null,
    pruningFallbackReason: typeof m.pruningFallbackReason === "string" ? m.pruningFallbackReason : null,
    stage3A: typeof m.stage3A === "string" ? m.stage3A : null,
    stage3AFallbackReason: typeof m.stage3AFallbackReason === "string" ? m.stage3AFallbackReason : null,
    termsExpanded: num(pick("termsExpanded")),
    queryFormsExpanded: num(pick("queryFormsExpanded")),
    retrieveMsMeta: num(pick("retrieveMs")),
    featureMsMeta: num(pick("featureMs")),
    selectionMsMeta: num(pick("selectionMs")),
    relationshipMsMeta: num(pick("relationshipMs")),
    rankMsMeta: num(pick("rankMs")),
    totalMsMeta: num(pick("totalMs")),
    relationshipExpanded: num(pick("relationshipExpanded")),
    relatedCount: num(pick("relatedCount")),
    primaryCount: Array.isArray(m.primaryIds) ? m.primaryIds.length : null,
    relationshipStrategy: typeof m.relationshipStrategy === "string" ? m.relationshipStrategy : null,
    retriever: typeof m.retriever === "string" ? m.retriever : null,
  };
}

/** Public-result identity key (same shape as prod-search-bench.mjs). */
export function publicKey(rows) {
  return JSON.stringify((rows || []).map((row) => ({
    id: row.id,
    rank: row.rank,
    score: typeof row.score === "number" ? Number(row.score.toFixed(6)) : row.score,
    relevanceKind: row.relevanceKind,
    directClass: row.directClass,
    relationship: row.relationship
      ? { sourceId: row.relationship.sourceId, type: row.relationship.type }
      : null,
  })));
}

export function resultSummary(rows, related) {
  const list = rows || [];
  return {
    resultCount: list.length,
    relatedCount: Array.isArray(related) ? related.length : 0,
    topId: list[0]?.id ?? null,
    topScore: typeof list[0]?.score === "number" ? Number(list[0].score.toFixed(6)) : null,
    ids: list.map((r) => r.id),
    relatedIds: (related || []).map((r) => r.id),
    key: publicKey(list),
  };
}
