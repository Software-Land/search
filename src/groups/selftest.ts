/**
 * Prototype self-test. Run via profile.ts --selftest, or import runSelfTest().
 * Not part of the jest suite (test/ ownership stays with production tests).
 */
import { buildCorpusGroups } from "./corpusGroups.js";
import { buildSignatureBuckets, perSignatureDepths, rankGroups, rankGroupsCertified, tarjanScc, type CertifiedRow } from "./ranking.js";
import { buildQueryGroups, buildQueryGroupsMap, collectMembers, memberAt, type GroupTable } from "./queryGroups.js";
import { hashRetrieval, scoreQ6FromFacts, signatureKey128, tsKernel } from "./kernel/kernel.js";
import {
  producerEligibility, stampDirectClass, stampEvidenceFacts, type GroupEvidenceInput,
} from "./groupEvidence.js";
import { computeRetainProof, orderMembersWithinSignature } from "./groupPruning.js";
import { rankGrouped } from "./groupRanking.js";
import { GroupSession } from "./groupSession.js";
import { groupSearchOverFacts } from "./groupSearch.js";
import { verifyRelationshipSplit } from "./groupRelationships.js";
import {
  BLOCK_SIZE, buildBlockDiscovery, boundFactsForBlock, discoverBlocks, chooseDiscoveryPath,
  type DiscoveryAssumptions, type DiscoveryDoc,
} from "./retrievalDiscovery.js";
import { wasmKernelOrNull, wasmKernelStatus } from "./kernel/wasm.js";
import { buildAlignedBlockDiscovery, boundAlignedFacts, signalsFromAnalyzedQuery } from "./alignedDiscovery.js";
import { adaptPackedLane } from "./packedAdapter.js";
import { compileConfiguredConceptPlugin } from "../relationships/configuredConcepts.js";
import { buildIndex } from "../indexing/indexDocuments.js";
import { analyzeQuery } from "../query/analyze.js";
import { extractFeatures } from "../features/features.js";
import { morphology } from "../index.js";
import { classifyDirect } from "../features/features.js";
import { compareConstraint, isEquivalentRecallBodyOnly } from "../ranking/constraints.js";
import { isWeakSingleTokenBodyPack } from "../ranking/rankTieBreak.js";
import { constraintSignature } from "../ranking/rankSignature.js";
import { rankCandidates, scoreFeatures } from "../ranking/rank.js";
import { DIRECT_CLASS_SHIFT, EVIDENCE_FACT_COUNT, FLAG, F } from "./types.js";
import type { FeatureVector } from "../types.js";

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Adapter: production FeatureVector (milli-grid values) -> kernel facts. */
export function fvToFacts(fv: Partial<FeatureVector>): number[] {
  const r = new Array<number>(EVIDENCE_FACT_COUNT).fill(0);
  let flags = 0;
  if (fv.exactTitleMatch) flags |= FLAG.EXACT_TITLE;
  if (fv.exactTitleTokenMatch) flags |= FLAG.EXACT_TITLE_TOKEN;
  if (fv.typedSurfaceTitleMatch) flags |= FLAG.TYPED_SURFACE;
  if (fv.canonicalKeyTitle) flags |= FLAG.CANONICAL_KEY_TITLE;
  if (fv.shortLiteralLeadMatch) flags |= FLAG.SHORT_LITERAL_LEAD;
  if (fv.dottedSpanComponentTitleMatch) flags |= FLAG.DOTTED_SPAN;
  if (fv.exactTitleOrSummaryPhrase) flags |= FLAG.EXACT_TITLE_OR_SUMMARY_PHRASE;
  if (fv.ordinaryEquivalenceBodyMatch) flags |= FLAG.ORDINARY_EQUIVALENCE_BODY;
  if (fv.contextualTitlePrefix) flags |= FLAG.CONTEXTUAL_TITLE_PREFIX;
  if (fv.standaloneRecallMatch) flags |= FLAG.STANDALONE_RECALL;
  if (fv.topicalRecallMatch) flags |= FLAG.TOPICAL_RECALL;
  if (fv.equivalentRecallMatch) flags |= FLAG.EQUIVALENT_RECALL;
  if (fv.morphologyMatch) flags |= FLAG.MORPHOLOGY_TITLE;
  if ((fv.coverageConceptCount || 0) >= 2) flags |= FLAG.MULTI_CONCEPT;
  if (fv.topicalRecallTitleMatch) flags |= FLAG.TOPICAL_RECALL_TITLE;
  if (fv.topicalPrimaryTitleMatch) flags |= FLAG.TOPICAL_PRIMARY_TITLE;
  if (fv.topicalRecallPhraseMatch) flags |= FLAG.TOPICAL_RECALL_PHRASE;
  if (fv.equivalentRecallTitleMatch) flags |= FLAG.EQUIVALENT_RECALL_TITLE;
  if (fv.equivalentRecallBodyMatch) flags |= FLAG.EQUIVALENT_RECALL_BODY;
  const dc = fv.directClass === "strong" ? 3 : fv.directClass === "moderate" ? 2 : fv.directClass === "weak" ? 1 : 0;
  flags |= dc << DIRECT_CLASS_SHIFT;
  r[F.FLAGS] = flags;
  r[F.QUERY_COVERAGE_MILLI] = Math.round((fv.queryCoverage || 0) * 10000);
  r[F.TITLE_COVERAGE_MILLI] = Math.round((fv.titleCoverage || 0) * 10000);
  r[F.TITLE_PREFIX_QUALITY_MILLI] = Math.round((fv.titlePrefixQuality || 0) * 10000);
  r[F.BODY_LEXICAL_MILLI] = Math.round((fv.bodyLexicalMatch || 0) * 10000);
  r[F.LEXICAL_COVERAGE_MILLI] = Math.round((fv.lexicalConceptCoverage || 0) * 10000);
  r[F.BODY_PHRASE_COUNT] = fv.bodyPhraseCount || 0;
  r[F.DIRECT_BODY_OCCURRENCE_COUNT] = typeof fv.directBodyOccurrenceCount === "number" ? fv.directBodyOccurrenceCount : 0;
  r[F.PHRASE_ADJACENCY_Q4] = Math.round((fv.phraseAdjacency || 0) * 4);
  r[F.TYPO_PACKED] = Math.min(Math.round(fv.typoDistance || 0), 2) * 10 + ((fv as { typoTier?: number }).typoTier || 0) * 1000;
  r[F.VERSION_BAND] = fv.versionMatch === "dotted" || fv.versionMatch === "compact-dotted" ? 2 : fv.versionMatch ? 1 : 0;
  r[F.CONFIGURED_CLASS] = fv.configuredConceptMatch === "key-in-title" ? 2 : fv.configuredConceptMatch === "form" ? 1 : 0;
  r[F.RELEVANCE_KIND] = fv.relevanceKind === "related" ? 1 : 0;
  r[F.RELATIONSHIP_STRENGTH_MILLI] = Math.round((fv.relationshipStrength || 0) * 10000);
  r[F.TITLE_TOKEN_COUNT] = fv.titleTokenCount || 0;
  r[F.CONTEXTUAL_PREFIX_MILLI] = Math.round((fv.contextualPrefixQuality || 0) * 10000);
  r[F.STANDALONE_RECALL_SCORE_MILLI] = Math.round((Number(fv.standaloneRecallScore) || 0) * 10000);
  r[F.TOPICAL_RECALL_SCORE_MILLI] = Math.round((Number(fv.topicalRecallScore) || 0) * 10000);
  r[F.EQUIVALENT_RECALL_SCORE_MILLI] = Math.round((Number(fv.equivalentRecallScore) || 0) * 10000);
  r[F.CONFIGURED_FORM_EVIDENCE_MILLI] = Math.round((fv.configuredFormEvidence || 0) * 10000);
  r[F.CONFIGURED_PREFIX_RECALL_MILLI] = Math.round((Number(fv.configuredPrefixRecallScore) || 0) * 10000);
  r[F.RETRIEVAL_SCORE_MILLI] = Math.round((fv.retrievalScore || 0) * 10000);
  r[F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] = fv.equivalentRecallBodyOccurrenceCount || 0;
  r[F.WEAK_PACK_ELIGIBLE] = isWeakSingleTokenBodyPack(fv) ? 1 : 0;
  r[F.EQUIVALENT_BODY_ONLY] = isEquivalentRecallBodyOnly(fv) ? 1 : 0;
  return r;
}

function kernelSigKey(factsRow: number[]): string {
  const arr = new Int32Array(factsRow);
  const out = new Uint32Array(4);
  signatureKey128(arr, 0, out, 0);
  return [...out].join(",");
}

/** Brute-force member-wise oracle for certified ranking (test-side). */
function forEachMemberSafe(table: GroupTable, g: number, out: number[]): void {
  for (let i = 0; i < (table.groupLength[g] as number); i++) out.push(memberAt(table, g, i));
}

