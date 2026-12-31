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
import { classifyDirect } from "../features/features.js";
import { constraintSignature } from "../ranking/rankSignature.js";
import { scoreFeatures } from "../ranking/rank.js";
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
  r[F.QUERY_COVERAGE_MILLI] = Math.round((fv.queryCoverage || 0) * 1000);
  r[F.TITLE_COVERAGE_MILLI] = Math.round((fv.titleCoverage || 0) * 1000);
  r[F.TITLE_PREFIX_QUALITY_MILLI] = Math.round((fv.titlePrefixQuality || 0) * 1000);
  r[F.BODY_LEXICAL_MILLI] = Math.round((fv.bodyLexicalMatch || 0) * 1000);
  r[F.LEXICAL_COVERAGE_MILLI] = Math.round((fv.lexicalConceptCoverage || 0) * 1000);
  r[F.BODY_PHRASE_COUNT] = fv.bodyPhraseCount || 0;
  r[F.DIRECT_BODY_OCCURRENCE_COUNT] = typeof fv.directBodyOccurrenceCount === "number" ? fv.directBodyOccurrenceCount : 0;
  r[F.PHRASE_ADJACENCY_Q4] = Math.round((fv.phraseAdjacency || 0) * 4);
  r[F.TYPO_PACKED] = Math.min(Math.round(fv.typoDistance || 0), 2) * 10;
  r[F.VERSION_BAND] = fv.versionMatch === "dotted" || fv.versionMatch === "compact-dotted" ? 2 : fv.versionMatch ? 1 : 0;
  r[F.CONFIGURED_CLASS] = fv.configuredConceptMatch === "key-in-title" ? 2 : fv.configuredConceptMatch === "form" ? 1 : 0;
  r[F.RELEVANCE_KIND] = fv.relevanceKind === "related" ? 1 : 0;
  r[F.RELATIONSHIP_STRENGTH_MILLI] = Math.round((fv.relationshipStrength || 0) * 1000);
  r[F.TITLE_TOKEN_COUNT] = fv.titleTokenCount || 0;
  r[F.CONTEXTUAL_PREFIX_MILLI] = Math.round((fv.contextualPrefixQuality || 0) * 1000);
  r[F.STANDALONE_RECALL_SCORE_MILLI] = Math.round((Number(fv.standaloneRecallScore) || 0) * 1000);
  r[F.TOPICAL_RECALL_SCORE_MILLI] = Math.round((Number(fv.topicalRecallScore) || 0) * 1000);
  r[F.EQUIVALENT_RECALL_SCORE_MILLI] = Math.round((Number(fv.equivalentRecallScore) || 0) * 1000);
  r[F.CONFIGURED_FORM_EVIDENCE_MILLI] = Math.round((fv.configuredFormEvidence || 0) * 1000);
  r[F.CONFIGURED_PREFIX_RECALL_MILLI] = Math.round((Number(fv.configuredPrefixRecallScore) || 0) * 1000);
  r[F.RETRIEVAL_SCORE_MILLI] = Math.round((fv.retrievalScore || 0) * 1000);
  return r;
}

function kernelSigKey(factsRow: number[]): string {
  const arr = new Int32Array(factsRow);
  const out = new Uint32Array(4);
  signatureKey128(arr, 0, out, 0);
  return [...out].join(",");
}

/** Brute-force member-wise oracle for certified ranking (test-side). */
function bruteRequiredRows(
  table: GroupTable,
  compare: (a: number, b: number) => number,
  limit: number,
  relatedLimit: number,
  strategy: "hybrid" | "separate",
): CertifiedRow[] {
  type M = { ord: number; sig: number; score: number; bp: number; related: boolean };
  const members: M[] = [];
  for (let g = 0; g < table.groupCount; g++) {
    const fid = table.groupFeatureSet[g] as number;
    const sig = table.groupSignature[g] as number;
    const base = fid * EVIDENCE_FACT_COUNT;
    const related = (table.featureFacts[base + F.RELEVANCE_KIND] as number) === 1;
    for (const ord of collectMembers(table, g)) {
      members.push({ ord, sig, score: table.featureScoreQ6[fid] as number, bp: table.featureFacts[base + F.BODY_PHRASE_COUNT] as number, related });
    }
  }
  const sigIds = [...new Set(members.map((m) => m.sig))];
  const sIdx = new Map(sigIds.map((s, i) => [s, i] as const));
  const edges: number[] = [];
  for (let p = 0; p < sigIds.length; p++) for (let q = p + 1; q < sigIds.length; q++) {
    const c = compare(sigIds[p] as number, sigIds[q] as number);
    if (c < 0) edges.push(p, q); else if (c > 0) edges.push(q, p);
  }
  const comps = tarjanScc(sigIds.length, new Uint32Array(edges), edges.length / 2);
  const compOf = new Map<number, number>();
  comps.forEach((c, i) => c.forEach((b) => compOf.set(sigIds[b] as number, i)));
  type Sup = { members: M[]; isBlock: boolean };
  const supers: Sup[] = comps.map((comp) => {
    const ms = members.filter((m) => comp.some((b) => sigIds[b] === m.sig));
    ms.sort((x, y) => (y.score - x.score) || (y.bp - x.bp) || (x.ord - y.ord));
    return { members: ms, isBlock: comp.length > 1 };
  });
  const indeg = new Int32Array(supers.length);
  const adj: number[][] = supers.map(() => []);
  const seen = new Set<string>();
  for (let e = 0; e < edges.length; e += 2) {
    const a = compOf.get(sigIds[edges[e] as number] as number) as number;
    const b = compOf.get(sigIds[edges[e + 1] as number] as number) as number;
    if (a === b || seen.has(`${a}:${b}`)) continue;
    seen.add(`${a}:${b}`);
    (adj[a] as number[]).push(b); indeg[b] = (indeg[b] as number) + 1;
  }
  const ready = new Set<number>();
  supers.forEach((_, i) => { if (indeg[i] === 0) ready.add(i); });
  const cursors = supers.map(() => 0);
  const rows: CertifiedRow[] = [];
  let rank = 0, prim = 0, rel = 0;
  const elig = (related: boolean) => strategy === "hybrid" || !related;
  let guard = 0;
  while (ready.size && guard++ < 1_000_000) {
    let bestG = -1;
    for (const g of ready) {
      if (bestG < 0) { bestG = g; continue; }
      const a = (supers[g] as Sup).members[cursors[g] as number] as M;
      const b = (supers[bestG] as Sup).members[cursors[bestG] as number] as M;
      if (b.score - a.score < 0 || (a.score === b.score && (b.bp - a.bp < 0 || (a.bp === b.bp && a.ord < b.ord)))) bestG = g;
    }
    const sup = supers[bestG] as Sup;
    const emitOne = () => {
      const m = sup.members[cursors[bestG] as number] as M;
      cursors[bestG] = (cursors[bestG] as number) + 1;
      rank++;
      const isP = elig(m.related);
      const takeP = isP && prim < limit;
      const takeR = m.related && rel < relatedLimit;
      if (isP) prim++;
      if (m.related) rel++;
      if (takeP || takeR) rows.push({ ordinal: m.ord, rank, related: m.related });
    };
    if (sup.isBlock) { while ((cursors[bestG] as number) < sup.members.length) emitOne(); }
    else emitOne();
    if ((cursors[bestG] as number) >= sup.members.length) {
      ready.delete(bestG);
      for (const h of adj[bestG] as number[]) { indeg[h] = (indeg[h] as number) - 1; if (indeg[h] === 0) ready.add(h); }
    }
    if (prim >= limit && rel >= relatedLimit) break;
    if (prim >= limit && members.every((m) => !elig(m.related) || true) && rel >= relatedLimit) break;
  }
  void sIdx;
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
        tab.featureSetCount === 2 && tab.signatureCount === 1 && scores[0] === scores[1] && scores[0] === 475_000,
        `sets=${tab.featureSetCount} sigs=${tab.signatureCount} scores=${scores.join("/")} (125000 base lexical + 350000 typo)`);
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
    // (vii) Producer: directClass always stamped; occurrence always computed;
    // unmodelled score terms fail closed.
    {
      const weakBody: GroupEvidenceInput = { bodyLexicalMatch: 0.5, queryCoverage: 0.4, directBodyOccurrenceCount: 2 };
      const stamped = stampDirectClass(weakBody);
      const out = new Int32Array(EVIDENCE_FACT_COUNT);
      stampEvidenceFacts(weakBody, out, 0);
      const band = ((out[F.FLAGS] as number) >>> DIRECT_CLASS_SHIFT) & 3;
      const noneEv = producerEligibility({ directBodyOccurrenceCount: -1 }).eligible === false;
      let threw = "";
      try { stampEvidenceFacts({ directBodyOccurrenceCount: -1 }, out, 0); } catch (e) { threw = String(e); }
      const withRetrieval = producerEligibility({ directBodyOccurrenceCount: 1, retrievalScore: 0.5 });
      const arrR = new Int32Array(EVIDENCE_FACT_COUNT);
      stampEvidenceFacts({ directBodyOccurrenceCount: 1, retrievalScore: 0.5 }, arrR, 0);
      const arr0 = new Int32Array(EVIDENCE_FACT_COUNT);
      stampEvidenceFacts({ directBodyOccurrenceCount: 1 }, arr0, 0);
      check("producer: absent directClass classified (not conflated to none)",
        stamped === classifyDirect(weakBody) && stamped !== "none" && band === 1,
        `stamped=${stamped} band=${band}`);
      check("producer: occurrence sentinel fails closed (eligibility + throw)",
        noneEv && threw.includes("occurrence-uncomputed"), threw.slice(0, 90));
      check("producer: retrievalScore modelled (fact 23, score +0.5) after schema v2 merge",
        withRetrieval.eligible && (arrR[F.RETRIEVAL_SCORE_MILLI] as number) === 500 &&
        scoreQ6FromFacts(arrR, 0) - scoreQ6FromFacts(arr0, 0) === 500_000,
        `elig=${withRetrieval.eligible} fact23=${arrR[F.RETRIEVAL_SCORE_MILLI]}`);
    }
    // (viii) Generalized P1 retain proof vs brute-force member-wise oracle:
    // 300 randomized trials across title/multi-token/phrase fact shapes,
    // both within-orders, both strategies, weak-pack gate on/off.
    {
      const rng = mulberry(777);
      let violations = 0;
      let skippedTotal = 0;
      let matchesTotal = 0;
      for (let t = 0; t < 300; t++) {
        const n = 60;
        const rows: number[][] = [];
        for (let i = 0; i < n; i++) {
          const r = base();
          r[F.TITLE_CONCEPT_MASK] = Math.floor(rng() * 4); // multi-token shapes
          r[F.BODY_CONCEPT_MASK] = Math.floor(rng() * 4);
          r[F.FLAGS] = (rng() < 0.3 ? FLAG.EXACT_TITLE_OR_SUMMARY_PHRASE : 0) |
            (rng() < 0.3 ? FLAG.EXACT_TITLE_TOKEN : 0) |
            (Math.floor(rng() * 4) << DIRECT_CLASS_SHIFT);
          r[F.QUERY_COVERAGE_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number;
          r[F.TITLE_COVERAGE_MILLI] = [0, 500, 800, 1000][Math.floor(rng() * 4)] as number;
          r[F.BODY_PHRASE_COUNT] = Math.floor(rng() * 5);
          r[F.DIRECT_BODY_OCCURRENCE_COUNT] = Math.floor(rng() * 4);
          r[F.PHRASE_ADJACENCY_Q4] = Math.floor(rng() * 3) * 2;
          r[F.BODY_LEXICAL_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number;
          r[F.LEXICAL_COVERAGE_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number;
          r[F.VERSION_BAND] = Math.floor(rng() * 3);
          if (rng() < 0.15) { r[F.RELEVANCE_KIND] = 1; r[F.RELATIONSHIP_STRENGTH_MILLI] = [0, 500, 1000][Math.floor(rng() * 3)] as number; }
          rows.push(r);
        }
        const ords = new Int32Array(n);
        for (let i = 0; i < n; i++) ords[i] = i;
        for (let i = n - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const tmp = ords[i] as number; ords[i] = ords[j] as number; ords[j] = tmp; }
        const tab = buildQueryGroups(factsFor(rows), ords, n);
        const withinOrder = t % 2 === 0 ? "bp-always" : "bp-conditional";
        const weakPackEligible = rng() < 0.5;
        const strategy = t % 3 === 0 ? "hybrid" : "separate";
        const proof = computeRetainProof(tab, { limit: 5, relatedLimit: 3, strategy, withinOrder, weakPackEligible });
        if (!proof.sound) { violations++; continue; }
        // Brute oracle: representative-score total order over signatures,
        // within-order inside each signature; take required prefix rows.
        const useBp = withinOrder === "bp-always" || weakPackEligible;
        const repScore = new Map<number, number>();
        for (let g = 0; g < tab.groupCount; g++) repScore.set(tab.groupSignature[g] as number, tab.featureScoreQ6[tab.groupFeatureSet[g] as number] as number);
        const sigOrder = [...repScore.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] - b[0])).map(([s]) => s);
        const retained = new Map<number, Set<number>>();
        for (const sr of proof.perSignature) retained.set(sr.sigId, new Set(sr.retainedOrdinals));
        let prim = 0, rel = 0;
        for (const sid of sigOrder) {
          const ordered = orderMembersWithinSignature(tab, sid, withinOrder, weakPackEligible);
          void useBp;
          const fid0 = (() => { for (let g = 0; g < tab.groupCount; g++) if ((tab.groupSignature[g] as number) === sid) return tab.groupFeatureSet[g] as number; return 0; })();
          const isRel = (tab.featureFacts[fid0 * EVIDENCE_FACT_COUNT + F.RELEVANCE_KIND] as number) === 1;
          for (const ord of ordered) {
            const eligP = strategy === "hybrid" || !isRel;
            const required = (eligP && prim < 5) || (isRel && rel < 3);
            if (required) {
              if (eligP) prim++;
              if (isRel) rel++;
              if (!retained.get(sid)?.has(ord)) violations++;
            }
          }
        }
        skippedTotal += proof.skippedTotal;
        matchesTotal += proof.totalMatches;
      }
      check("P1 retain proof: required ⊆ retained on 300 randomized trials (title/multi/phrase, both orders)",
        violations === 0, `violations=${violations} skipped=${skippedTotal}/${matchesTotal}`);
      // Fail-closed: unstated order / gate must refuse.
      const tab0 = buildQueryGroups(factsFor([base(), base()]), new Int32Array([0, 1]), 10);
      const noOrder = computeRetainProof(tab0, { limit: 5, relatedLimit: 3, withinOrder: undefined as unknown as "bp-always" });
      const noGate = computeRetainProof(tab0, { limit: 5, relatedLimit: 3, withinOrder: "bp-conditional" });
      check("P1 proof fails closed without stated order/gate",
        !noOrder.sound && !noGate.sound, `${noOrder.failReason}/${noGate.failReason}`);
    }
    // (ix) Ranking facade: uniform default; certified only behind flag.
    {
      const rows = [base(), base(), base()];
      const tab = buildQueryGroups(factsFor(rows), new Int32Array([0, 1, 2]), 10);
      const cmp = () => 0;
      const def = rankGrouped(tab, cmp, { limit: 2, relatedLimit: 1, withinOrder: "bp-always" });
      const gated = rankGrouped(tab, cmp, { limit: 2, relatedLimit: 1, withinOrder: "bp-always", depthMode: "certified" });
      const allowed = rankGrouped(tab, cmp, { limit: 2, relatedLimit: 1, withinOrder: "bp-always", depthMode: "certified", allowCertifiedDepth: true });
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
      const planIn = { limit: 10, relatedLimit: 5, withinOrder: "bp-always" as const };
      const run1 = session.run(facts, new Int32Array([0, 1]), 10, cmp, planIn);
      const run2 = session.run(facts, new Int32Array([0, 1]), 10, cmp, planIn);
      const ev = (related: boolean): GroupEvidenceInput => ({
        bodyLexicalMatch: 0.5, queryCoverage: 0.5, directBodyOccurrenceCount: 1,
        relevanceKind: related ? "related" : "direct", relationshipStrength: related ? 0.8 : 0,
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
        run1.proof.sound && run2.proof.sound &&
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

  return { pass: checks.every((c) => c.ok), checks };
}

const cons = (globalThis as unknown as { console: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void } }).console;
const proc = (globalThis as unknown as { process?: { argv: string[] } }).process;
if (proc && proc.argv.some((a) => a.includes("selftest"))) {
  const r = runSelfTest();
  cons.log(JSON.stringify(r, null, 2));
  if (!r.pass) throw new Error("selftest failed");
}