function bruteRequiredRows(
  table: GroupTable,
  compare: (a: number, b: number) => number,
  limit: number,
  relatedLimit: number,
  strategy: "hybrid" | "separate",
): CertifiedRow[] {
  // Production-faithful full order via rankGroups (Kosaraju + heap drain,
  // N2/N3). The previous global pairwise-sort oracle was NOT production
  // semantics under cyclic comparisons (re-review @d3e0ba8 N3); ground
  // truth vs the real ranker is blocks 11/15. This oracle now checks
  // certified prefix/materialization accounting against the full order.
  const relatedOf = new Map<number, boolean>();
  let total = 0;
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    const related = (table.featureFacts[fid * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
    total += table.groupLength[g] as number;
    for (const ord of collectMembers(table, g)) relatedOf.set(ord, related);
  }
  const full = rankGroups(table, compare, () => ({ scoreQ6: 0, bodyPhraseCount: 0 }), total);
  const rows: CertifiedRow[] = [];
  let prim = 0, rel = 0;
  for (let i = 0; i < full.ordinals.length; i++) {
    const ord = full.ordinals[i] as number;
    const related = relatedOf.get(ord) === true;
    const eligP = strategy === "hybrid" || !related;
    let req = false;
    if (eligP && prim < limit) { prim++; req = true; }
    if (related && rel < relatedLimit) { rel++; req = true; }
    if (req) rows.push({ ordinal: ord, rank: i + 1, related });
  }
  return rows;
}

function factsFor(rows: number[][]): Int32Array {
  const out = new Int32Array(rows.length * EVIDENCE_FACT_COUNT);
  rows.forEach((r, i) => out.set(r, i * EVIDENCE_FACT_COUNT));
  return out;
}

function base(): number[] {
  const r = new Array<number>(EVIDENCE_FACT_COUNT).fill(0);
  r[F.BODY_CONCEPT_MASK] = 1;
  r[F.BODY_LEXICAL_MILLI] = 500;
  r[F.LEXICAL_COVERAGE_MILLI] = 500;
  return r;
}

export function runSelfTest(): { pass: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> } {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const check = (name: string, ok: boolean, detail = "") => checks.push({ name, ok, detail });

  // 1. Equal facts merge; differing bodyPhraseCount splits feature set but may share signature band.
  const a = base(); const b = base(); const c = base(); c[F.BODY_PHRASE_COUNT] = 1; // band 1 vs a band 0 -> different signature
  const d = base(); d[F.BODY_PHRASE_COUNT] = 3; const e = base(); e[F.BODY_PHRASE_COUNT] = 5; // both band 2 -> same signature, different feature sets
  const f = base(); f[F.RELEVANCE_KIND] = 1; f[F.RELATIONSHIP_STRENGTH_MILLI] = 800; // related split
  const facts = factsFor([a, b, c, d, e, f]);
  const ordinals = new Int32Array([10, 20, 30, 40, 50, 60]);
  const table = buildQueryGroups(facts, ordinals, 1000);
  check("feature sets: 5 distinct (a=b, c, d, e, f)", table.featureSetCount === 5, `got ${table.featureSetCount}`);
  check("signatures: d/e share band-2 signature; a/b band-0 distinct", table.signatureCount === 4, `got ${table.signatureCount}`);
  check("related split: f not merged with a", collectMembers(table, 4).join() === "60" || table.groupCount === 5, `groups=${table.groupCount}`);
  check("score avoided = slots-featureSets", table.stats.scoreComputationsAvoided === 1, `got ${table.stats.scoreComputationsAvoided}`);
  check("single allocation", table.stats.allocations === 1 && table.layoutBuffer.byteLength === table.totalBytes);

  // 2. Membership round-trip incl. range.
  const r2 = base(); const rows2 = [r2, r2.slice(), r2.slice()];
  const t2 = buildQueryGroups(factsFor(rows2), new Int32Array([7, 8, 9]), 100);
  check("range encoding for contiguous [7,8,9]", t2.groupEncoding[0] === 0 && collectMembers(t2, 0).join() === "7,8,9");

  // 2b. Bitmap encoding domain is candidate SLOTS, not ordinals: with
  // corpus-scale sparse ordinals the bitmap must still round-trip exactly
  // (regression: ordinal-indexed bits overflowed the slot-sized pool).
  {
    const shared = base();
    const rowsB: number[][] = [];
    const ordsB: number[] = [];
    for (let i = 0; i < 80; i++) { rowsB.push(shared.slice()); ordsB.push(5000 + i * 37); }
    const other = base(); other[F.BODY_PHRASE_COUNT] = 9;
    rowsB.push(other); ordsB.push(999999);
    const tB = buildQueryGroups(factsFor(rowsB), Int32Array.from(ordsB), rowsB.length);
    const got = collectMembers(tB, 0).slice().sort((x, y) => x - y);
    const want = ordsB.slice(0, 80).sort((x, y) => x - y);
    check("bitmap round-trip with sparse corpus ordinals (slot domain)",
      tB.stats.bitmaps >= 1 && got.join() === want.join(),
      `bitmaps=${tB.stats.bitmaps} got=${got.length} want=${want.length}`);
  }

  // 3. Corpus groups: exact only.
  const cg = buildCorpusGroups([
    { ordinal: 0, titleIds: [1, 2], bodyIds: [3, 4] },
    { ordinal: 1, titleIds: [1, 2], bodyIds: [3, 4] },
    { ordinal: 2, titleIds: [1, 2], bodyIds: [3, 5] },
  ]);
  check("corpus exact groups: 2 groups, shared=2", cg.stats.groups === 2 && cg.stats.docsInSharedGroups === 2, JSON.stringify(cg.stats));

  // 4. Ranking: two signatures, comparator orders sig of `a` above sig of `f` (direct over related proxy).
  const sigOf = (fid: number) => table.groupSignature[fid] as number;
  const hint = (sid: number) => {
    for (let g = 0; g < table.groupCount; g++) if (sigOf(g) === sid) return { scoreQ6: table.featureScoreQ6[g] as number, bodyPhraseCount: 0 };
    return { scoreQ6: 0, bodyPhraseCount: 0 };
  };
  const cmp = (sa: number, sb: number) => (sa === sigOf(4) ? 1 : sb === sigOf(4) ? -1 : 0);
  const ranked = rankGroups(table, cmp, hint, 3);
  check("ranking respects limit>=3 and puts related last among first 3", ranked.ordinals.length >= 3 && ranked.ordinals[2] !== 60, ranked.ordinals.join(","));

  // 5. Cycle: comparator creates A>B, B>A impossible with total cmp; use rock-paper via sig ids mod 3.
  const cyc = rankGroups(table, (sa, sb) => (((sa - sb) % 3 + 3) % 3 === 1 ? -1 : ((sb - sa) % 3 + 3) % 3 === 1 ? 1 : 0), hint, 100);
  check("cycle ranking terminates and emits all 6", cyc.ordinals.length === 6, cyc.ordinals.join(","));

  // ---- Phase 2 ----
  // 6. Typed builder == Map builder (groups, members, scores, sig keys).
  {
    const rng = mulberry(777);
    const rows: number[][] = [];
    for (let i = 0; i < 5000; i++) {
      const r = base();
      r[F.BODY_PHRASE_COUNT] = Math.floor(rng() * 4);
      r[F.QUERY_COVERAGE_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number;
      r[F.VERSION_BAND] = Math.floor(rng() * 3);
      rows.push(r);
    }
    const f2 = factsFor(rows);
    const o2 = new Int32Array(5000);
    for (let i = 0; i < 5000; i++) o2[i] = Math.floor(rng() * 100000);
    const tTyped = buildQueryGroups(f2, o2, 100000);
    const tMap = buildQueryGroupsMap(f2, o2, 100000);
    let same = tTyped.featureSetCount === tMap.featureSetCount && tTyped.signatureCount === tMap.signatureCount &&
      tTyped.featureScoreQ6.length === tMap.featureScoreQ6.length;
    if (same) {
      for (let i = 0; i < tTyped.featureScoreQ6.length; i++) if (tTyped.featureScoreQ6[i] !== tMap.featureScoreQ6[i]) same = false;
      for (let g = 0; g < tTyped.groupCount; g++) {
        if (collectMembers(tTyped, g).join() !== collectMembers(tMap, g).join()) same = false;
      }
    }
    check("typed builder identical to Map builder (5k random)", same,
      `typed probes=${tTyped.stats.hashTableProbes} mapKind=${tMap.stats.builderKind}`);
  }

  // 7. §5.2 always-computed: sentinel -1 rejected, never grouped.
  {
    const bad = base(); bad[F.DIRECT_BODY_OCCURRENCE_COUNT] = -1;
    let threw = "";
    try { buildQueryGroups(factsFor([base(), bad]), new Int32Array([1, 2]), 10); } catch (e) { threw = String(e); }
    check("occurrence sentinel -1 rejected (§5.2 always-computed)", threw.includes("always-computed"), threw.slice(0, 80));
  }

  // 8. Morphology score-only: same signature, different score (kernel + production).
  {
    const mA = base(); const mB = base(); mB[F.FLAGS] |= FLAG.MORPHOLOGY_TITLE;
    const tM = buildQueryGroups(factsFor([mA, mB]), new Int32Array([1, 2]), 10);
    const keyA = kernelSigKey(mA); const keyB = kernelSigKey(mB);
    const scoreDiff = (scoreQ6FromFacts(new Int32Array(mB), 0) - scoreQ6FromFacts(new Int32Array(mA), 0)) / 1e6;
    check("morphology excluded from signature, in score (+0.4)",
      keyA === keyB && tM.signatureCount === 1 && Math.abs(scoreDiff - 0.4) < 1e-9,
      `sigEqual=${keyA === keyB} scoreDiff=${scoreDiff}`);
    const fvA: Partial<FeatureVector> = { morphologyMatch: false, queryCoverage: 0.5, titleCoverage: 0.5, coverageConceptCount: 1, queryTokenCount: 2, directClass: "weak" };
    const fvB = { ...fvA, morphologyMatch: true };
    check("production signature also ignores morphology",
      constraintSignature(fvA) === constraintSignature(fvB) && Math.abs(scoreFeatures(fvB) - scoreFeatures(fvA) - 0.4) < 1e-9);
  }

  // 9. Certified depths: related at position 100001 retains ~11, not 100001.
  {
    const N = 100001;
    const rows: number[][] = [];
    for (let i = 0; i < N - 1; i++) {
      const r = base();
      r[F.BODY_LEXICAL_MILLI] = 1000; r[F.LEXICAL_COVERAGE_MILLI] = 1000;
      r[F.BODY_PHRASE_COUNT] = i % 3;
      r[F.DIRECT_BODY_OCCURRENCE_COUNT] = (i % 3);
      r[F.VERSION_BAND] = Math.floor(i / 3) % 3;
      r[F.CONFIGURED_CLASS] = Math.floor(i / 9) % 3;
      rows.push(r);
    }
    const rel = base(); rel[F.RELEVANCE_KIND] = 1; rel[F.BODY_LEXICAL_MILLI] = 0; rel[F.LEXICAL_COVERAGE_MILLI] = 0; rel[F.BODY_PHRASE_COUNT] = 0;
    rows.push(rel);
    const ords = new Int32Array(N);
    for (let i = 0; i < N; i++) ords[i] = i;
    const tBig = buildQueryGroups(factsFor(rows), ords, N);
    const relSig = tBig.groupSignature[tBig.groupCount - 1] as number;
    const cmp = (sa: number, sb: number) => (sa === relSig ? 1 : sb === relSig ? -1 : 0);
    const cert = rankGroupsCertified(tBig, cmp, { limit: 10, relatedLimit: 5, strategy: "hybrid" });
    const relRow = cert.rows.find((r) => r.related);
    check("certified: related rank=100001, materialized=11, uniformRetained=100001",
      relRow?.rank === 100001 && cert.rows.length === 11 && cert.materializedTotal === 11 && cert.uniformRetained === 100001 && cert.countedTotal === 100001,
      `rows=${cert.rows.length} mat=${cert.materializedTotal} counted=${cert.countedTotal} uniform=${cert.uniformRetained} relRank=${relRow?.rank} sigs=${tBig.signatureCount}`);
  }

  // 10. Randomized adversarial: certified == brute-force oracle (hybrid + separate, cycles allowed).
  {
    const rng = mulberry(4242);
    let mismatches = 0;
    let worstMatRatio = 0;
    const trials = 300;
    for (let t = 0; t < trials; t++) {
      const n = 48;
      const rows: number[][] = [];
      for (let i = 0; i < n; i++) {
        const r = base();
        r[F.QUERY_COVERAGE_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number;
        r[F.BODY_PHRASE_COUNT] = Math.floor(rng() * 4);
        r[F.DIRECT_BODY_OCCURRENCE_COUNT] = Math.floor(rng() * 3);
        r[F.WEAK_PACK_ELIGIBLE] = rng() < 0.5 ? 1 : 0;
        r[F.EQUIVALENT_BODY_ONLY] = rng() < 0.3 ? 1 : 0;
        r[F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] = Math.floor(rng() * 5);
        r[F.VERSION_BAND] = Math.floor(rng() * 3);
        r[F.BODY_LEXICAL_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number;
        if (rng() < 0.12) { r[F.RELEVANCE_KIND] = 1; r[F.RELATIONSHIP_STRENGTH_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number; }
        rows.push(r);
      }
      const ords = new Int32Array(n);
      for (let i = 0; i < n; i++) ords[i] = i;
      // shuffle ordinals to exercise slice/range paths
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const tmp = ords[i] as number; ords[i] = ords[j] as number; ords[j] = tmp; }
      const tab = buildQueryGroups(factsFor(rows), ords, n);
      const S = tab.signatureCount;
      const mat: number[][] = Array.from({ length: S }, () => new Array<number>(S).fill(0));
      for (let a = 0; a < S; a++) for (let b = a + 1; b < S; b++) {
        const x = rng(); const v = x < 0.35 ? -1 : x < 0.7 ? 1 : 0;
        (mat[a] as number[])[b] = v; (mat[b] as number[])[a] = -v;
      }
      const cmpSig = (sa: number, sb: number) => (mat[sa] as number[])[sb] as number;
      const strategy = t % 2 === 0 ? "hybrid" : "separate";
      const oracle = bruteRequiredRows(tab, cmpSig, 5, 3, strategy);
      const cert = rankGroupsCertified(tab, cmpSig, { limit: 5, relatedLimit: 3, strategy });
      const sameRows = oracle.length === cert.rows.length &&
        oracle.every((o, i) => o.ordinal === (cert.rows[i] as CertifiedRow).ordinal && o.rank === (cert.rows[i] as CertifiedRow).rank && o.related === (cert.rows[i] as CertifiedRow).related);
      if (!sameRows) mismatches++;
      worstMatRatio = Math.max(worstMatRatio, cert.materializedTotal / Math.max(1, n));
    }
    check(`certified == oracle on ${trials} adversarial trials`, mismatches === 0,
      `mismatches=${mismatches} worstMaterializedRatio=${worstMatRatio.toFixed(2)}`);
  }

  // 10b. Phase 3 regressions + generalized proofs + producer contracts.
  {
    // (i) Bitmap offsets: TWO bitmap groups must both decode exactly (words
    // offset stored unscaled; double-scaling corrupted the 2nd group).
    {
      const docCount = 2000;
      const rows: number[][] = [];
      const ordList: number[] = [];
      const mk = (salt: number) => { const r = base(); r[F.BODY_LEXICAL_MILLI] = salt; return r; };
      const expA: number[] = []; const expB: number[] = [];
      for (let i = 0; i < 120; i++) { rows.push(mk(500)); ordList.push(i * 2); expA.push(i * 2); }
      for (let i = 0; i < 120; i++) { rows.push(mk(600)); ordList.push(i * 2 + 1); expB.push(i * 2 + 1); }
      const tab = buildQueryGroups(factsFor(rows), Int32Array.from(ordList), docCount);
      const encs = [...tab.groupEncoding].filter((e) => e === 2).length;
      const byKey = (salt: number) => {
        for (let g = 0; g < tab.groupCount; g++) {
          const fid = tab.groupFeatureSet[g] as number;
          if ((tab.featureFacts[fid * EVIDENCE_FACT_COUNT + F.BODY_LEXICAL_MILLI] as number) === salt) return g;
        }
        return -1;
      };
      const gA = byKey(500); const gB = byKey(600);
      const okA = gA >= 0 && collectMembers(tab, gA).join() === expA.join();
      const okB = gB >= 0 && collectMembers(tab, gB).join() === expB.join();
      const okM = gB >= 0 && [0, 1, 57, 119].every((j) => memberAt(tab, gB, j) === expB[j]);
      check("bitmap: 2 bitmap groups decode exactly (word-offset regression)",
        encs === 2 && okA && okB && okM, `bitmaps=${encs} okA=${okA} okB=${okB} okM=${okM}`);
    }
    // (ii) Typo packing: tier splits feature sets, not signatures or scores.
    {
      const r1 = base(); r1[F.TYPO_PACKED] = 1 * 10;
      const r2 = base(); r2[F.TYPO_PACKED] = 1 * 10 + 2 * 1000;
      const tab = buildQueryGroups(factsFor([r1, r2]), new Int32Array([0, 1]), 10);
      const scores = [...tab.featureScoreQ6];
      check("typo tier: split feature sets, same signature, equal score (+0.35)",
        tab.featureSetCount === 2 && tab.signatureCount === 1 && scores[0] === scores[1] && scores[0] === 362_500,
        `sets=${tab.featureSetCount} sigs=${tab.signatureCount} scores=${scores.join("/")} (12500 base lexical fx + 350000 typo)`);
    }
    // (iii) hashRetrieval masks FLAGS to retrieval bits only.
    {
      const mkArr = (flags: number) => { const a = base(); a[F.FLAGS] = flags; return new Int32Array(a); };
      const scoreOnly = hashRetrieval(mkArr(FLAG.MORPHOLOGY_TITLE), 0) === hashRetrieval(mkArr(0), 0);
      const retrievalBit = hashRetrieval(mkArr(FLAG.TOPICAL_RECALL), 0) !== hashRetrieval(mkArr(0), 0);
      check("hashRetrieval: score-only bits masked out, recall bits kept", scoreOnly && retrievalBit,
        `scoreOnlyEq=${scoreOnly} recallDiffers=${retrievalBit}`);
    }
    // (iv) Corpus groups honor lexicalFrequency (incl. undefined != {}).
    {
      const doc = (ordinal: number, lf?: Record<string, number>) => ({ ordinal, titleIds: [1], bodyIds: [2, 3], lexicalFrequency: lf });
      const cg = buildCorpusGroups([doc(0, { x: 1 }), doc(1, { x: 1 }), doc(2, {}), doc(3)]);
      check("corpusGroups: lexicalFrequency splits ({} != absent)",
        cg.stats.groups === 3 && cg.stats.docsInSharedGroups === 2, JSON.stringify(cg.stats));
    }
    // (v) perSignatureDepths hybrid accounting.
    {
      const order = new Int32Array([1, 1, 2, 3]);
      const isRel = new Uint8Array([0, 1, 0, 1]);
      const sep = perSignatureDepths(order, 2, 0, isRel, "separate");
      const hyb = perSignatureDepths(order, 2, 0, isRel, "hybrid");
      check("perSignatureDepths: hybrid counts related toward primary",
        sep.get(1) === 1 && sep.get(2) === 1 && !sep.has(3) && hyb.get(1) === 2 && !hyb.has(2),
        `sep=${JSON.stringify([...sep])} hyb=${JSON.stringify([...hyb])} (hybrid: i1 related row fills primary quota, loop breaks before sig2)`);
    }
    // (vi) Tied bucket ordering is member-wise, not feature-set concatenation.
    {
      const mk = (occ: number) => { const r = base(); r[F.DIRECT_BODY_OCCURRENCE_COUNT] = occ; return r; };
      const rows = [mk(2), mk(5), mk(5), mk(2), mk(5)]; // ordinals 0..4 interleaved sets
      const tab = buildQueryGroups(factsFor(rows), new Int32Array([0, 1, 2, 3, 4]), 100);
      const buckets = buildSignatureBuckets(tab);
      const all = buckets.flatMap((b) => b.membersSorted);
      check("bucket order member-wise on tied score/bp (ordinal interleave)",
        all.join() === "0,1,2,3,4", `order=${all.join()}`);
    }
    // (vii) Producer (Phase 4-A strict): directClass stamped; occurrence
    // attested; presence/range/4dp validation fail-closed (review §3c/§4).
    {
      const validEv = (over: Partial<GroupEvidenceInput> = {}): GroupEvidenceInput => ({
        queryCoverage: 0, titleCoverage: 0, titlePrefixQuality: 0, bodyLexicalMatch: 0.5,
        lexicalConceptCoverage: 0, contextualPrefixQuality: 0, configuredFormCoverage: 0,
        configuredFormEvidence: 0, relationshipStrength: 0,
        standaloneRecallScore: 0, topicalRecallScore: 0, equivalentRecallScore: 0,
        configuredPrefixRecallScore: 0, retrievalScore: 0,
        bodyPhraseCount: 0, directBodyOccurrenceCount: 2, equivalentRecallBodyOccurrenceCount: 0,
        titleTokenCount: 5, typoDistance: 0, queryTokenCount: 1, coverageConceptCount: 1,
        relevanceKind: "direct", occurrenceComputed: true,
        ...over,
      });
      const weakBody = validEv({ queryCoverage: 0.4 });
      const stamped = stampDirectClass(weakBody);
      const out = new Int32Array(EVIDENCE_FACT_COUNT);
      stampEvidenceFacts(weakBody, out, 0);
      const band = ((out[F.FLAGS] as number) >>> DIRECT_CLASS_SHIFT) & 3;
      const noneEv = producerEligibility(validEv({ directBodyOccurrenceCount: -1 })).eligible === false;
      let threw = "";
      try { stampEvidenceFacts(validEv({ directBodyOccurrenceCount: -1 }), out, 0); } catch (e) { threw = String(e); }
      const withRetrieval = producerEligibility(validEv({ retrievalScore: 0.5 }));
      const arrR = new Int32Array(EVIDENCE_FACT_COUNT);
      stampEvidenceFacts(validEv({ retrievalScore: 0.5 }), arrR, 0);
      const arr0 = new Int32Array(EVIDENCE_FACT_COUNT);
      stampEvidenceFacts(validEv(), arr0, 0);
      check("producer: absent directClass classified (not conflated to none)",
        stamped === classifyDirect(weakBody) && stamped !== "none" && band >= 1,
        `stamped=${stamped} band=${band}`);
      check("producer: occurrence sentinel/non-attested fails closed (eligibility + throw)",
        noneEv && threw.includes("occurrence-uncomputed"), threw.slice(0, 90));
      check("producer: retrievalScore modelled (fact 23 fx10000, score +0.5)",
        withRetrieval.eligible && (arrR[F.RETRIEVAL_SCORE_MILLI] as number) === 5000 &&
        scoreQ6FromFacts(arrR, 0) - scoreQ6FromFacts(arr0, 0) === 500_000,
        `elig=${withRetrieval.eligible} fact23=${arrR[F.RETRIEVAL_SCORE_MILLI]}`);
      // Strict validation battery (review §4 repros must now be ineligible).
      const bad: Array<[string, GroupEvidenceInput]> = [
        ["banana-version", validEv({ versionMatch: "banana" as never })],
        ["occ-negative", validEv({ directBodyOccurrenceCount: -5 })],
        ["occ-fractional", validEv({ directBodyOccurrenceCount: 1.5 })],
        ["occ-unattested", validEv({ occurrenceComputed: false })],
        ["missing-standalone-score", validEv({ standaloneRecallScore: undefined })],
        ["missing-equiv-occ", validEv({ equivalentRecallBodyOccurrenceCount: undefined })],
        ["typo-fractional", validEv({ typoDistance: 0.5 })],
        ["strength-range", validEv({ relationshipStrength: 2.0 })],
        ["strength-not-4dp", validEv({ relationshipStrength: 0.50005 })],
        ["coverage-not-4dp", validEv({ queryCoverage: 0.66666 })],
        ["title-tokens-overflow", validEv({ titleTokenCount: 70000 })],
        ["bad-relevance", validEv({ relevanceKind: "cousin" as never })],
      ];
      const rejected = bad.filter(([name, input]) => {
        const e = producerEligibility(input);
        if (e.eligible) cons.log(`producer accepted bad case ${name}`);
        return !e.eligible;
      }).length;
      check("producer strict validation rejects garbage battery (12 cases)",
        rejected === bad.length, `rejected=${rejected}/${bad.length} missingScoreReason=${producerEligibility(validEv({ standaloneRecallScore: undefined })).reasons.join(",")}`);
    }
    // (viii) P1 retain proof under the PRODUCTION PAIRWISE order (Phase 4-A):
    // deterministic retained-head checks + none fail-closed. (The old
    // 300-trial internal-oracle loop was vacuous — avg 58.9 sigs/60 docs,
    // skipped=0 — and is replaced by block (11)'s production differential.)
    {
      const rows: number[][] = [];
      const bps = [2, 5, 0, 3, 5, 1];
      for (let i = 0; i < 6; i++) {
        const r = base();
        r[F.WEAK_PACK_ELIGIBLE] = 1;
        r[F.BODY_PHRASE_COUNT] = bps[i] as number;
        rows.push(r);
      }
      const tab = buildQueryGroups(factsFor(rows), new Int32Array([0, 1, 2, 3, 4, 5]), 10);
      const sid0 = tab.groupSignature[0] as number;
      const proof = computeRetainProof(tab, { limit: 2, relatedLimit: 0, strategy: "separate" });
      const ordered = orderMembersWithinSignature(tab, sid0);
      const retained0 = proof.sound ? (proof.perSignature.find((x) => x.sigId === sid0)?.retainedOrdinals ?? []) : [];
      check("P1 pairwise retained head: tied-score weak members retained by bodyPhrase desc",
        proof.sound && retained0.join() === ordered.slice(0, 2).join() && retained0.join() === "1,4",
        `ordered=${ordered.join()} retained=${retained0.join()}`);
      const relRows = [base(), base()];
      relRows[1] = base(); relRows[1]![F.RELEVANCE_KIND] = 1;
      const tabRel = buildQueryGroups(factsFor(relRows), new Int32Array([0, 1]), 10);
      const noneProof = computeRetainProof(tabRel, { limit: 5, relatedLimit: 0, strategy: "none" });
      check("P1 none fails closed with related rows (production precondition)",
        !noneProof.sound && noneProof.failReason === "related-rows-under-none",
        `failReason=${noneProof.failReason}`);
    }
    // (ix) Ranking facade: uniform default; certified only behind flag.
    {
      const rows = [base(), base(), base()];
      const tab = buildQueryGroups(factsFor(rows), new Int32Array([0, 1, 2]), 10);
      const cmp = () => 0;
      const def = rankGrouped(tab, cmp, { limit: 2, relatedLimit: 1 });
      const gated = rankGrouped(tab, cmp, { limit: 2, relatedLimit: 1, depthMode: "certified" });
      const allowed = rankGrouped(tab, cmp, { limit: 2, relatedLimit: 1, depthMode: "certified", allowCertifiedDepth: true });
      check("ranking facade: uniform default, certified gated behind explicit flag",
        def.mode === "uniform" && gated.mode === "fail-closed" && allowed.mode === "certified",
        `${def.mode}/${gated.mode}/${allowed.mode}`);
    }
    // (x) Session reuse + facade end-to-end (split-by-fact audit).
    {
      const session = new GroupSession();
      const rows = [base(), base()];
      const facts = factsFor(rows);
      const cmp = () => 0;
      const planIn = { limit: 10, relatedLimit: 5, retainProofEnabled: true };
      const run1 = session.run(facts, new Int32Array([0, 1]), 10, cmp, planIn);
      const run2 = session.run(facts, new Int32Array([0, 1]), 10, cmp, planIn);
      const ev = (related: boolean): GroupEvidenceInput => ({
        bodyLexicalMatch: 0.5, queryCoverage: 0.5, titleCoverage: 0, titlePrefixQuality: 0,
        lexicalConceptCoverage: 0, contextualPrefixQuality: 0, configuredFormCoverage: 0,
        configuredFormEvidence: 0, standaloneRecallScore: 0, topicalRecallScore: 0,
        equivalentRecallScore: 0, configuredPrefixRecallScore: 0, retrievalScore: 0,
        bodyPhraseCount: 0, directBodyOccurrenceCount: 1, equivalentRecallBodyOccurrenceCount: 0,
        titleTokenCount: 5, typoDistance: 0, queryTokenCount: 1, coverageConceptCount: 1,
        relevanceKind: related ? "related" : "direct", relationshipStrength: related ? 0.8 : 0,
        occurrenceComputed: true,
      });
      const res = groupSearchOverFacts({
        evidences: [ev(false), ev(false), ev(true)],
        masks: [[1, 1], [1, 1], [0, 1]],
        ordinals: [0, 1, 2],
        docCount: 3,
        compareSignatures: cmp,
        plan: planIn,
      });
      check("session reuse (active=0 between runs) + groupSearchOverFacts split audit",
        session.active === 0 && session.runs === 2 && session.retainedBytes > 0 &&
        run1.proof?.sound === true && run2.proof?.sound === true &&
        res.mode === "grouped" && res.relationshipSplitOk && verifyRelationshipSplit(res.table).ok,
        `runs=${session.runs} retained=${session.retainedBytes} facade=${res.mode}`);
      void tsKernel;
    }
    // (xi) Producer differential: stamped facts' kernel signature == production
    // constraintSignature with the stamped class (absent directClass resolved).
    {
      const rng = mulberry(909);
      const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)] as T;
      let mismatch = 0;
      const inputs: unknown[] = [];
      for (let i = 0; i < 200; i++) {
        const input: GroupEvidenceInput = {
          exactTitleMatch: rng() < 0.3, exactTitleTokenMatch: rng() < 0.3,
          queryCoverage: pick([0, 0.5, 0.667, 0.999, 1]), titleCoverage: pick([0, 0.8, 1]),
          titlePrefixQuality: pick([0, 0.5, 1]), bodyLexicalMatch: pick([0, 0.5, 1]),
          lexicalConceptCoverage: pick([0, 0.5, 1]), bodyPhraseCount: pick([0, 1, 2, 5]),
          directBodyOccurrenceCount: pick([0, 1, 2]), phraseAdjacency: pick([0, 0.5, 1]),
          typoDistance: pick([0, 1, 2]), morphologyMatch: rng() < 0.3,
          shortLiteralLeadMatch: rng() < 0.2, dottedSpanComponentTitleMatch: rng() < 0.2,
          exactTitleOrSummaryPhrase: rng() < 0.2, ordinaryEquivalenceBodyMatch: rng() < 0.2,
          contextualTitlePrefix: rng() < 0.2, contextualPrefixQuality: pick([0, 0.5, 1]),
          standaloneRecallMatch: rng() < 0.2, topicalRecallMatch: rng() < 0.2,
          topicalRecallTitleMatch: rng() < 0.2, topicalPrimaryTitleMatch: rng() < 0.2,
          topicalRecallPhraseMatch: rng() < 0.2, equivalentRecallMatch: rng() < 0.2,
          equivalentRecallTitleMatch: rng() < 0.2, equivalentRecallBodyMatch: rng() < 0.2,
          configuredConceptMatch: pick([false, "form", "key-in-title"]) as GroupEvidenceInput["configuredConceptMatch"],
          versionMatch: pick([false, "dotted", "compact-weak"]) as GroupEvidenceInput["versionMatch"],
          relevanceKind: pick(["direct", "related"]) as GroupEvidenceInput["relevanceKind"],
          relationshipStrength: pick([0, 0.5, 1]), titleTokenCount: pick([0, 3, 7]),
          coverageConceptCount: pick([1, 2]),
          // Phase 4-A strict presence fields (queryTokenCount held constant:
          // query-constant by kernel contract; production bands it in sig).
          configuredFormCoverage: 0, configuredFormEvidence: pick([0, 0.5, 1]),
          standaloneRecallScore: pick([0, 0.5, 1]), topicalRecallScore: pick([0, 0.5, 1]),
          equivalentRecallScore: pick([0, 0.5, 1]), configuredPrefixRecallScore: pick([0, 0.5, 1]),
          retrievalScore: pick([0, 0.5, 1]),
          equivalentRecallBodyOccurrenceCount: pick([0, 1, 3]),
          queryTokenCount: 1, occurrenceComputed: true,
        };
        const arr = new Int32Array(EVIDENCE_FACT_COUNT);
        stampEvidenceFacts(input, arr, 0);
        const kern = new Uint32Array(4);
        signatureKey128(arr, 0, kern, 0);
        const fv = { ...(input as unknown as Partial<FeatureVector>), directClass: stampDirectClass(input) };
        (inputs as unknown[]).push([input, [...kern].join(","), String(constraintSignature(fv))]);
      }
      // Pairwise-equality differential (kernel bitfield vs production array
      // encodings differ; equality relations must coincide).
      for (let i = 0; i + 1 < inputs.length; i++) {
        const A = inputs[i] as [unknown, string, string];
        const B = inputs[i + 1] as [unknown, string, string];
        if ((A[1] === B[1]) !== (A[2] === B[2])) mismatch++;
      }
      check("producer differential: kernel/production sig equality coincide with stamped class (200 random)",
        mismatch === 0, `mismatches=${mismatch}`);
    }
  }

  // 10c. Phase 4: schema-v2 audit (facts 18-23 score-only) + block-discovery
  // bound soundness / counterexample search (>=300 trials).
  {
    // (i) Audit: varying each fact 18..23 changes score, never the signature key.
    {
      let auditOk = true;
      const base24 = new Int32Array(EVIDENCE_FACT_COUNT);
      base24[F.BODY_CONCEPT_MASK] = 1;
      base24[F.BODY_LEXICAL_MILLI] = 500;
      const k0 = new Uint32Array(4);
      signatureKey128(base24, 0, k0, 0);
      const s0 = scoreQ6FromFacts(base24, 0);
      for (let fIdx = 18; fIdx <= 23; fIdx++) {
        const probe = Int32Array.from(base24);
        probe[fIdx] = 1000;
        const k = new Uint32Array(4);
        signatureKey128(probe, 0, k, 0);
        if ([...k].join() !== [...k0].join()) auditOk = false;
        if (scoreQ6FromFacts(probe, 0) === s0) auditOk = false;
      }
      check("schema v2 audit: facts 18-23 are score-only (signature-invariant)", auditOk,
        "signatureKey128 w0-w3 unchanged for all 18..23 probes; scores changed");
    }
    // (ii) Block bound >= every doc score in block; no required doc in a
    // skipped block; fail-closed paths. Extractor mirrors the production
    // literal formulas the bound ingredients are derived from (titlePrefixQuality
    // literal path, coverage fractions, contiguous phrase count).
    {
      const rng = mulberry(2024);
      const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)] as T;
      const vocab = Array.from({ length: 40 }, (_, i) => `w${i}`);
      const countSeq = (seq: readonly string[], pat: readonly string[]): number => {
        let c = 0;
        for (let i = 0; i + pat.length <= seq.length; i++) {
          if (pat.every((t, j) => seq[i + j] === t)) c++;
        }
        return c;
      };
      const docFacts = (doc: DiscoveryDoc, terms: string[]): Int32Array => {
        const nT = terms.length;
        const titleLen = Math.max(1, doc.titleTokens.length);
        let titleHits = 0, bodyHits = 0, eitherHits = 0, titleCovSum = 0, occ = 0;
        let matchedChars = 0, totalChars = 0;
        const masksT = terms.map((t) => doc.titleTokens.filter((x) => x === t).length);
        const masksB = terms.map((t) => doc.bodyTokens.filter((x) => x === t).length);
        terms.forEach((t, i) => {
          totalChars += t.length;
          if ((masksT[i] as number) > 0) { titleHits++; matchedChars += t.length; }
          if ((masksB[i] as number) > 0) bodyHits++;
          if ((masksT[i] as number) > 0 || (masksB[i] as number) > 0) eitherHits++;
          titleCovSum += ((masksT[i] as number) / titleLen) * 10000;
          occ += masksB[i] as number;
        });
        const cov = titleHits / nT;
        const comp = totalChars ? matchedChars / totalChars : 0;
        const tight = Math.min(1, nT / titleLen);
        const pq = Math.round(10000 * (0.5 * cov + 0.3 * comp + 0.2 * tight));
        const phrase = nT >= 2 ? countSeq(doc.bodyTokens, terms) : (masksB[0] as number);
        const adjQ4 = nT >= 2 ? (countSeq(doc.titleTokens, terms) > 0 ? 4 : countSeq(doc.bodyTokens, terms) > 0 ? 2 : 0) : 0;
        let flags = 0;
        if (titleHits > 0) flags |= FLAG.EXACT_TITLE_TOKEN | FLAG.TYPED_SURFACE;
        if (doc.titleTokens.join(" ") === terms.join(" ")) flags |= FLAG.EXACT_TITLE;
        if (nT >= 2) flags |= FLAG.MULTI_CONCEPT;
        flags |= ((titleHits > 0 ? 3 : bodyHits > 0 ? 1 : 0) << DIRECT_CLASS_SHIFT);
        const facts = new Int32Array(EVIDENCE_FACT_COUNT);
        let tm = 0, bm = 0;
        terms.forEach((_, i) => { if ((masksT[i] as number) > 0) tm |= 1 << i; if ((masksB[i] as number) > 0) bm |= 1 << i; });
        facts[F.TITLE_CONCEPT_MASK] = tm;
        facts[F.BODY_CONCEPT_MASK] = bm;
        facts[F.FLAGS] = flags;
        facts[F.QUERY_COVERAGE_MILLI] = Math.round(cov * 10000);
        facts[F.TITLE_COVERAGE_MILLI] = Math.min(10000, Math.round(titleCovSum));
        facts[F.TITLE_PREFIX_QUALITY_MILLI] = Math.min(10000, pq);
        facts[F.BODY_LEXICAL_MILLI] = Math.round((bodyHits / nT) * 10000);
        facts[F.LEXICAL_COVERAGE_MILLI] = Math.round((eitherHits / nT) * 10000);
        facts[F.BODY_PHRASE_COUNT] = phrase;
        facts[F.DIRECT_BODY_OCCURRENCE_COUNT] = occ;
        facts[F.PHRASE_ADJACENCY_Q4] = adjQ4;
        facts[F.TITLE_TOKEN_COUNT] = titleLen;
        return facts;
      };
      const assumptions: DiscoveryAssumptions = {
        completeLiterals: true, noConfiguredConcepts: true, noVersionTokens: true, noShortLiteral: true,
      };
      let violations = 0;
      let trialsWithSkips = 0;
      const TRIALS = 300;
      for (let t = 0; t < TRIALS; t++) {
        const nDocs = 256 + (t % 3) * 128;
        const nTerms = 1 + Math.floor(rng() * 3);
        const qTerms: string[] = [];
        while (qTerms.length < nTerms) { const w = pick(vocab); if (!qTerms.includes(w)) qTerms.push(w); }
        const docs: DiscoveryDoc[] = [];
        // Half the trials cluster weak docs into early blocks (exercises the
        // skip path: weak blocks' bounds fall below the strong-doc threshold);
        // other half are homogeneous random (bound usually cannot skip).
        const clustered = t % 2 === 0;
        const weakCutoff = Math.floor(nDocs * 0.7);
        const pickNonQ = () => { let w = pick(vocab); while (qTerms.includes(w)) w = pick(vocab); return w; };
        for (let i = 0; i < nDocs; i++) {
          const weak = clustered && i < weakCutoff;
          const titleLen = 1 + Math.floor(rng() * 8);
          const title: string[] = Array.from({ length: titleLen }, () => (weak ? pickNonQ() : pick(vocab)));
          const body: string[] = Array.from({ length: 20 + Math.floor(rng() * 40) }, () => (weak && rng() < 0.9 ? pickNonQ() : pick(vocab)));
          if (weak) {
            if (rng() < 0.5) body[Math.floor(rng() * body.length)] = pick(qTerms); // single body hit, no title hit
          } else {
            // Plant deterministic exact-title strong docs at the head of the
            // normal region so the required-prefix threshold is high
            // (exact-title score stack) and weak blocks become skippable.
            if (clustered && i >= weakCutoff && i < weakCutoff + 6) { title.splice(0, title.length, ...qTerms); }
            else if (rng() < 0.06) { title.splice(0, title.length, ...qTerms); }
            if (rng() < 0.25) { const at = Math.floor(rng() * Math.max(1, body.length - nTerms)); body.splice(at, nTerms, ...qTerms); }
            if (rng() < 0.2) { const tok = pick(qTerms); for (let k = 0; k < 3; k++) body.push(tok); }
          }
          docs.push({ ordinal: i, titleTokens: title, bodyTokens: body, related: weak ? false : rng() < 0.1 });
        }
        const index = buildBlockDiscovery(docs);
        // Oracle scores + required sets.
        type D = { ord: number; score: number; related: boolean; block: number };
        const scored: D[] = [];
        for (const doc of docs) {
          if (!qTerms.some((tm) => doc.titleTokens.includes(tm) || doc.bodyTokens.includes(tm))) continue;
          const facts = docFacts(doc, qTerms);
          scored.push({
            ord: doc.ordinal, score: scoreQ6FromFacts(facts, 0),
            related: doc.related === true, block: Math.floor(doc.ordinal / 128),
          });
        }
        const strategy = t % 2 === 0 ? "hybrid" : "separate";
        const byScore = [...scored].sort((a, b) => (b.score - a.score) || (a.ord - b.ord));
        const required = new Set<number>();
        let prim = 0, rel = 0;
        for (const d of byScore) {
          const eligP = strategy === "hybrid" || !d.related;
          const req = (eligP && prim < 5) || (d.related && rel < 3);
          if (!req) continue;
          if (eligP) prim++;
          if (d.related) rel++;
          required.add(d.ord);
        }
        // Threshold is the PRIMARY required floor; related docs are protected
        // separately via relatedNeeded (their scores can be far below primary).
        const primaryRequired = byScore.filter((d) => required.has(d.ord) && (strategy === "hybrid" || !d.related));
        const threshold = primaryRequired.length ? Math.min(...primaryRequired.map((d) => d.score)) : 0;
        // (a) bound >= doc score for every participating doc.
        const boundCache = new Map<number, number>();
        for (const d of scored) {
          if (!boundCache.has(d.block)) {
            const bnd = boundFactsForBlock(index, qTerms, d.block, assumptions);
            boundCache.set(d.block, bnd ? bnd.scoreQ6 : -1);
          }
          if ((boundCache.get(d.block) as number) < d.score) violations++;
        }
        // (b) no required doc in a skipped block.
        const res = discoverBlocks(index, qTerms, {
          thresholdScoreQ6: threshold, relatedNeeded: rel > 0, internalAssumptions: assumptions,
        });
        if (res.skippedBlocks > 0) trialsWithSkips++;
        const cand = new Set(res.candidateBlocks);
        for (const ord of required) {
          if (!cand.has(Math.floor(ord / 128))) violations++;
        }
      }
      check(`block bound sound + skipped blocks hold no required docs (${TRIALS} trials, phrase/multi/related)`,
        violations === 0, `violations=${violations} trialsWithSkips=${trialsWithSkips}`);
      // (c) fail-closed paths + sparse choice.
      const idx2 = buildBlockDiscovery([
        { ordinal: 0, titleTokens: ["alpha"], bodyTokens: ["alpha", "beta"] },
        { ordinal: 1, titleTokens: ["gamma"], bodyTokens: ["beta"] },
      ]);
      const fc1 = discoverBlocks(idx2, ["alpha"], { thresholdScoreQ6: 999_000_000, relatedNeeded: false, internalAssumptions: { ...assumptions, completeLiterals: false } });
      const fc2 = discoverBlocks(idx2, ["nosuchterm"], { thresholdScoreQ6: 0, relatedNeeded: false, internalAssumptions: assumptions });
      const fc3 = boundFactsForBlock(idx2, ["nosuchterm"], 0, assumptions);
      check("discovery fails closed (assumptions unmet / unknown term)",
        fc1.mode === "fail-closed" && fc1.skippedBlocks === 0 && fc2.mode === "fail-closed" && fc3 === null,
        `${fc1.mode}/${fc2.mode}/${fc3}`);
      check("chooseDiscoveryPath: sparse below measured DF threshold (0.5 bracket), dense above",
        chooseDiscoveryPath(100, 100000) === "sparse" && chooseDiscoveryPath(90000, 100000) === "dense");
    }
  }

  // 11. Conformance: kernel signature keys vs production constraintSignature (milli-grid pairs).
  {
    const rng = mulberry(31337);
    const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)] as T;
    const gen = (): Partial<FeatureVector> => ({
      exactTitleMatch: rng() < 0.3, exactTitleTokenMatch: rng() < 0.3, typedSurfaceTitleMatch: rng() < 0.3,
      queryCoverage: pick([0, 0.25, 0.5, 0.666, 0.667, 0.8, 0.998, 0.999, 1]),
      titleCoverage: pick([0, 0.5, 0.799, 0.8, 1]),
      titlePrefixQuality: pick([0, 0.25, 0.499, 0.5, 0.75, 1]),
      bodyLexicalMatch: pick([0, 0.5, 0.999, 1]),
      lexicalConceptCoverage: pick([0, 0.5, 0.999, 1]),
      bodyPhraseCount: pick([0, 1, 2, 5]),
      directBodyOccurrenceCount: pick([0, 1, 2, 4]),
      phraseAdjacency: pick([0, 0.5, 1]),
      typoDistance: pick([0, 1, 2, 3]),
      morphologyMatch: rng() < 0.3,
      configuredConceptMatch: pick([undefined, "form", "key-in-title"]) as Partial<FeatureVector>["configuredConceptMatch"],
      canonicalKeyTitle: rng() < 0.2,
      versionMatch: pick([undefined, "dotted", "compact-weak", "dotted-weak"]) as Partial<FeatureVector>["versionMatch"],
      shortLiteralLeadMatch: rng() < 0.2,
      dottedSpanComponentTitleMatch: rng() < 0.2,
      exactTitleOrSummaryPhrase: rng() < 0.2,
      ordinaryEquivalenceBodyMatch: rng() < 0.2,
      contextualTitlePrefix: rng() < 0.2,
      contextualPrefixQuality: pick([0, 0.25, 0.5, 0.75, 1]),
      standaloneRecallMatch: rng() < 0.2,
      topicalRecallMatch: rng() < 0.2,
      topicalRecallTitleMatch: rng() < 0.2,
      topicalPrimaryTitleMatch: rng() < 0.2,
      topicalRecallPhraseMatch: rng() < 0.2,
      equivalentRecallMatch: rng() < 0.2,
      equivalentRecallTitleMatch: rng() < 0.2,
      equivalentRecallBodyMatch: rng() < 0.2,
      relevanceKind: pick(["direct", "related"]) as Partial<FeatureVector>["relevanceKind"],
      relationshipStrength: pick([0, 0.25, 0.5, 0.8, 1]),
      titleTokenCount: pick([0, 3, 7, 12]),
      coverageConceptCount: pick([1, 2, 3]),
      queryTokenCount: 2,
      directClass: pick(["none", "weak", "moderate", "strong"]) as Partial<FeatureVector>["directClass"],
    });
    const fvs: Array<Partial<FeatureVector>> = [];
    for (let i = 0; i < 300; i++) fvs.push(gen());
    let sigMismatch = 0, scoreMismatch = 0, pairs = 0;
    for (let i = 0; i + 1 < fvs.length; i++) {
      const A = fvs[i] as Partial<FeatureVector>; const B = fvs[i + 1] as Partial<FeatureVector>;
      pairs++;
      const prodEq = constraintSignature(A) === constraintSignature(B);
      const kernEq = kernelSigKey(fvToFacts(A)) === kernelSigKey(fvToFacts(B));
      if (prodEq !== kernEq) sigMismatch++;
      const ksA = scoreQ6FromFacts(new Int32Array(fvToFacts(A)), 0) / 1e6;
      const psA = Number(scoreFeatures(A).toFixed(6));
      if (Math.abs(ksA - psA) > 2e-6) scoreMismatch++;
    }
    check("kernel sig keys == production constraintSignature on milli-grid pairs",
      sigMismatch === 0, `pairs=${pairs} sigMismatch=${sigMismatch}`);
    check("kernel score == scoreFeatures (modelled fields, ±2e-6)",
      scoreMismatch === 0, `scoreMismatch=${scoreMismatch}/${pairs}`);
    // Documented divergence: absent directClass ("") vs "none" differ in production,
    // conflated by kernel band 0. Contract: producer must always stamp a class.
    const baseFv = fvs[0] as Partial<FeatureVector>;
    const fvNone = { ...baseFv, directClass: "none" as const };
    const fvAbsent = { ...baseFv }; delete (fvAbsent as unknown as Record<string, unknown>).directClass;
    check("documented divergence: absent-vs-none directClass (producer must stamp class)",
      constraintSignature(fvNone) !== constraintSignature(fvAbsent) &&
      kernelSigKey(fvToFacts(fvNone)) === kernelSigKey(fvToFacts(fvAbsent)),
      "expected divergence");
  }

    // (11) Phase 4-A production differential (review §1b replacement):
    // >=1000 randomized trials vs the REAL production ranker (rankCandidates),
    // constraintSignature and scoreFeatures — independent oracle, adversarial
    // few-signature shapes (reviewer T1/T2/T3/T4 families), non-vacuity
    // asserted (skipped>0 required). 0 violations required.
    {
      const mkFv = (over: Partial<FeatureVector> = {}): FeatureVector => ({
        exactTitleMatch: false, exactTitleTokenMatch: false, typedSurfaceTitleMatch: false,
        titleCoverage: 0, queryCoverage: 0, titlePrefixQuality: 0, contextualTitlePrefix: false,
        matchedPrefixTokens: [], activeFinalPrefix: null, completedTitleToken: null,
        unmatchedTitleTokensAfter: 0, titleSequenceTightness: 0, contextualPrefixQuality: 0,
        configuredConceptMatch: false,
        configuredConceptFieldEvidence: { title: false, summary: false, body: false },
        morphologyMatch: false, typoDistance: 0, versionMatch: false,
        shortLiteralLeadMatch: false, dottedSpanComponentTitleMatch: false, phraseAdjacency: 0,
        bodyLexicalMatch: 0, lexicalConceptCoverage: 0, coverageConceptCount: 1,
        ordinaryEquivalenceBodyMatch: false, titleTokenCount: 5, configuredFormEvidence: 0,
        configuredFormCoverage: 0, configuredFormBodyMatch: false, canonicalKeyTitle: false,
        queryTokenCount: 1, normalizedQueryPhrase: "", matchingPhraseKey: null,
        bodyPhraseCount: 0, bodyPhraseFrequency: 0, titlePhraseFrequency: 0,
        summaryPhraseFrequency: 0, exactTitleOrSummaryPhrase: false,
        equivalentRecallBodyOccurrenceCount: 0, directBodyOccurrenceCount: 0,
        relationshipStrength: 0, relationshipType: null, relationshipSourceId: null,
        retrievalScore: 0, relevanceKind: "direct", directClass: "none",
        ...over,
      });
      const hitOf = (fv: FeatureVector, i: number) => ({
        document: { id: `d${String(i).padStart(4, "0")}` },
        features: fv,
        retrievalSources: [],
        score: Number(scoreFeatures(fv).toFixed(6)),
      }) as unknown as Parameters<typeof rankCandidates>[0][number];
      const prodRounded = (fv: FeatureVector) => Number(scoreFeatures(fv).toFixed(6));
      const kernRounded = (fv: FeatureVector) => Number((scoreQ6FromFacts(new Int32Array(fvToFacts(fv)), 0) / 1e6).toFixed(6));

      // (11a) Band-edge twins: kernel sig/score equality == production's, both ways.
      const twin = (a: FeatureVector, b: FeatureVector) =>
        constraintSignature(a) === constraintSignature(b) === (kernelSigKey(fvToFacts(a)) === kernelSigKey(fvToFacts(b))) &&
        (prodRounded(a) === prodRounded(b)) === (kernRounded(a) === kernRounded(b));
      const qc = (v: number) => mkFv({ queryCoverage: v, bodyLexicalMatch: 0.5 });
      const tc = (v: number) => mkFv({ titleCoverage: v, bodyLexicalMatch: 0.5 });
      const pq = (v: number) => mkFv({ titlePrefixQuality: v, bodyLexicalMatch: 0.5 });
      const rel = (v: number) => mkFv({ relevanceKind: "related", relationshipStrength: v, bodyLexicalMatch: 0.25 });
      const twinsOk =
        twin(qc(0.6666), qc(0.667)) && twin(qc(0.6667), qc(0.667)) &&
        twin(qc(0.9986), qc(0.9992)) && twin(qc(0.999), qc(1)) &&
        twin(tc(0.7996), tc(0.8003)) && twin(tc(0.8), tc(0.8003)) &&
        twin(pq(0.4996), pq(0.5003)) && twin(pq(0.5), pq(0.6666)) &&
        twin(rel(0.5001), rel(0.5004)) && twin(rel(0.5001), rel(0.5001)) &&
        twin(mkFv({ standaloneRecallScore: 0.4999, standaloneRecallMatch: true, retrievalScore: 1 }),
          mkFv({ standaloneRecallScore: 0.5004, standaloneRecallMatch: true, retrievalScore: 1 })) &&
        twin(mkFv({ bodyLexicalMatch: 0.5, typoDistance: 1, retrievalScore: 0.65 }),
          mkFv({ bodyLexicalMatch: 0.5, typoDistance: 0, retrievalScore: 1 }));
      check("band-edge twins: kernel sig/score equality == production (2/3, FULL, 0.8, 0.5, strength, sub-milli)",
        twinsOk, "");

      // (11b) Reviewer repros T1/T2/T3 now passing (production order == kernel order).
      const prodOrder = (fvs: FeatureVector[]) =>
        rankCandidates(fvs.map((fv, i) => hitOf(fv, i))).map((h) => Number(String((h.document as { id: string }).id).slice(1)));
      const kernOrder = (fvs: FeatureVector[]) => {
        const tab = buildQueryGroups(factsFor(fvs.map((fv) => fvToFacts(fv))), Int32Array.from(fvs.map((_, i) => i)), fvs.length);
        const all: number[] = [];
        for (let g = 0; g < tab.groupCount; g++) all.push(...orderMembersWithinSignature(tab, tab.groupSignature[g] as number));
        return { tab, members: [...new Set(all)] };
      };
      const equivFv = (occ: number) => mkFv({
        equivalentRecallMatch: true, equivalentRecallBodyMatch: true, equivalentRecallScore: 0.5,
        equivalentRecallBodyOccurrenceCount: occ, retrievalScore: 1, directClass: "weak",
      });
      const t1 = [equivFv(1), equivFv(5)];
      const t1k = kernOrder(t1);
      check("T1 equivalent-body tier: production == kernel pairwise order (occ 5 beats occ 1 despite id)",
        JSON.stringify(prodOrder(t1)) === JSON.stringify(t1k.members) && t1k.members.join() === "1,0",
        `prod=${prodOrder(t1).join()} kern=${t1k.members.join()}`);
      const weakFv = (bp: number, morph = false) => mkFv({
        queryTokenCount: 1, bodyLexicalMatch: 0.5, directClass: "weak", bodyPhraseCount: bp,
        morphologyMatch: morph, retrievalScore: 1,
      });
      const t2 = [weakFv(4), weakFv(5, true), weakFv(3)];
      const t2k = kernOrder(t2);
      check("T2 mixed weak-pack eligibility: production == kernel (no global boolean)",
        JSON.stringify(prodOrder(t2)) === JSON.stringify(t2k.members),
        `prod=${prodOrder(t2).join()} kern=${t2k.members.join()} sigs=${t2k.tab.signatureCount}`);
      const t3 = [
        mkFv({ standaloneRecallMatch: true, standaloneRecallScore: 0.4999, retrievalScore: 1, bodyLexicalMatch: 0.5 }),
        mkFv({ standaloneRecallMatch: true, standaloneRecallScore: 0.5004, retrievalScore: 1, bodyLexicalMatch: 0.5 }),
      ];
      const t3k = kernOrder(t3);
      check("T3 sub-milli scores: production == kernel despite milli merge (0.4999 vs 0.5004)",
        JSON.stringify(prodOrder(t3)) === JSON.stringify(t3k.members) && t3k.members.join() === "1,0",
        `prod=${prodOrder(t3).join()} kern=${t3k.members.join()}`);
      // S5 facade regression: related row below truncation survives uniform facade.
      {
        const rows: number[][] = [];
        for (let i = 0; i < 50; i++) { const r = base(); r[F.RETRIEVAL_SCORE_MILLI] = 10000; rows.push(r); }
        const rr = base(); rr[F.RELEVANCE_KIND] = 1; rr[F.RELATIONSHIP_STRENGTH_MILLI] = 8000; rr[F.RETRIEVAL_SCORE_MILLI] = 5000; rows.push(rr);
        const tab = buildQueryGroups(factsFor(rows), Int32Array.from(rows.map((_, i) => i)), 51);
        const uni = rankGrouped(tab, () => 0, { limit: 10, relatedLimit: 1, strategy: "separate" });
        check("S5 facade: deep related row (global rank 51) retained under limit10/related1",
          uni.mode === "uniform" && uni.requiredOrdinals.includes(50) && uni.requiredOrdinals.length === 11,
          uni.mode === "uniform" ? `required=${uni.requiredOrdinals.join()}` : uni.mode);
      }

      // (11c) 1000-trial differential vs production rankCandidates.
      const rng = mulberry(20261231);
      const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)] as T;
      const qcEdges = [0, 0.5, 0.6666, 0.6667, 0.9986, 0.999, 1] as const;
      const tcEdges = [0, 0.5, 0.7996, 0.8, 0.8003, 1] as const;
      const shapeTemplates = (shape: number): Array<(i: number) => FeatureVector> => {
        if (shape === 0) return [ // weakpack-body (qtc=1)
          (i) => mkFv({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: i % 6, directBodyOccurrenceCount: i % 3 }),
          (i) => mkFv({ bodyLexicalMatch: 0.5, directClass: "weak", morphologyMatch: true, retrievalScore: 1, bodyPhraseCount: (i * 2) % 7, directBodyOccurrenceCount: i % 2 }),
          (i) => mkFv({ bodyLexicalMatch: 0.5, directClass: "none", retrievalScore: 1, bodyPhraseCount: (i * 3) % 5 }),
        ];
        if (shape === 1) return [ // equivalent-body-only (qtc=1)
          (i) => mkFv({ equivalentRecallMatch: true, equivalentRecallBodyMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, directClass: "weak", equivalentRecallBodyOccurrenceCount: i % 7, directBodyOccurrenceCount: i % 3 }),
          (i) => mkFv({ equivalentRecallMatch: true, equivalentRecallBodyMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, directClass: "none", equivalentRecallBodyOccurrenceCount: (i * 2) % 5 }),
          (i) => mkFv({ equivalentRecallMatch: true, equivalentRecallTitleMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, equivalentRecallBodyOccurrenceCount: i % 4 }),
        ];
        if (shape === 2) return [ // title-multi (qtc=3): band edges, sub-milli, typo compensation
          (i) => mkFv({ queryTokenCount: 3, coverageConceptCount: 3, queryCoverage: pick(qcEdges), titleCoverage: pick(tcEdges), titlePrefixQuality: pick(qcEdges), bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "moderate", titleTokenCount: 3, retrievalScore: pick([0.4999, 0.5004, 0.9999, 1.0001, 1] as const), relevanceKind: "direct" }),
          (i) => mkFv({ queryTokenCount: 3, coverageConceptCount: 3, queryCoverage: pick(qcEdges), titleCoverage: pick(tcEdges), bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "moderate", titleTokenCount: 3, typoDistance: 1, retrievalScore: 0.65 }),
          (i) => mkFv({ queryTokenCount: 3, coverageConceptCount: 3, exactTitleMatch: true, queryCoverage: 1, titleCoverage: 1, bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "strong", titleTokenCount: 2 + (i % 3), retrievalScore: pick([0.9999, 1.0001] as const) }),
        ];
        return [ // related twins (qtc=1)
          (i) => mkFv({ relevanceKind: "related", relationshipStrength: pick([0.5001, 0.5004, 0.5002, 0.8, 0.7999] as const), bodyLexicalMatch: 0.25, retrievalScore: 1, bodyPhraseCount: i % 3 }),
          (i) => mkFv({ relevanceKind: "related", relationshipStrength: pick([0.5001, 0.5004] as const), bodyLexicalMatch: 0.25, retrievalScore: 1 }),
          (i) => mkFv({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: i % 4 }),
        ];
      };
      let violations = 0;
      let firstViolation = "";
      let trialsWithSkipped = 0;
      let skippedTotal = 0;
      let matchesTotal = 0;
      const TRIALS = 1000;
      for (let t = 0; t < TRIALS; t++) {
        const shape = t % 4;
        const templates = shapeTemplates(shape);
        const fvs: FeatureVector[] = [];
        for (const tpl of templates) {
          const count = 6 + Math.floor(rng() * 20);
          for (let i = 0; i < count && fvs.length < 80; i++) fvs.push(tpl(i));
        }
        const n = fvs.length;
        const anyRelated = fvs.some((f) => f.relevanceKind === "related");
        const strategy = (!anyRelated && t % 5 === 4 ? "none" : (t % 3 === 0 ? "hybrid" : "separate")) as "hybrid" | "separate" | "none";
        const limit = pick([3, 5, 10] as const);
        const relatedLimit = pick([0, 2, 3] as const);
        const fail = (what: string) => { violations++; if (!firstViolation) firstViolation = `trial=${t} shape=${shape} ${what}`; };
        // (a) conformance both directions.
        const byFacts = new Map<string, string>();
        const byProd = new Map<string, string>();
        for (const fv of fvs) {
          const row = fvToFacts(fv);
          const fk = row.join(",");
          const pk = `${constraintSignature(fv)}|${prodRounded(fv)}`;
          const kk = kernelSigKey(row);
          const prevF = byFacts.get(fk);
          if (prevF !== undefined && prevF !== pk) fail("(a) same facts, different production sig/score");
          byFacts.set(fk, pk);
          const prevP = byProd.get(pk);
          if (prevP !== undefined && prevP !== kk) fail("(a2) same production sig+score, different kernel sig");
          byProd.set(pk, kk);
        }
        // Oracle required rows (production accounting).
        const ranked = rankCandidates(fvs.map((fv, i) => hitOf(fv, i)));
        const oracleOrder = ranked.map((h) => Number(String((h.document as { id: string }).id).slice(1)));
        const oracleRequired: number[] = [];
        {
          let prim = 0, rel2 = 0;
          for (const ord of oracleOrder) {
            const related = fvs[ord]?.relevanceKind === "related";
            const eligP = strategy === "hybrid" || !related;
            let req = false;
            if (eligP && prim < limit) { prim++; req = true; }
            if (related && rel2 < relatedLimit) { rel2++; req = true; }
            if (req) oracleRequired.push(ord);
          }
        }
        // Kernel table + production comparator on representative hits.
        const rows = fvs.map((fv) => fvToFacts(fv));
        const tab = buildQueryGroups(factsFor(rows), Int32Array.from(fvs.map((_, i) => i)), n);
        const repHit = new Map<number, ReturnType<typeof hitOf>>();
        for (const b of buildSignatureBuckets(tab)) {
          const repOrd = b.membersEncounter[0] as number; // production rep = first encounter member
          repHit.set(b.sigId, hitOf(fvs[repOrd] as FeatureVector, repOrd));
        }
        const cmpSigs = (a: number, b: number) =>
          compareConstraint(repHit.get(a) as never, repHit.get(b) as never).order;
        // (b) P1 retained superset.
        const proof = computeRetainProof(tab, { limit, relatedLimit, strategy });
        if (!proof.sound) {
          fail(`(b) proof unsound: ${proof.failReason}`);
        } else {
          const retained = new Set<number>();
          for (const sr of proof.perSignature) for (const o of sr.retainedOrdinals) retained.add(o);
          for (const o of oracleRequired) if (!retained.has(o)) fail(`(b) required ordinal ${o} not retained`);
          if (proof.skippedTotal > 0) trialsWithSkipped++;
          skippedTotal += proof.skippedTotal;
          matchesTotal += proof.totalMatches;
        }
        // (c) uniform facade rows == oracle rows exactly.
        const uni = rankGrouped(tab, cmpSigs, { limit, relatedLimit, strategy });
        if (uni.mode !== "uniform") fail(`(c) facade not uniform: ${uni.mode}`);
        else if (uni.requiredOrdinals.join() !== oracleRequired.join()) {
          fail(`(c) uniform rows differ: kern=${uni.requiredOrdinals.join()} prod=${oracleRequired.join()}`);
        }
        // (d) certified rows == oracle rows.
        const cert = rankGrouped(tab, cmpSigs, { limit, relatedLimit, strategy, depthMode: "certified", allowCertifiedDepth: true });
        if (cert.mode !== "certified") fail(`(d) certified not certified: ${cert.mode}`);
        else if (cert.certified.rows.map((r) => r.ordinal).join() !== oracleRequired.join()) {
          fail(`(d) certified rows differ: kern=${cert.certified.rows.map((r) => r.ordinal).join()} prod=${oracleRequired.join()}`);
        }
      }
      check(`production differential: ${TRIALS} trials, 0 violations (sig/score conformance, P1 superset, uniform+certified == production)`,
        violations === 0, `violations=${violations} first=${firstViolation}`);
      check("differential non-vacuous: skipped>0 in trials (P1 actually skips)",
        trialsWithSkipped >= 200 && skippedTotal > 0,
        `trialsWithSkipped=${trialsWithSkipped}/${TRIALS} skipped=${skippedTotal}/${matchesTotal}`);
    }
    // (15) Re-review @d3e0ba8 modes A/B/C (N1/N2/N3 gate evidence):
    // >=1000 trials each vs production, 0 violations, non-vacuity asserted.
    // A: stamped-class facts, ordinal encounter (block 11 recipe, fresh seed).
    // B: producer-stamped facts from inputs WITHOUT directClass (derived-class
    //    mode; N1 regression — predicates must see the stamped class).
    // C: mode A facts with SHUFFLED encounter order (N2): production receives
    //    candidates in shuffled order; kernel builder slots are shuffled.
    {
      const mkFv15 = (over: Partial<FeatureVector> = {}): FeatureVector => ({
        exactTitleMatch: false, exactTitleTokenMatch: false, typedSurfaceTitleMatch: false,
        titleCoverage: 0, queryCoverage: 0, titlePrefixQuality: 0, contextualTitlePrefix: false,
        matchedPrefixTokens: [], activeFinalPrefix: null, completedTitleToken: null,
        unmatchedTitleTokensAfter: 0, titleSequenceTightness: 0, contextualPrefixQuality: 0,
        configuredConceptMatch: false,
        configuredConceptFieldEvidence: { title: false, summary: false, body: false },
        morphologyMatch: false, typoDistance: 0, versionMatch: false,
        shortLiteralLeadMatch: false, dottedSpanComponentTitleMatch: false, phraseAdjacency: 0,
        bodyLexicalMatch: 0, lexicalConceptCoverage: 0, coverageConceptCount: 1,
        ordinaryEquivalenceBodyMatch: false, titleTokenCount: 5, configuredFormEvidence: 0,
        configuredFormCoverage: 0, configuredFormBodyMatch: false, canonicalKeyTitle: false,
        queryTokenCount: 1, normalizedQueryPhrase: "", matchingPhraseKey: null,
        bodyPhraseCount: 0, bodyPhraseFrequency: 0, titlePhraseFrequency: 0,
        summaryPhraseFrequency: 0, exactTitleOrSummaryPhrase: false,
        equivalentRecallBodyOccurrenceCount: 0, directBodyOccurrenceCount: 0,
        relationshipStrength: 0, relationshipType: null, relationshipSourceId: null,
        retrievalScore: 0, relevanceKind: "direct", directClass: "none",
        ...over,
      });
      const hit15 = (fv: FeatureVector, ord: number) => ({
        document: { id: `d${String(ord).padStart(4, "0")}` },
        features: fv,
        retrievalSources: [],
        score: Number(scoreFeatures(fv).toFixed(6)),
      }) as unknown as Parameters<typeof rankCandidates>[0][number];
      const rng15 = mulberry(20261231);
      const pick15 = <T,>(arr: readonly T[]): T => arr[Math.floor(rng15() * arr.length)] as T;
      const qcE = [0, 0.5, 0.6666, 0.6667, 0.9986, 0.999, 1] as const;
      const tcE = [0, 0.5, 0.7996, 0.8, 0.8003, 1] as const;
      const gen15 = (t: number): FeatureVector[] => {
        const shape = t % 4;
        const tpls: Array<(i: number) => FeatureVector> =
          shape === 0 ? [
            (i) => mkFv15({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: i % 6, directBodyOccurrenceCount: i % 3 }),
            (i) => mkFv15({ bodyLexicalMatch: 0.5, directClass: "weak", morphologyMatch: true, retrievalScore: 1, bodyPhraseCount: (i * 2) % 7, directBodyOccurrenceCount: i % 2 }),
            (i) => mkFv15({ bodyLexicalMatch: 0.5, directClass: "none", retrievalScore: 1, bodyPhraseCount: (i * 3) % 5 }),
          ] : shape === 1 ? [
            (i) => mkFv15({ equivalentRecallMatch: true, equivalentRecallBodyMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, directClass: "weak", equivalentRecallBodyOccurrenceCount: i % 7, directBodyOccurrenceCount: i % 3 }),
            (i) => mkFv15({ equivalentRecallMatch: true, equivalentRecallBodyMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, directClass: "none", equivalentRecallBodyOccurrenceCount: (i * 2) % 5 }),
            (i) => mkFv15({ equivalentRecallMatch: true, equivalentRecallTitleMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, equivalentRecallBodyOccurrenceCount: i % 4 }),
          ] : shape === 2 ? [
            (i) => mkFv15({ queryTokenCount: 3, coverageConceptCount: 3, queryCoverage: pick15(qcE), titleCoverage: pick15(tcE), titlePrefixQuality: pick15(qcE), bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "moderate", titleTokenCount: 3, retrievalScore: pick15([0.4999, 0.5004, 0.9999, 1.0001, 1] as const), relevanceKind: "direct" }),
            (i) => mkFv15({ queryTokenCount: 3, coverageConceptCount: 3, queryCoverage: pick15(qcE), titleCoverage: pick15(tcE), bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "moderate", titleTokenCount: 3, typoDistance: 1, retrievalScore: 0.65 }),
            (i) => mkFv15({ queryTokenCount: 3, coverageConceptCount: 3, exactTitleMatch: true, queryCoverage: 1, titleCoverage: 1, bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "strong", titleTokenCount: 2 + (i % 3), retrievalScore: pick15([0.9999, 1.0001] as const) }),
          ] : [
            (i) => mkFv15({ relevanceKind: "related", relationshipStrength: pick15([0.5001, 0.5004, 0.5002, 0.8, 0.7999] as const), bodyLexicalMatch: 0.25, retrievalScore: 1, bodyPhraseCount: i % 3 }),
            (i) => mkFv15({ relevanceKind: "related", relationshipStrength: pick15([0.5001, 0.5004] as const), bodyLexicalMatch: 0.25, retrievalScore: 1 }),
            (i) => mkFv15({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: i % 4 }),
          ];
        const fvs: FeatureVector[] = [];
        for (const tpl of tpls) {
          const count = 6 + Math.floor(rng15() * 20);
          for (let i = 0; i < count && fvs.length < 80; i++) fvs.push(tpl(i));
        }
        return fvs;
      };
      const inputOf = (fv: FeatureVector): GroupEvidenceInput => ({
        exactTitleMatch: fv.exactTitleMatch, exactTitleTokenMatch: fv.exactTitleTokenMatch,
        typedSurfaceTitleMatch: fv.typedSurfaceTitleMatch, canonicalKeyTitle: fv.canonicalKeyTitle,
        shortLiteralLeadMatch: fv.shortLiteralLeadMatch, dottedSpanComponentTitleMatch: fv.dottedSpanComponentTitleMatch,
        exactTitleOrSummaryPhrase: fv.exactTitleOrSummaryPhrase, ordinaryEquivalenceBodyMatch: fv.ordinaryEquivalenceBodyMatch,
        contextualTitlePrefix: fv.contextualTitlePrefix, standaloneRecallMatch: fv.standaloneRecallMatch,
        topicalRecallMatch: fv.topicalRecallMatch, equivalentRecallMatch: fv.equivalentRecallMatch,
        morphologyMatch: fv.morphologyMatch, coverageConceptCount: fv.coverageConceptCount,
        occurrenceComputed: true, equivalentRecallBodyOccurrenceCount: fv.equivalentRecallBodyOccurrenceCount,
        configuredFormCoverage: fv.configuredFormCoverage, queryTokenCount: fv.queryTokenCount,
        topicalRecallTitleMatch: fv.topicalRecallTitleMatch, topicalPrimaryTitleMatch: fv.topicalPrimaryTitleMatch,
        topicalRecallPhraseMatch: fv.topicalRecallPhraseMatch, equivalentRecallTitleMatch: fv.equivalentRecallTitleMatch,
        equivalentRecallBodyMatch: fv.equivalentRecallBodyMatch,
        queryCoverage: fv.queryCoverage, titleCoverage: fv.titleCoverage, titlePrefixQuality: fv.titlePrefixQuality,
        bodyLexicalMatch: fv.bodyLexicalMatch, lexicalConceptCoverage: fv.lexicalConceptCoverage,
        bodyPhraseCount: fv.bodyPhraseCount, directBodyOccurrenceCount: fv.directBodyOccurrenceCount ?? 0,
        phraseAdjacency: fv.phraseAdjacency, typoDistance: fv.typoDistance,
        versionMatch: ((fv.versionMatch as unknown) === true ? "weak" : fv.versionMatch || false) as never,
        configuredConceptMatch: fv.configuredConceptMatch as never,
        relevanceKind: fv.relevanceKind, relationshipStrength: fv.relationshipStrength,
        titleTokenCount: fv.titleTokenCount, contextualPrefixQuality: fv.contextualPrefixQuality,
        configuredFormBodyMatch: fv.configuredFormBodyMatch,
        configuredConceptFieldEvidence: fv.configuredConceptFieldEvidence as never,
        standaloneRecallScore: fv.standaloneRecallScore ?? 0, topicalRecallScore: fv.topicalRecallScore ?? 0,
        equivalentRecallScore: fv.equivalentRecallScore ?? 0,
        configuredPrefixRecallScore: fv.configuredPrefixRecallScore ?? 0,
        configuredFormEvidence: fv.configuredFormEvidence ?? 0,
        retrievalScore: fv.retrievalScore ?? 0,
        // directClass deliberately ABSENT (mode B/N1)
      });
      // N1 unit: derived-weak doc must stamp fact25=1 (pre-fix: 0).
      {
        const fv = mkFv15({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: 4 });
        const inp = inputOf(fv);
        const derived = classifyDirect(fv);
        const out = new Int32Array(EVIDENCE_FACT_COUNT);
        stampEvidenceFacts(inp, out, 0);
        check("N1: derived-class weak doc stamps fact25=1 (predicates see stamped class)",
          derived === "weak" && (out[F.WEAK_PACK_ELIGIBLE] as number) === 1,
          `derived=${derived} fact25=${out[F.WEAK_PACK_ELIGIBLE]}`);
      }
      for (const mode of ["A", "B", "C"] as const) {
        let violations = 0;
        let firstViolation = "";
        let trialsWithSkipped = 0;
        let skippedTotal = 0;
        let matchesTotal = 0;
        const TRIALS = 1000;
        for (let t = 0; t < TRIALS; t++) {
          const fvs0 = gen15(t);
          const fail = (what: string) => { violations++; if (!firstViolation) firstViolation = `trial=${t} ${what}`; };
          let prodFvs: FeatureVector[];
          let slotFvs: FeatureVector[]; // kernel slot order
          let slotOrds: number[]; // ordinal per slot
          let rows: number[][];
          if (mode === "B") {
            prodFvs = fvs0.map((fv) => ({ ...fv, directClass: classifyDirect(fv) }));
            rows = fvs0.map((fv) => {
              const out = new Int32Array(EVIDENCE_FACT_COUNT);
              stampEvidenceFacts(inputOf(fv), out, 0);
              return Array.from(out);
            });
            slotFvs = prodFvs; slotOrds = fvs0.map((_, i) => i);
          } else if (mode === "C") {
            prodFvs = fvs0;
            const perm = fvs0.map((_, i) => i);
            for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rng15() * (i + 1)); const tmp = perm[i] as number; perm[i] = perm[j] as number; perm[j] = tmp; }
            slotOrds = perm.slice();
            slotFvs = perm.map((o) => fvs0[o] as FeatureVector);
            rows = slotFvs.map((fv) => fvToFacts(fv));
          } else {
            prodFvs = fvs0; slotFvs = fvs0; slotOrds = fvs0.map((_, i) => i);
            rows = fvs0.map((fv) => fvToFacts(fv));
          }
          const n = fvs0.length;
          // (a) conformance: same facts => same production sig+score and converse.
          const byFacts = new Map<string, string>();
          const byProd = new Map<string, string>();
          for (let i = 0; i < n; i++) {
            const fv = prodFvs[i] as FeatureVector;
            const row = mode === "B" ? (rows[i] as number[]) : fvToFacts(fv);
            const fk = row.join(",");
            const pk = `${constraintSignature(fv)}|${Number(scoreFeatures(fv).toFixed(6))}`;
            const kk = kernelSigKey(row);
            const prevF = byFacts.get(fk);
            if (prevF !== undefined && prevF !== pk) fail("(a) same facts, different production sig/score");
            byFacts.set(fk, pk);
            const prevP = byProd.get(pk);
            if (prevP !== undefined && prevP !== kk) fail("(a2) same production sig+score, different kernel sig");
            byProd.set(pk, kk);
          }
          const anyRelated = fvs0.some((f) => f.relevanceKind === "related");
          const strategy = (!anyRelated && t % 5 === 4 ? "none" : (t % 3 === 0 ? "hybrid" : "separate")) as "hybrid" | "separate" | "none";
          const limit = pick15([3, 5, 10] as const);
          const relatedLimit = pick15([0, 2, 3] as const);
          const oracleOrder = rankCandidates(slotOrds.map((o) => hit15(prodFvs[o] as FeatureVector, o)))
            .map((h) => Number(String((h.document as { id: string }).id).slice(1)));
          const oracleRequired: number[] = [];
          {
            let prim = 0, rel2 = 0;
            for (const ord of oracleOrder) {
              const related = fvs0[ord]?.relevanceKind === "related";
              const eligP = strategy === "hybrid" || !related;
              let req = false;
              if (eligP && prim < limit) { prim++; req = true; }
              if (related && rel2 < relatedLimit) { rel2++; req = true; }
              if (req) oracleRequired.push(ord);
            }
          }
          const tab = buildQueryGroups(factsFor(rows), Int32Array.from(slotOrds), n);
          const repHit = new Map<number, ReturnType<typeof hit15>>();
          for (const b of buildSignatureBuckets(tab)) {
            const repOrd = b.membersEncounter[0] as number;
            repHit.set(b.sigId, hit15(prodFvs[repOrd] as FeatureVector, repOrd));
          }
          const cmpSigs = (a: number, b: number) =>
            compareConstraint(repHit.get(a) as never, repHit.get(b) as never).order;
          const proof = computeRetainProof(tab, { limit, relatedLimit, strategy });
          if (!proof.sound) fail(`(b) proof unsound: ${proof.failReason}`);
          else {
            const retained = new Set<number>();
            for (const sr of proof.perSignature) for (const o of sr.retainedOrdinals) retained.add(o);
            for (const o of oracleRequired) if (!retained.has(o)) fail(`(b) required ordinal ${o} not retained`);
            if (proof.skippedTotal > 0) trialsWithSkipped++;
            skippedTotal += proof.skippedTotal;
            matchesTotal += proof.totalMatches;
          }
          const uni = rankGrouped(tab, cmpSigs, { limit, relatedLimit, strategy });
          if (uni.mode !== "uniform") fail(`(c) facade not uniform: ${uni.mode}`);
          else if (uni.requiredOrdinals.join() !== oracleRequired.join()) fail('(c) uniform rows differ');
          const cert = rankGrouped(tab, cmpSigs, { limit, relatedLimit, strategy, depthMode: "certified", allowCertifiedDepth: true });
          if (cert.mode !== "certified") fail(`(d) certified not certified: ${cert.mode}`);
          else if (cert.certified.rows.map((r) => r.ordinal).join() !== oracleRequired.join()) fail(`(d) certified rows differ: kern=${cert.certified.rows.map((r) => r.ordinal).join()} prod=${oracleRequired.join()}`);
        }
        check(`mode ${mode} differential: ${TRIALS} trials, 0 violations (N1/N2/N3 gate evidence)`,
          violations === 0, `violations=${violations} first=${firstViolation}`);
        check(`mode ${mode} non-vacuous: skipped>0 trials asserted`,
          trialsWithSkipped >= 200 && skippedTotal > 0,
          `trialsWithSkipped=${trialsWithSkipped}/${TRIALS} skipped=${skippedTotal}/${matchesTotal}`);
      }
    }
    // (13) Phase 5 WASM kernel differential (>=1000 tuples incl band edges,
    // builder equivalence, bitmap ops; clean skip when unavailable).
    {
      const wk = wasmKernelOrNull();
      const st = wasmKernelStatus();
      if (!wk) {
        check("wasm kernel unavailable — TS fallback active (differential skipped cleanly)", true,
          `abi=${st.abiVersion} built=${st.built}`);
      } else {
        const rngW = mulberry(1357);
        const edgeVals = [0, 1, 4999, 5000, 6666, 6667, 7999, 8000, 9990, 9999, 10000];
        const pickW = <T,>(arr: readonly T[]): T => arr[Math.floor(rngW() * arr.length)] as T;
        const mkTuple = (): number[] => {
          const r = base();
          r[F.QUERY_COVERAGE_MILLI] = rngW() < 0.5 ? pickW(edgeVals) : Math.floor(rngW() * 10001);
          r[F.TITLE_COVERAGE_MILLI] = rngW() < 0.5 ? pickW(edgeVals) : Math.floor(rngW() * 10001);
          r[F.TITLE_PREFIX_QUALITY_MILLI] = rngW() < 0.5 ? pickW(edgeVals) : Math.floor(rngW() * 10001);
          r[F.BODY_LEXICAL_MILLI] = Math.floor(rngW() * 10001);
          r[F.LEXICAL_COVERAGE_MILLI] = Math.floor(rngW() * 10001);
          r[F.BODY_PHRASE_COUNT] = Math.floor(rngW() * 8);
          r[F.DIRECT_BODY_OCCURRENCE_COUNT] = Math.floor(rngW() * 4);
          r[F.TYPO_PACKED] = pickW([0, 1, 2, 10, 11, 20, 21, 1000, 1010, 2000, 2010, 2020]);
          r[F.VERSION_BAND] = Math.floor(rngW() * 3);
          r[F.CONFIGURED_CLASS] = Math.floor(rngW() * 3);
          r[F.RELATIONSHIP_STRENGTH_MILLI] = Math.floor(rngW() * 10001);
          r[F.TITLE_TOKEN_COUNT] = Math.floor(rngW() * 40);
          r[F.CONTEXTUAL_PREFIX_MILLI] = Math.floor(rngW() * 10001);
          r[F.WEAK_PACK_ELIGIBLE] = rngW() < 0.5 ? 1 : 0;
          r[F.EQUIVALENT_BODY_ONLY] = rngW() < 0.4 ? 1 : 0;
          r[F.EQUIVALENT_RECALL_OCCURRENCE_COUNT] = Math.floor(rngW() * 6);
          r[F.RETRIEVAL_SCORE_MILLI] = Math.floor(rngW() * 10001);
          r[F.FLAGS] = Math.floor(rngW() * 0x400000);
          r[F.RELEVANCE_KIND] = rngW() < 0.2 ? 1 : 0;
          return r;
        };
        const TUPLES = 1500;
        let mism = 0;
        let firstMism = "";
        const outA = new Uint32Array(4);
        const outB = new Uint32Array(4);
        for (let i = 0; i < TUPLES; i++) {
          const row = mkTuple();
          const facts = Int32Array.from(row);
          const failW = (what: string) => { mism++; if (!firstMism) firstMism = `tuple=${i} ${what} row=${row.join(",")}`; };
          if ((wk.hashFacts(facts, 0) >>> 0) !== (tsKernel.hashFacts(facts, 0) >>> 0)) failW("hashFacts");
          if ((wk.hashRetrieval(facts, 0) >>> 0) !== (tsKernel.hashRetrieval(facts, 0) >>> 0)) failW("hashRetrieval");
          wk.signatureKey128(facts, 0, outA, 0);
          tsKernel.signatureKey128(facts, 0, outB, 0);
          if (outA.join() !== outB.join()) failW("signatureKey128");
          const sw = wk.scoreQ6FromFacts(facts, 0);
          const ss = tsKernel.scoreQ6FromFacts(facts, 0);
          if (sw !== ss) failW(`scoreQ6 wasm=${sw} ts=${ss}`);
        }
        // Pairwise compareWithinScore on random pairs.
        {
          const rowsP = Array.from({ length: 64 }, () => mkTuple());
          const factsP = factsFor(rowsP);
          for (let i = 0; i < 500; i++) {
            const a = Math.floor(rngW() * 64), b = Math.floor(rngW() * 64);
            const sa = tsKernel.scoreQ6FromFacts(factsP, a), sb = tsKernel.scoreQ6FromFacts(factsP, b);
            const cw = wk.compareWithinScore(factsP, a, sa, a, factsP, b, sb, b);
            const cs = tsKernel.compareWithinScore(factsP, a, sa, a, factsP, b, sb, b);
            if (cw !== cs) { mism++; if (!firstMism) firstMism = `compare pair ${a},${b} wasm=${cw} ts=${cs}`; }
          }
        }
        check(`wasm kernel differential: ${TUPLES} tuples (hash/sig/score) + 500 compares, 0 mismatches`,
          mism === 0, `mismatches=${mism} first=${firstMism} abi=${st.abiVersion}`);
        // Builder equivalence (5000 slots / 200 patterns, shuffled ordinals).
        {
          const patterns = Array.from({ length: 200 }, () => mkTuple());
          const N = 5000;
          const rowsB: number[][] = [];
          const ordsB = new Int32Array(N);
          for (let i = 0; i < N; i++) { rowsB.push(patterns[Math.floor(rngW() * 200)] as number[]); ordsB[i] = i; }
          for (let i = N - 1; i > 0; i--) { const j = Math.floor(rngW() * (i + 1)); const t = ordsB[i] as number; ordsB[i] = ordsB[j] as number; ordsB[j] = t; }
          const factsB = factsFor(rowsB);
          const tabTs = buildQueryGroups(factsB, ordsB, N);
          const tabW = buildQueryGroups(factsB, ordsB, N, wk);
          let eq = tabTs.groupCount === tabW.groupCount && tabTs.signatureCount === tabW.signatureCount &&
            tabTs.featureFacts.length === tabW.featureFacts.length;
          if (eq) for (let i = 0; i < tabTs.featureFacts.length; i++) if (tabTs.featureFacts[i] !== tabW.featureFacts[i]) { eq = false; break; }
          if (eq) for (let g = 0; g < tabTs.groupCount; g++) {
            if (tabTs.groupSignature[g] !== tabW.groupSignature[g]) { eq = false; break; }
            const ma: number[] = [], mb: number[] = [];
            forEachMemberSafe(tabTs, g, ma); forEachMemberSafe(tabW, g, mb);
            if (ma.join() !== mb.join()) { eq = false; break; }
          }
          check("wasm builder equivalence: 5000 slots byte-identical groups/members/facts",
            eq, `groups=${tabTs.groupCount} sigs=${tabTs.signatureCount}`);
        }
        // Bitmap word ops.
        if (wk.wordsOrInto && wk.wordsPopcount && wk.wordsFirstSet) {
          const W = 1024;
          const a = new Uint32Array(W), b = new Uint32Array(W), dst = new Uint32Array(W);
          for (let i = 0; i < W; i++) { a[i] = Math.floor(rngW() * 2 ** 32) >>> 0; b[i] = Math.floor(rngW() * 2 ** 32) >>> 0; }
          dst.set(b); // wordsOrInto semantics: dst |= src
          wk.wordsOrInto(dst, 0, a, 0, W);
          let orOk = true;
          for (let i = 0; i < W; i++) if ((dst[i] as number) !== (((a[i] as number) | (b[i] as number)) >>> 0)) { orOk = false; break; }
          const pcW = wk.wordsPopcount(a, 0, W);
          const pcSet = wk.wordsPopcount(dst, 7, W - 7);
          let pcManual = 0; for (let i = 0; i < W; i++) { let x = a[i] as number; while (x) { pcManual += x & 1; x >>>= 1; } }
          const startBit = Math.floor(rngW() * W * 32);
          const fsW = wk.wordsFirstSet(a, W, startBit);
          let fsManual = -1;
          for (let bit = startBit; bit < W * 32; bit++) { if (((a[bit >> 5] as number) >>> (bit & 31)) & 1) { fsManual = bit; break; } }
          {
            // Chunked firstSet: startBit inside a later chunk must not
            // return bits before startBit (Bugbot).
            const W2 = 140_000;
            const big = new Uint32Array(W2);
            const P = 65536 * 32 + 12345;
            big[P >> 5] = ((big[P >> 5] as number) | (1 << (P & 31))) >>> 0;
            big[3] = 1; // early bit, before any tested startBit
            const hit = wk.wordsFirstSet!(big, W2, P - 100);
            const miss = wk.wordsFirstSet!(big, W2, P + 1);
            check("wasm firstSet: chunk-relative startBit honored",
              hit === P && miss === -1, `hit=${hit} miss=${miss} P=${P}`);
          }
          check("wasm bitmap ops: OR/popcount/firstSet == manual",
            orOk && pcW === pcManual && fsW === fsManual,
            `orOk=${orOk} popcount=${pcW}/${pcManual} firstSet=${fsW}/${fsManual}`);
        } else {
          check("wasm bitmap ops present", false, "wordsOrInto/wordsPopcount/wordsFirstSet missing");
        }
        // Interleave guard: bitmap op during active build session throws.
        {
          let guardThrew = "";
          const sess = wk.beginBuild!(new Int32Array(EVIDENCE_FACT_COUNT));
          try { wk.wordsOrInto!(new Uint32Array(4), 0, new Uint32Array(4), 0, 4); } catch (e) { guardThrew = String(e); }
          sess.finish();
          let okAfter = true;
          try { wk.wordsOrInto!(new Uint32Array(4), 0, new Uint32Array(4), 0, 4); } catch { okAfter = false; }
          check("wasm interleave guard: bitmap op throws during build session, works after finish",
            guardThrew.includes("active build session") && okAfter, guardThrew.slice(0, 100));
        }
        // Invalid tuple fails closed (negative occurrence).
        {
          const bad = base(); bad[F.DIRECT_BODY_OCCURRENCE_COUNT] = -1;
          const factsBad = factsFor([base(), bad]);
          let threw = "";
          try { buildQueryGroups(factsBad, new Int32Array([0, 1]), 2, wk); } catch (e) { threw = String(e); }
          check("wasm builder rejects invalid tuple (negative occurrence)", threw.length > 0, threw.slice(0, 120));
          // Guard must be released after builder abort/error (finally finish),
          // else the cached singleton stays locked (Bugbot Phase-6 finding).
          let releasedAfterAbort = false, releasedAfterInvalid = false;
          try { wk.wordsPopcount!(new Uint32Array([7]), 0, 1); releasedAfterInvalid = true; } catch { /* locked */ }
          const ac = new AbortController();
          ac.abort();
          try { buildQueryGroups(factsFor([base(), base(), base()]), new Int32Array([0, 1, 2]), 3, wk, ac.signal); } catch { /* AbortError */ }
          try { wk.wordsPopcount!(new Uint32Array([7]), 0, 1); releasedAfterAbort = true; } catch { /* locked */ }
          check("wasm interleave guard released after builder abort/invalid (no stuck lock)",
            releasedAfterAbort && releasedAfterInvalid);
        }
      }
    }
    // (14) Phase 5 analyzer-aligned summaries vs literal summaries on a real
    // production-analyzed corpus: bound violations (aligned expect 0,
    // literal expect >0 on morphology), bytes/block + build cost reported.
    {
      const schema14 = { title: { type: "text", role: "title" }, body: { type: "text", role: "body" } } as never;
      const plugins14 = [morphology()];
      const rng14 = mulberry(777);
      const vocab14 = ["search", "index", "document", "query", "rank", "network", "protocol", "evidence", "ranking", "retrieval", "token", "lemma", "title", "body", "system", "guide", "manual", "reference", "version", "release", "client", "server", "session", "cache", "memory", "compile", "lexical", "graph", "edge", "source"];
      const titleTpl = ["searching indexes", "the search index", "indexed documents", "search engines handbook", "document retrieval systems", "network protocols", "ranking evidence", "morphology equivalence", "searched indexes archive", "indexing web documents", "search index internals", "retrieving documents efficiently"];
      const bodyTpl = ["searching indexes documents the search index retrieved documents searched indexing", "network protocols and ranking evidence for document retrieval systems", "indexes searched documents while searching retrieves indexed evidence", "the manual describes protocol versions and client session caching"];
      const docs14: Array<{ id: string; title: string; body: string }> = [];
      for (let i = 0; i < 600; i++) {
        const tpl = i % 10 === 0;
        const title = tpl ? `${titleTpl[Math.floor(rng14() * titleTpl.length)] as string} ${Math.floor(rng14() * 90 + 10)}` : Array.from({ length: 4 }, () => vocab14[Math.floor(rng14() * vocab14.length)]).join(" ");
        const body = tpl ? (bodyTpl[Math.floor(rng14() * bodyTpl.length)] as string) : Array.from({ length: 40 }, () => vocab14[Math.floor(rng14() * vocab14.length)]).join(" ");
        docs14.push({ id: `d${i}`, title, body });
      }
      const live = buildIndex(docs14 as never, schema14, plugins14 as never);
      const analyzed = live.documents.map((d, i) => ({
        ordinal: i, titleTokens: d.titleTokens, titleLemmas: d.titleLemmas,
        bodyTokens: d.bodyTokens, bodyLemmas: d.bodyLemmas,
        summaryTokens: d.summaryTokens, summaryLemmas: d.summaryLemmas,
        nonStopTitleCount: d.nonStopTitle.length,
      }));
      const tA = performance.now();
      const alignedIdx = buildAlignedBlockDiscovery(analyzed);
      const alignedBuildMs = performance.now() - tA;
      const litDocs: DiscoveryDoc[] = docs14.map((d, i) => ({
        ordinal: i,
        titleTokens: d.title.toLowerCase().split(/\s+/).filter(Boolean),
        bodyTokens: d.body.toLowerCase().split(/\s+/).filter(Boolean),
      }));
      const tL = performance.now();
      const litIdx = buildBlockDiscovery(litDocs);
      const litBuildMs = performance.now() - tL;
      const assumptionsAll: DiscoveryAssumptions = { completeLiterals: true, noConfiguredConcepts: true, noVersionTokens: true, noShortLiteral: true };
      const queries14 = ["search index", "searching indexes", "the search index", "indexed document", "search engines", "network protocols", "ranking evidence", "document retrieval", "search", "indexing documents", "morphology equivalence", "searched indexes"];
      let pairs = 0, alignedViol = 0, litViol = 0, alignedNull = 0, litNull = 0;
      let firstAV = "", firstLV = "";
      for (const q of queries14) {
        const aq = analyzeQuery(q, { plugins: plugins14 as never });
        const concepts: string[][] = aq.concepts.map((c) => [...c.forms]);
        if (concepts.length === 0) continue;
        const qTerms = q.toLowerCase().split(/\s+/).filter(Boolean);
        for (let i = 0; i < live.documents.length; i++) {
          const doc = live.documents[i] as (typeof live.documents)[number];
          const fv = extractFeatures(aq as never, doc as never, { retrievalScore: 0, relationship: null });
          const copy = { ...fv, standaloneRecallScore: 0, topicalRecallScore: 0, equivalentRecallScore: 0, configuredPrefixRecallScore: 0, configuredFormEvidence: 0 } as FeatureVector;
          const prodQ6 = Math.round(Number(scoreFeatures(copy as never).toFixed(6)) * 1e6);
          const block = Math.floor(i / BLOCK_SIZE);
          const bA = boundAlignedFacts(alignedIdx, concepts, concepts.length, block, signalsFromAnalyzedQuery(aq as never, live.surfaceVocabulary as never));
          if (bA === null) alignedNull++;
          else if (bA.scoreQ6 < prodQ6) { alignedViol++; if (!firstAV) firstAV = `q="${q}" doc=${i} bound=${bA.scoreQ6} prod=${prodQ6}`; }
          const bL = boundFactsForBlock(litIdx, qTerms, block, assumptionsAll);
          if (bL === null) litNull++;
          else if (bL.scoreQ6 < prodQ6) { litViol++; if (!firstLV) firstLV = `q="${q}" doc=${i} bound=${bL.scoreQ6} prod=${prodQ6}`; }
          pairs++;
        }
      }
      const bytesPerBlockA = alignedIdx.bytesUsed / Math.max(1, alignedIdx.blockCount);
      const bytesPerBlockL = litIdx.bytesUsed / Math.max(1, litIdx.blockCount);
      check("aligned summaries: 0 bound violations on production-analyzed corpus (>=300 pairs)",
        alignedViol === 0 && pairs >= 300,
        `pairs=${pairs} alignedViol=${alignedViol} first=${firstAV} nulls=${alignedNull}`);
      check("literal summaries violate on same corpus (morphology blind spot reproduced)",
        litViol > 0,
        `litViol=${litViol} first=${firstLV} pairs=${pairs} nulls=${litNull}`);
      {
        // Sparse/offset ordinals must size blocks by max ordinal, not drop docs.
        const sparseIdx = buildAlignedBlockDiscovery([
          { ordinal: 5000, titleTokens: ["search"], titleLemmas: [], bodyTokens: [], bodyLemmas: [], nonStopTitleCount: 1 },
        ] as never);
        const sparseBound = boundAlignedFacts(sparseIdx, [["search"]], 1, Math.floor(5000 / BLOCK_SIZE), { configuredClass: 0, typoTier: 0, stubPresent: false });
        check("aligned builder sizes blocks by max ordinal (sparse ordinals not dropped)",
          sparseIdx.blockCount > Math.floor(5000 / BLOCK_SIZE) && sparseBound !== null,
          `blocks=${sparseIdx.blockCount} bound=${sparseBound ? sparseBound.scoreQ6 : "null"}`);
      }
      check("summary sizes/build costs reported (aligned vs literal bytes/block)",
        Number.isFinite(bytesPerBlockA) && Number.isFinite(bytesPerBlockL),
        `aligned bytes/blk=${Math.round(bytesPerBlockA)} buildMs=${alignedBuildMs.toFixed(1)} keys=${alignedIdx.keyCount}; literal bytes/blk=${Math.round(bytesPerBlockL)} buildMs=${litBuildMs.toFixed(1)}`);
    }
    // (16) Phase 6 aligned bound with explicit signals (round-3 §16):
    // configured-key / typo / stub shapes must now bound soundly (0 violations)
    // via signalsFromAnalyzedQuery; unknown signals fail closed (null).
    {
      const schema16 = { title: { type: "text", role: "title" }, body: { type: "text", role: "body" } } as never;
      const plugins16 = [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }] })];
      const rng16 = mulberry(424242);
      const vocab16 = ["search", "index", "document", "network", "protocol", "security", "transport", "layer", "client", "server", "session", "handshake", "certificate", "encryption", "rank", "evidence", "guide", "manual"];
      const titleTpl16 = ["tls transport layer security", "tls protocol", "search index", "searching indexes", "the search index", "network security handbook", "indexed documents"];
      const docs16: Array<{ id: string; title: string; body: string }> = [];
      for (let i = 0; i < 400; i++) {
        const tpl = i % 8 < 3;
        docs16.push({
          id: `d${i}`,
          title: tpl ? (titleTpl16[Math.floor(rng16() * titleTpl16.length)] as string) : Array.from({ length: 4 }, () => vocab16[Math.floor(rng16() * vocab16.length)]).join(" "),
          body: tpl ? "tls transport layer security search index protocol searching indexes documents" : Array.from({ length: 36 }, () => vocab16[Math.floor(rng16() * vocab16.length)]).join(" "),
        });
      }
      // Filler region (ordinals 400..559): whole trailing blocks carry none of
      // the query forms, so their bounds must fall below the top score.
      const filler16 = ["zebra", "xylophone", "quartz", "juniper", "obsidian", "velvet"];
      for (let i = 400; i < 560; i++) {
        docs16.push({
          id: `zz${i}`,
          title: Array.from({ length: 4 }, () => filler16[Math.floor(rng16() * filler16.length)]).join(" "),
          body: Array.from({ length: 36 }, () => filler16[Math.floor(rng16() * filler16.length)]).join(" "),
        });
      }
      const live16 = buildIndex(docs16 as never, schema16, plugins16 as never);
      const analyzed16 = live16.documents.map((d, i) => ({
        ordinal: i, titleTokens: d.titleTokens, titleLemmas: d.titleLemmas,
        bodyTokens: d.bodyTokens, bodyLemmas: d.bodyLemmas,
        summaryTokens: d.summaryTokens, summaryLemmas: d.summaryLemmas,
        nonStopTitleCount: d.nonStopTitle.length,
      }));
      const idx16 = buildAlignedBlockDiscovery(analyzed16);
      const lex16 = [...live16.surfaceVocabulary];
      const queries16 = ["tls", "searh index", "sear ind", "search index", "transport layer security", "tls protocol"];
      let pairs16 = 0, viol16 = 0, skippedBlocks16 = 0, totalBlocks16 = 0;
      let firstV16 = "";
      let tlsSigDetail = "";
      for (const q of queries16) {
        const aq = analyzeQuery(q, { plugins: plugins16 as never, lexicon: lex16 as never });
        const signals = signalsFromAnalyzedQuery(aq as never, live16.surfaceVocabulary as never);
        if (q === "tls") tlsSigDetail = `configuredClass=${signals.configuredClass} typoTier=${signals.typoTier} stub=${signals.stubPresent}`;
        const concepts16: string[][] = aq.concepts.map((c) => [...c.forms]);
        if (concepts16.length === 0) continue;
        const prod16: number[] = [];
        for (let i = 0; i < live16.documents.length; i++) {
          const doc = live16.documents[i] as (typeof live16.documents)[number];
          const fv = extractFeatures(aq as never, doc as never, { retrievalScore: 0, relationship: null });
          prod16.push(Math.round(Number(scoreFeatures(fv as never).toFixed(6)) * 1e6));
        }
        const sorted16 = [...prod16].sort((a, b) => b - a);
        const threshold16 = sorted16[0] ?? 0;
        for (let b = 0; b < idx16.blockCount; b++) {
          totalBlocks16++;
          const bd = boundAlignedFacts(idx16, concepts16, concepts16.length, b, signals);
          if (bd !== null && bd.scoreQ6 < threshold16) skippedBlocks16++;
        }
        for (let i = 0; i < live16.documents.length; i++) {
          const block = Math.floor(i / BLOCK_SIZE);
          const bd = boundAlignedFacts(idx16, concepts16, concepts16.length, block, signals);
          if (bd !== null && bd.scoreQ6 < (prod16[i] as number)) {
            viol16++;
            if (!firstV16) firstV16 = `q="${q}" doc=${i} bound=${bd.scoreQ6} prod=${prod16[i]}`;
          }
          pairs16++;
        }
      }
      check("aligned bound 0 violations on reviewer shapes (tls/searh/sear) with signals",
        viol16 === 0 && pairs16 >= 300,
        `violations=${viol16} first=${firstV16} pairs=${pairs16} signals(tls)=${tlsSigDetail}`);
      check("aligned bound non-vacuous: blocks provably below top score skipped",
        skippedBlocks16 > 0 && totalBlocks16 > 0,
        `skippedBlocks=${skippedBlocks16}/${totalBlocks16}`);
      const nullSig = boundAlignedFacts(idx16, [["search"]], 1, 0, { configuredClass: null, typoTier: 0, stubPresent: false });
      const emptyAq = signalsFromAnalyzedQuery({} as never);
      check("aligned bound fails closed on unknown signals (never defaulted)",
        nullSig === null && emptyAq.configuredClass === null && emptyAq.typoTier === null && emptyAq.stubPresent === null,
        `nullSig=${nullSig} empty=${JSON.stringify(emptyAq)}`);
    }
    // (17) Phase 6 integration adapter differential: packed-lane inputs ->
    // adaptPackedLane (explicit encounter) -> facade vs production rankers.
    // Mode A/B/C methodology: stamped class half the trials, derived-class
    // (directClass absent) the other half, shuffled encounter throughout.
    {
      const mkFv17 = (over: Partial<FeatureVector> = {}): FeatureVector => ({
        exactTitleMatch: false, exactTitleTokenMatch: false, typedSurfaceTitleMatch: false,
        titleCoverage: 0, queryCoverage: 0, titlePrefixQuality: 0, contextualTitlePrefix: false,
        matchedPrefixTokens: [], activeFinalPrefix: null, completedTitleToken: null,
        unmatchedTitleTokensAfter: 0, titleSequenceTightness: 0, contextualPrefixQuality: 0,
        configuredConceptMatch: false,
        configuredConceptFieldEvidence: { title: false, summary: false, body: false },
        morphologyMatch: false, typoDistance: 0, versionMatch: false,
        shortLiteralLeadMatch: false, dottedSpanComponentTitleMatch: false, phraseAdjacency: 0,
        bodyLexicalMatch: 0, lexicalConceptCoverage: 0, coverageConceptCount: 1,
        ordinaryEquivalenceBodyMatch: false, titleTokenCount: 5, configuredFormEvidence: 0,
        configuredFormCoverage: 0, configuredFormBodyMatch: false, canonicalKeyTitle: false,
        queryTokenCount: 1, normalizedQueryPhrase: "", matchingPhraseKey: null,
        bodyPhraseCount: 0, bodyPhraseFrequency: 0, titlePhraseFrequency: 0,
        summaryPhraseFrequency: 0, exactTitleOrSummaryPhrase: false,
        equivalentRecallBodyOccurrenceCount: 0, directBodyOccurrenceCount: 0,
        relationshipStrength: 0, relationshipType: null, relationshipSourceId: null,
        retrievalScore: 0, relevanceKind: "direct", directClass: "none",
        ...over,
      });
      const hit17 = (fv: FeatureVector, ord: number) => ({
        document: { id: `d${String(ord).padStart(4, "0")}` },
        features: fv,
        retrievalSources: [],
        score: Number(scoreFeatures(fv).toFixed(6)),
      }) as unknown as Parameters<typeof rankCandidates>[0][number];
      const inputOf17 = (fv: FeatureVector, derived: boolean): GroupEvidenceInput => ({
        exactTitleMatch: fv.exactTitleMatch, exactTitleTokenMatch: fv.exactTitleTokenMatch,
        typedSurfaceTitleMatch: fv.typedSurfaceTitleMatch, canonicalKeyTitle: fv.canonicalKeyTitle,
        shortLiteralLeadMatch: fv.shortLiteralLeadMatch, dottedSpanComponentTitleMatch: fv.dottedSpanComponentTitleMatch,
        exactTitleOrSummaryPhrase: fv.exactTitleOrSummaryPhrase, ordinaryEquivalenceBodyMatch: fv.ordinaryEquivalenceBodyMatch,
        contextualTitlePrefix: fv.contextualTitlePrefix, standaloneRecallMatch: fv.standaloneRecallMatch,
        topicalRecallMatch: fv.topicalRecallMatch, equivalentRecallMatch: fv.equivalentRecallMatch,
        morphologyMatch: fv.morphologyMatch, coverageConceptCount: fv.coverageConceptCount,
        occurrenceComputed: true, equivalentRecallBodyOccurrenceCount: fv.equivalentRecallBodyOccurrenceCount,
        configuredFormCoverage: fv.configuredFormCoverage, queryTokenCount: fv.queryTokenCount,
        topicalRecallTitleMatch: fv.topicalRecallTitleMatch, topicalPrimaryTitleMatch: fv.topicalPrimaryTitleMatch,
        topicalRecallPhraseMatch: fv.topicalRecallPhraseMatch, equivalentRecallTitleMatch: fv.equivalentRecallTitleMatch,
        equivalentRecallBodyMatch: fv.equivalentRecallBodyMatch,
        queryCoverage: fv.queryCoverage, titleCoverage: fv.titleCoverage, titlePrefixQuality: fv.titlePrefixQuality,
        bodyLexicalMatch: fv.bodyLexicalMatch, lexicalConceptCoverage: fv.lexicalConceptCoverage,
        bodyPhraseCount: fv.bodyPhraseCount, directBodyOccurrenceCount: fv.directBodyOccurrenceCount ?? 0,
        phraseAdjacency: fv.phraseAdjacency, typoDistance: fv.typoDistance,
        versionMatch: ((fv.versionMatch as unknown) === true ? "weak" : fv.versionMatch || false) as never,
        configuredConceptMatch: fv.configuredConceptMatch as never,
        relevanceKind: fv.relevanceKind, relationshipStrength: fv.relationshipStrength,
        titleTokenCount: fv.titleTokenCount, contextualPrefixQuality: fv.contextualPrefixQuality,
        configuredFormBodyMatch: fv.configuredFormBodyMatch,
        configuredConceptFieldEvidence: fv.configuredConceptFieldEvidence as never,
        standaloneRecallScore: fv.standaloneRecallScore ?? 0, topicalRecallScore: fv.topicalRecallScore ?? 0,
        equivalentRecallScore: fv.equivalentRecallScore ?? 0,
        configuredPrefixRecallScore: fv.configuredPrefixRecallScore ?? 0,
        configuredFormEvidence: fv.configuredFormEvidence ?? 0,
        retrievalScore: fv.retrievalScore ?? 0,
        ...(derived ? {} : { directClass: fv.directClass }),
      });
      const rng17 = mulberry(777777);
      const pick17 = <T,>(arr: readonly T[]): T => arr[Math.floor(rng17() * arr.length)] as T;
      const gen17 = (t: number): FeatureVector[] => {
        const shape = t % 4;
        const tpls: Array<(i: number) => FeatureVector> =
          shape === 0 ? [
            (i) => mkFv17({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: i % 6, directBodyOccurrenceCount: i % 3 }),
            (i) => mkFv17({ bodyLexicalMatch: 0.5, directClass: "none", retrievalScore: 1, bodyPhraseCount: (i * 3) % 5 }),
            (i) => mkFv17({ bodyLexicalMatch: 0.5, directClass: "weak", morphologyMatch: true, retrievalScore: 1, bodyPhraseCount: (i * 2) % 7, directBodyOccurrenceCount: i % 2 }),
          ] : shape === 1 ? [
            (i) => mkFv17({ equivalentRecallMatch: true, equivalentRecallBodyMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, directClass: "weak", equivalentRecallBodyOccurrenceCount: i % 7, directBodyOccurrenceCount: i % 3 }),
            (i) => mkFv17({ equivalentRecallMatch: true, equivalentRecallTitleMatch: true, equivalentRecallScore: 0.5, retrievalScore: 1, equivalentRecallBodyOccurrenceCount: i % 4 }),
          ] : shape === 2 ? [
            (i) => mkFv17({ queryTokenCount: 3, coverageConceptCount: 3, queryCoverage: pick17([0, 0.5, 0.6667, 0.999, 1] as const), titleCoverage: pick17([0, 0.8, 1] as const), bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "moderate", titleTokenCount: 3, retrievalScore: pick17([0.4999, 0.5004, 1] as const) }),
            (i) => mkFv17({ queryTokenCount: 3, coverageConceptCount: 3, exactTitleMatch: true, queryCoverage: 1, titleCoverage: 1, bodyLexicalMatch: 0.6667, lexicalConceptCoverage: 1, directClass: "strong", titleTokenCount: 2 + (i % 3), retrievalScore: 1 }),
          ] : [
            (i) => mkFv17({ relevanceKind: "related", relationshipStrength: pick17([0.5001, 0.5004, 0.8] as const), bodyLexicalMatch: 0.25, retrievalScore: 1, bodyPhraseCount: i % 3 }),
            (i) => mkFv17({ bodyLexicalMatch: 0.5, directClass: "weak", retrievalScore: 1, bodyPhraseCount: i % 4 }),
          ];
        const fvs: FeatureVector[] = [];
        for (const tpl of tpls) {
          const count = 6 + Math.floor(rng17() * 20);
          for (let i = 0; i < count && fvs.length < 80; i++) fvs.push(tpl(i));
        }
        return fvs;
      };
      let viol17 = 0, firstV17 = "", skipped17 = 0, trialsSkipped17 = 0, matches17 = 0;
      const TRIALS17 = 1000;
      for (let t = 0; t < TRIALS17; t++) {
        const fvs0 = gen17(t);
        const derived = t % 2 === 1;
        // Per-candidate concept masks vary by ordinal (same-signature
        // candidates differing only by mask bits — Bugbot Phase-6 finding):
        // identical masks go to the production oracle FVs and the adapter.
        const titleMaskOf = (ord: number) => [0b101, 0b010, 0b111, 0][ord % 4] as number;
        const bodyMaskOf = (ord: number) => [0b110, 0b001, 0b100, 0b011][ord % 4] as number;
        const prodFvs = fvs0.map((fv, ord) => ({
          ...(derived ? { ...fv, directClass: classifyDirect(fv) } : fv),
          titleConceptMask: titleMaskOf(ord), bodyConceptMask: bodyMaskOf(ord),
        })) as unknown as FeatureVector[];
        const n = fvs0.length;
        const fail17 = (what: string) => { viol17++; if (!firstV17) firstV17 = `trial=${t} derived=${derived} ${what}`; };
        // Encounter = shuffled permutation (production candidate order).
        const perm = fvs0.map((_, i) => i);
        for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rng17() * (i + 1)); const tmp = perm[i] as number; perm[i] = perm[j] as number; perm[j] = tmp; }
        const encounterOf = new Int32Array(n);
        perm.forEach((ord, pos) => { encounterOf[ord] = pos; });
        // Adapter input array deliberately scrambled (not encounter order).
        const cands = fvs0.map((fv, ord) => ({
          input: inputOf17(prodFvs[ord] as FeatureVector, derived),
          ordinal: ord,
          encounter: encounterOf[ord] as number,
          titleConceptMask: titleMaskOf(ord),
          bodyConceptMask: bodyMaskOf(ord),
        }));
        for (let i = cands.length - 1; i > 0; i--) { const j = Math.floor(rng17() * (i + 1)); const tmp = cands[i] as never; cands[i] = cands[j] as never; cands[j] = tmp; }
        let adapted: ReturnType<typeof adaptPackedLane>;
        try { adapted = adaptPackedLane(cands); } catch (e) { fail17(`adapter threw ${String(e).slice(0, 80)}`); continue; }
        const anyRelated = fvs0.some((f) => f.relevanceKind === "related");
        const strategy = (!anyRelated && t % 5 === 4 ? "none" : (t % 3 === 0 ? "hybrid" : "separate")) as "hybrid" | "separate" | "none";
        const limit = pick17([3, 5, 10] as const);
        const relatedLimit = pick17([0, 2, 3] as const);
        const oracleOrder = rankCandidates(perm.map((o) => hit17(prodFvs[o] as FeatureVector, o)))
          .map((h) => Number(String((h.document as { id: string }).id).slice(1)));
        const oracleRequired: number[] = [];
        {
          let prim = 0, rel2 = 0;
          for (const ord of oracleOrder) {
            const related = fvs0[ord]?.relevanceKind === "related";
            const eligP = strategy === "hybrid" || !related;
            let req = false;
            if (eligP && prim < limit) { prim++; req = true; }
            if (related && rel2 < relatedLimit) { rel2++; req = true; }
            if (req) oracleRequired.push(ord);
          }
        }
        const tab = buildQueryGroups(adapted.facts, adapted.ordinals, n);
        const repHit = new Map<number, ReturnType<typeof hit17>>();
        for (const b of buildSignatureBuckets(tab)) {
          const repOrd = b.membersEncounter[0] as number;
          repHit.set(b.sigId, hit17(prodFvs[repOrd] as FeatureVector, repOrd));
        }
        const cmpSigs = (a: number, b: number) => compareConstraint(repHit.get(a) as never, repHit.get(b) as never).order;
        const proof = computeRetainProof(tab, { limit, relatedLimit, strategy });
        if (!proof.sound) fail17(`proof unsound ${proof.failReason}`);
        else {
          const retained = new Set<number>();
          for (const sr of proof.perSignature) for (const o of sr.retainedOrdinals) retained.add(o);
          for (const o of oracleRequired) if (!retained.has(o)) fail17(`required ${o} not retained`);
          if (proof.skippedTotal > 0) trialsSkipped17++;
          skipped17 += proof.skippedTotal;
          matches17 += proof.totalMatches;
        }
        const uni = rankGrouped(tab, cmpSigs, { limit, relatedLimit, strategy });
        if (uni.mode !== "uniform") fail17(`facade ${uni.mode}`);
        else if (uni.requiredOrdinals.join() !== oracleRequired.join()) fail17(`uniform rows differ`);
        const cert = rankGrouped(tab, cmpSigs, { limit, relatedLimit, strategy, depthMode: "certified", allowCertifiedDepth: true });
        if (cert.mode !== "certified") fail17(`certified ${cert.mode}`);
        else if (cert.certified.rows.map((r) => r.ordinal).join() !== oracleRequired.join()) fail17(`certified rows differ`);
      }
      check(`adapter differential: ${TRIALS17} trials (derived/stamped x shuffled encounter), 0 violations`,
        viol17 === 0, `violations=${viol17} first=${firstV17}`);
      check("adapter differential non-vacuous: skipped>0 trials asserted",
        trialsSkipped17 >= 200 && skipped17 > 0,
        `trials=${trialsSkipped17}/${TRIALS17} skipped=${skipped17}/${matches17}`);
      {
        let maskThrew = false;
        try {
          adaptPackedLane([{
            input: inputOf17(mkFv17(), false), ordinal: 0, encounter: 0,
            titleConceptMask: -1, bodyConceptMask: 0,
          }]);
        } catch { maskThrew = true; }
        check("adapter rejects invalid concept mask (fail-closed)", maskThrew);
      }
    }
    // (12) Session fail-closed + AbortSignal (review §5b/5c).
    {
      const session = new GroupSession();
      const mkRow = (related: boolean) => {
        const r = base(); if (related) { r[F.RELEVANCE_KIND] = 1; r[F.RELATIONSHIP_STRENGTH_MILLI] = 8000; } return r;
      };
      const facts = factsFor([mkRow(false), mkRow(true)]);
      const cmp = () => 0;
      let threwNone = "";
      try {
        session.run(facts, new Int32Array([0, 1]), 10, cmp, { limit: 5, relatedLimit: 0, strategy: "none", retainProofEnabled: true });
      } catch (e) { threwNone = String(e); }
      const runsAfterNone = session.runs;
      const ctl = new AbortController();
      ctl.abort();
      let threwAbort = "";
      try {
        session.run(facts, new Int32Array([0, 1]), 10, cmp, { limit: 5, relatedLimit: 0, signal: ctl.signal });
      } catch (e) { threwAbort = String(e); }
      check("session fail-closed: unsound proof throws (runs untouched, active=0); pre-aborted signal throws",
        threwNone.includes("related-rows-under-none") && runsAfterNone === 0 && session.active === 0 &&
        threwAbort.length > 0 && session.runs === 0,
        `none=${threwNone.slice(0, 80)} abort=${threwAbort.slice(0, 60)} active=${session.active} runs=${session.runs}`);
      // Bugbot @70b4706-era findings: non-positive rank limit emits nothing;
      // groupSearchOverFacts propagates ranking fail-closed (never "grouped").
      {
        const rowsL = [base(), base(), base()];
        const tabL = buildQueryGroups(factsFor(rowsL), new Int32Array([0, 1, 2]), 3);
        const zero = rankGroups(tabL, () => 0, () => ({ scoreQ6: 0, bodyPhraseCount: 0 }), 0);
        const neg = rankGroups(tabL, () => 0, () => ({ scoreQ6: 0, bodyPhraseCount: 0 }), -5);
        check("rankGroups: non-positive limit emits nothing (Bugbot)",
          zero.ordinals.length === 0 && neg.ordinals.length === 0 && zero.materialized === 0,
          `zero=${zero.ordinals.length} neg=${neg.ordinals.length}`);
        const evOk = (related: boolean): GroupEvidenceInput => ({
          bodyLexicalMatch: 0.5, queryCoverage: 0.5, titleCoverage: 0, titlePrefixQuality: 0,
          lexicalConceptCoverage: 0, contextualPrefixQuality: 0, configuredFormCoverage: 0,
          configuredFormEvidence: 0, standaloneRecallScore: 0, topicalRecallScore: 0,
          equivalentRecallScore: 0, configuredPrefixRecallScore: 0, retrievalScore: 0,
          bodyPhraseCount: 0, directBodyOccurrenceCount: 2, equivalentRecallBodyOccurrenceCount: 0,
          titleTokenCount: 5, typoDistance: 0, queryTokenCount: 1, coverageConceptCount: 1,
          relevanceKind: related ? "related" : "direct", occurrenceComputed: true, relationshipStrength: 0,
        });
        const gs = groupSearchOverFacts({
          evidences: [evOk(false), evOk(true)], masks: [[0, 0], [0, 0]],
          ordinals: [0, 1], docCount: 2, compareSignatures: () => 0,
          plan: { limit: 5, relatedLimit: 1, strategy: "none", retainProofEnabled: false },
        });
        check("groupSearchOverFacts: ranking fail-closed propagates (never grouped) (Bugbot)",
          gs.mode === "fail-closed",
          `mode=${gs.mode}`);
      }
    }

  return { pass: checks.every((c) => c.ok), checks };
}

const cons = (globalThis as unknown as { console: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void } }).console;
const proc = (globalThis as unknown as { process?: { argv: string[] } }).process;
if (proc && proc.argv.some((a) => a.includes("selftest"))) {
  const r = runSelfTest();
  cons.log(JSON.stringify(r, null, 2));
  if (!r.pass) throw new Error("selftest failed");
}
