/**
 * Feasibility profiler (PROTOTYPE harness, Node-only, not shipped runtime).
 *
 * Two measurement families:
 *  A. Production engine (§2 cost list) on feasible corpora: vocab cloning/
 *     scanning in analyze, eager phrase/graph in buildQueryPlan, positional
 *     Maps, corpus mask plan, per-hit provenance/sort, packed finalization
 *     (via meta + residual), repeated scoring/signatures/representatives,
 *     canonical fingerprint at load.
 *  B. Group Search ceiling on synthetic evidence: distinct feature sets,
 *     score-once savings, packed membership bytes, extrapolated 1M cost.
 *
 * Run (after npm run build):
 *   node dist/groups/profile.js --sizes 5000,25000 --iterations 15
 *   node dist/groups/profile.js --synthetic-only
 * Output: JSON on stdout. Timings are p50 over warm iterations.
 */
import { SearchEngine, morphology } from "../index.js";
import { compileConfiguredConceptPlugin } from "../relationships/configuredConcepts.js";
import { compileLexicalIndex, ensureCompiledLexicalIndex } from "../indexing/lexicalIndex.js";
import { analyzeQuery } from "../query/analyze.js";
import { buildQueryPlan } from "../query/queryPlan.js";
import { stableFingerprint, stableStringify } from "../stableHash.js";
import { buildPositionalIndex, positionalIndexOf } from "../indexing/positionalIndex.js";
import { planBodyPostingPruning } from "../retrieval/exactBlockSkip.js";
import { buildCorpusGroups } from "./corpusGroups.js";
import { buildOrdinalRuns, buildSequenceRuns, representativeSkipOverRuns, runStats, type PostingList } from "./evidenceRuns.js";
import { buildQueryGroups, buildQueryGroupsMap } from "./queryGroups.js";
import { perSignatureDepths, uniformDepthForDeepest } from "./ranking.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";
import { runSelfTest } from "./selftest.js";

type AnyRec = Record<string, any>;
const cons = (globalThis as unknown as { console: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void } }).console;
const proc = (globalThis as unknown as { process?: { argv: string[]; memoryUsage(): { heapUsed: number; rss: number } } }).process;
const gcFn = (globalThis as unknown as { gc?: () => void }).gc;

function argVal(name: string, fallback: string): string {
  const argv = proc?.argv ?? [];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < argv.length && !(argv[i + 1] as string).startsWith("--")) return argv[i + 1] as string;
  return fallback;
}
function hasFlag(name: string): boolean { return !!proc?.argv.includes(`--${name}`); }

function p50(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length / 2))] as number;
}
function medianOfSamples(run: () => void, iterations: number, warmup: number): number[] {
  for (let i = 0; i < warmup; i++) run();
  const xs: number[] = [];
  for (let i = 0; i < iterations; i++) { const t = performance.now(); run(); xs.push(performance.now() - t); }
  return xs;
}

// --- deterministic mixed corpus (local copy of benchmarks/memory shape) ---
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const VOCAB = ["the","of","and","to","in","a","is","for","on","with","search","index","document","query","title","body","token","lemma","rank","constraint","feature","retriever","posting","candidate","prefix","version","network","protocol","security","certificate","encryption","session","client","server","request","response","cache","latency","throughput","worker","heap","memory","allocation","string","array","set","map","object","function","browser","runtime","artifact","compile","lexical","semantic","graph","edge","source","target","strength","provenance","manual","editorial","hybrid","wifi","bluetooth","nfc","vpn","tls","http","dns","tcp","udp","ip","vulnerability","patch","update","release","notes","guide","overview","reference","implementation","behavior","deterministic","explainable","ranking","evidence","coverage","adjacency","morphology","equivalence","dictionary","synonym","keyboard","display","privacy","location","camera","microphone","notification","account","password","passkey","backup","restore","sync","settings","option","handshake","private","virtual"];
const TOPICS = ["tls handshake","virtual private network","near field communication","bluetooth pairing","certificate pinning","dns over https","worker cancellation","heap snapshot","inverted index","constraint ranking","prefix completion","lexical frequency","relationship graph","search explanation"];
const SETTINGS_NOUNS = ["wifi","bluetooth","display","sound","privacy","network","keyboard","mouse","battery","storage","notifications","accounts","language","accessibility","security","updates","apps","location","camera","microphone","hotspot","vpn","nfc","night-light","dark-mode","font-size","wallpaper","lock-screen","fingerprint","passkeys","autofill","backup","sync","cast"];

function mixedCorpus(n: number): AnyRec[] {
  const specials: AnyRec[] = [
    { id: "network", title: "Network Guide", body: "network protocol notes search index document", lexicalFrequency: { network: 1, "search index": 1 } },
    { id: "search-index", title: "Search Index Guide", body: "search index search index", lexicalFrequency: { "search index": 2 } },
    { id: "searching", title: "Searching Documents", body: "searching the index", lexicalFrequency: { searching: 1 } },
    { id: "tls", title: "TLS 1.2 Vulnerability", body: "transport layer security handshake certificate pinning", lexicalFrequency: { "transport layer": 1 } },
    { id: "integrity", title: "Integrity Is Not Obedience", body: "integrity is a property of systems and people" },
  ];
  const rest = Math.max(0, n - specials.length);
  const settingsN = Math.floor(rest * 0.3);
  const rngS = mulberry32(0x60d6e7ed ^ 0x11);
  const settings: AnyRec[] = [];
  for (let i = 0; i < settingsN; i++) {
    const noun = SETTINGS_NOUNS[i % SETTINGS_NOUNS.length] as string;
    const words: string[] = [];
    for (let w = 0; w < 16; w++) words.push(VOCAB[(i + w) % VOCAB.length] as string);
    words.push(noun);
    settings.push({ id: `setting-${String(i).padStart(6, "0")}`, title: `${noun.replace(/-/g, " ")} settings`, body: words.join(" ") });
    void rngS;
  }
  const rng = mulberry32(0x60d6e7ed ^ 0x22);
  const articles: AnyRec[] = [];
  const articleN = rest - settingsN;
  for (let i = 0; i < articleN; i++) {
    const topic = TOPICS[i % TOPICS.length] as string;
    const titleWords: string[] = [];
    for (let t = 0; t < 5; t++) titleWords.push(VOCAB[Math.floor(rng() * VOCAB.length)] as string);
    const bodyWords: string[] = [];
    for (let w = 0; w < 48; w++) bodyWords.push(VOCAB[Math.floor(rng() * VOCAB.length)] as string);
    articles.push({ id: `article-${String(i).padStart(6, "0")}`, title: `${topic} ${titleWords.join(" ")}`, body: bodyWords.join(" ") });
  }
  return [...specials, ...settings, ...articles];
}

const SCHEMA = { title: { type: "text", role: "title" }, body: { type: "text", role: "body" } } as AnyRec;
const QUERIES = ["network", "search index", "tls", "searc", "serach", "integ", "virtual private network", "zzzzqqqq"];

async function profileSize(n: number, iterations: number): Promise<AnyRec> {
  const docs = mixedCorpus(n);
  const plugins = [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }, { key: "ide", aliases: [["integrated", "development", "environment"]] }] })];
  const tCompile = performance.now();
  const lexical = compileLexicalIndex(docs as never, { schema: SCHEMA, plugins });
  const compileMs = performance.now() - tCompile;
  const tFp = performance.now();
  const fp = stableFingerprint(lexical as unknown);
  const fingerprintMs = performance.now() - tFp;
  const tStr = performance.now();
  const str = stableStringify(lexical as unknown);
  const stringifyMs = performance.now() - tStr;

  const engine = SearchEngine.create({ schema: SCHEMA, plugins, lexicalIndex: lexical, retriever: "indexed" });
  const tIndex = performance.now();
  await engine.index(docs as never);
  const indexMs = performance.now() - tIndex;
  const eng = engine as unknown as AnyRec;
  const index = eng._index as any;
  const vocabSizes = {
    titleTokenSet: index?.titleTokenSet?.size ?? null,
    surfaceVocabulary: index?.surfaceVocabulary?.size ?? null,
    documents: index?.documents?.length ?? null,
  };

  // Positional Maps: counts + heap delta (needs --expose-gc for delta; counts always).
  const pos = positionalIndexOf(index);
  let posTerms = 0, posDocEntries = 0, posPositions = 0;
  for (const f of ["title", "summary", "body"]) {
    for (const [, tp] of (pos.fields as unknown as AnyRec)[f].terms) { posTerms++; posDocEntries += tp.byDoc.size; for (const [, arr] of tp.byDoc) posPositions += arr.length; }
  }
  let positionalHeapDeltaMb: number | null = null;
  if (gcFn && proc) {
    gcFn(); const before = proc.memoryUsage().heapUsed;
    buildPositionalIndex(index.documents);
    gcFn(); positionalHeapDeltaMb = Number(((proc.memoryUsage().heapUsed - before) / 1048576).toFixed(2));
  }

  // Corpus mask plan (exactBlockSkip) direct timing for a 3-token body query.
  let maskPlan: AnyRec = { error: "unavailable" };
  try {
    const compiled = ensureCompiledLexicalIndex(index);
    const q = eng._prepareQuery("virtual private network", {}) as any;
    const samples = medianOfSamples(() => {
      planBodyPostingPruning({ query: q, compiled, documents: index.documents, titleOrdinals: new Set<number>(), requiredDepth: 10 });
    }, Math.min(iterations, 9), 2);
    const plan = planBodyPostingPruning({ query: q, compiled, documents: index.documents, titleOrdinals: new Set<number>(), requiredDepth: 10 });
    maskPlan = { p50Ms: Number(p50(samples).toFixed(3)), applied: plan?.stats?.applied ?? null, stats: plan?.stats ?? null, nBlocks128: Math.ceil(n / 128) };
  } catch (err) { maskPlan = { error: String(err) }; }

  const rows: AnyRec[] = [];
  for (const query of QUERIES) {
    const metas: AnyRec[] = [];
    const totalSamples = medianOfSamples(() => {
      engine.search(query, { limit: 10, relatedLimit: 5 });
      metas.push({ ...(eng.lastSearchMeta as AnyRec) });
    }, iterations, 3);
    const order = totalSamples.map((ms, i) => ({ ms, i })).sort((a, b) => a.ms - b.ms);
    const mid = order[Math.min(order.length - 1, Math.floor(order.length / 2))] as { ms: number; i: number };
    const meta = (metas[mid.i] ?? metas[metas.length - 1]) as AnyRec;
    const analyzedSamples = medianOfSamples(() => {
      analyzeQuery(query, { plugins, lexicon: index.titleTokenSet, prefixLexicon: index.surfaceVocabulary || index.titleTokenSet });
    }, iterations, 3);
    const prepSamples = medianOfSamples(() => { eng._prepareQuery(query, {}); }, iterations, 3);
    const analyzed = analyzeQuery(query, { plugins, lexicon: index.titleTokenSet, prefixLexicon: index.surfaceVocabulary || index.titleTokenSet }) as any;
    const planSamples = medianOfSamples(() => { buildQueryPlan(analyzed, index); }, iterations, 3);
    const plan = buildQueryPlan(analyzed, index);
    const breakdown = {
      retrieveMs: meta.retrieveMs ?? null, featureMs: meta.featureMs ?? null,
      relationshipMs: meta.relationshipMs ?? null, selectionMs: meta.selectionMs ?? null,
      rankMs: meta.rankMs ?? null, totalMsMeta: meta.totalMs ?? null,
    };
    const accounted = [breakdown.retrieveMs, breakdown.featureMs, breakdown.relationshipMs, breakdown.selectionMs, breakdown.rankMs].reduce<number>((s, v) => s + (typeof v === "number" ? v : 0), 0);
    rows.push({
      query,
      searchP50Ms: Number(p50(totalSamples).toFixed(3)),
      prepareQueryP50Ms: Number(p50(prepSamples).toFixed(3)),
      analyzeOnlyP50Ms: Number(p50(analyzedSamples).toFixed(3)),
      buildQueryPlanP50Ms: Number(p50(planSamples).toFixed(3)),
      planExactHits: plan.exactHits?.length ?? null,
      planPrefixHits: plan.prefixHits?.length ?? null,
      breakdown,
      residualMs: Number((p50(totalSamples) - accounted).toFixed(3)),
      matchCount: meta.matchCount ?? null,
      candidateCount: meta.candidateCount ?? null,
      featureVectors: meta.featureVectorsConstructed ?? null,
      signatures: meta.representativeSelection?.signatures ?? null,
      retained: meta.representativeSelection?.retained ?? null,
      outputDepth: meta.representativeSelection?.outputDepth ?? null,
      retrieval: meta.retrievalStats ? {
        postingEntriesVisited: meta.retrievalStats.postingEntriesVisited,
        postingEntriesDecoded: meta.retrievalStats.postingEntriesDecoded,
        candidateDocumentsMaterialized: meta.retrievalStats.candidateDocumentsMaterialized,
        provenanceDocumentsScanned: meta.retrievalStats.provenanceDocumentsScanned,
        duplicatePostingEntriesAvoided: meta.retrievalStats.duplicatePostingEntriesAvoided,
        stage3A: meta.retrievalStats.stage3A,
        postingBlocksTotal: meta.retrievalStats.postingBlocksTotal,
        postingBlocksSkippedUnread: meta.retrievalStats.postingBlocksSkippedUnread,
      } : null,
    });
  }
  const pool = eng._rankingEvidencePool?.memory?.() ?? null;
  return {
    docs: n, compileMs: Number(compileMs.toFixed(1)), indexMs: Number(indexMs.toFixed(1)),
    fingerprintMs: Number(fingerprintMs.toFixed(2)), fingerprint: fp, stringifyMs: Number(stringifyMs.toFixed(2)), stringifyChars: str.length,
    vocabSizes,
    positional: { terms: posTerms, docEntries: posDocEntries, positions: posPositions, tokenCount: pos.tokenCount, heapDeltaMbFreshBuild: positionalHeapDeltaMb },
    maskPlan, poolRetained: pool, heapMb: proc ? Number((proc.memoryUsage().heapUsed / 1048576).toFixed(1)) : null,
    rows,
  };
}

// --- synthetic group ceiling ---
function syntheticCeiling(): AnyRec[] {
  const out: AnyRec[] = [];
  const rng = mulberry32(0xc0ffee);
  for (const n of [25000, 100000, 400000]) {
    for (const distinctRatio of [0.001, 0.01, 0.05, 0.2]) {
      const distinct = Math.max(8, Math.floor(n * distinctRatio));
      const templates = new Int32Array(distinct * EVIDENCE_FACT_COUNT);
      for (let t = 0; t < distinct; t++) {
        const b = t * EVIDENCE_FACT_COUNT;
        templates[b + F.TITLE_CONCEPT_MASK] = rng() < 0.3 ? 1 : 0;
        templates[b + F.BODY_CONCEPT_MASK] = (1 << Math.floor(rng() * 3)) - 1;
        templates[b + F.QUERY_COVERAGE_MILLI] = Math.floor(rng() * 1001);
        templates[b + F.TITLE_COVERAGE_MILLI] = Math.floor(rng() * 1001);
        templates[b + F.TITLE_PREFIX_QUALITY_MILLI] = Math.floor(rng() * 1001);
        templates[b + F.BODY_LEXICAL_MILLI] = Math.floor(rng() * 1001);
        templates[b + F.LEXICAL_COVERAGE_MILLI] = Math.floor(rng() * 1001);
        templates[b + F.BODY_PHRASE_COUNT] = Math.floor(rng() * 4);
        templates[b + F.DIRECT_BODY_OCCURRENCE_COUNT] = Math.floor(rng() * 3);
        templates[b + F.PHRASE_ADJACENCY_Q4] = Math.floor(rng() * 3) * 2;
      }
      const facts = new Int32Array(n * EVIDENCE_FACT_COUNT);
      const ordinals = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const t = Math.floor(Math.pow(rng(), 1.6) * distinct) % distinct; // zipf-ish skew
        facts.set(templates.subarray(t * EVIDENCE_FACT_COUNT, (t + 1) * EVIDENCE_FACT_COUNT), i * EVIDENCE_FACT_COUNT);
        ordinals[i] = i;
      }
      const t0 = performance.now();
      const table = buildQueryGroups(facts, ordinals, n);
      const buildMs = performance.now() - t0;
      out.push({
        n, distinctTemplates: distinct,
        featureSets: table.featureSetCount, signatures: table.signatureCount, retrievalGroups: table.stats.retrievalGroups,
        docsInShared: table.stats.docsInSharedFeatureSets,
        scoreAvoidedPct: Number((100 * table.stats.scoreComputationsAvoided / n).toFixed(2)),
        packedBytes: table.totalBytes, packedBytesPerDoc: Number((table.totalBytes / n).toFixed(2)),
        membership: { ranges: table.stats.ranges, slices: table.stats.slices, bitmaps: table.stats.bitmaps, bytesChosen: table.stats.membershipBytesChosen, bytesSliceAll: table.stats.membershipBytesSlice },
        buildMsP50ish: Number(buildMs.toFixed(2)),
        buildMsPer10k: Number((buildMs / (n / 10000)).toFixed(3)),
        extrapolatedBuild1Mms: Number((buildMs * (1000000 / n)).toFixed(1)),
      });
    }
  }
  // Corpus-group ceiling: templated vs clone-heavy.
  const corpus = (nDocs: number, cloneProb: number) => {
    const rng2 = mulberry32(0xbeef);
    const docs: Array<{ ordinal: number; titleIds: number[]; bodyIds: number[] }> = [];
    const pool: Array<{ titleIds: number[]; bodyIds: number[] }> = [];
    for (let i = 0; i < 200; i++) {
      const body: number[] = [];
      for (let w = 0; w < 48; w++) body.push(Math.floor(rng2() * 120));
      pool.push({ titleIds: [Math.floor(rng2() * 120), Math.floor(rng2() * 120)], bodyIds: body });
    }
    for (let i = 0; i < nDocs; i++) {
      if (i > 0 && rng2() < cloneProb) {
        const p = pool[Math.floor(rng2() * pool.length)] as { titleIds: number[]; bodyIds: number[] };
        docs.push({ ordinal: i, titleIds: p.titleIds, bodyIds: p.bodyIds });
      } else {
        const body: number[] = [];
        for (let w = 0; w < 48; w++) body.push(Math.floor(rng2() * 120));
        docs.push({ ordinal: i, titleIds: [Math.floor(rng2() * 120)], bodyIds: body });
      }
    }
    return docs;
  };
  for (const [label, cloneProb] of [["templated-noclone", 0], ["clone30", 0.3], ["clone80", 0.8]] as Array<[string, number]>) {
    const docs2 = corpus(25000, cloneProb);
    const t0 = performance.now();
    const cg = buildCorpusGroups(docs2);
    out.push({ corpus: label, n: 25000, buildMs: Number((performance.now() - t0).toFixed(2)), ...cg.stats });
  }
  // Related-after-deep-rank scenario (analytic, from constructed order arrays).
  const total = 100001;
  const sigIds = new Int32Array(total);
  const isRel = new Uint8Array(total);
  for (let i = 0; i < total - 1; i++) sigIds[i] = i % 97;
  sigIds[total - 1] = 4242; isRel[total - 1] = 1;
  const depths = perSignatureDepths(sigIds, 10, 5, isRel);
  let retainedUniform = 0;
  const uniform = uniformDepthForDeepest(total - 1);
  const sigSizes = new Map<number, number>();
  sigIds.forEach((s) => sigSizes.set(s, (sigSizes.get(s) ?? 0) + 1));
  sigSizes.forEach((size) => { retainedUniform += Math.min(uniform, size); });
  let retainedPerSig = 0;
  depths.forEach((d) => { retainedPerSig += d; });
  out.push({
    scenario: "related-at-rank-100001 (97 direct signatures + 1 related signature)",
    uniformDepth: uniform, retainedUniformAcrossSignatures: retainedUniform,
    perSignatureDepthsSum: retainedPerSig, perSignatureDistinct: depths.size,
  });
  return out;
}

function profilePhase2(): AnyRec {
  const rng = mulberry32(0xf00d);
  // 1. Typed vs Map builder at 400k candidates.
  const typedVsMap: AnyRec[] = [];
  for (const distinctRatio of [0.01, 0.2]) {
    const n = 400000;
    const distinct = Math.max(8, Math.floor(n * distinctRatio));
    const templates = new Int32Array(distinct * EVIDENCE_FACT_COUNT);
    for (let t = 0; t < distinct; t++) {
      const b = t * EVIDENCE_FACT_COUNT;
      templates[b + F.BODY_CONCEPT_MASK] = 1;
      templates[b + F.QUERY_COVERAGE_MILLI] = Math.floor(rng() * 1001);
      templates[b + F.BODY_LEXICAL_MILLI] = Math.floor(rng() * 1001);
      templates[b + F.BODY_PHRASE_COUNT] = Math.floor(rng() * 4);
      templates[b + F.DIRECT_BODY_OCCURRENCE_COUNT] = Math.floor(rng() * 3);
    }
    const facts = new Int32Array(n * EVIDENCE_FACT_COUNT);
    const ordinals = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const t = Math.floor(Math.pow(rng(), 1.6) * distinct) % distinct;
      facts.set(templates.subarray(t * EVIDENCE_FACT_COUNT, (t + 1) * EVIDENCE_FACT_COUNT), i * EVIDENCE_FACT_COUNT);
      ordinals[i] = i;
    }
    const timeBuilder = (fn: (f: Int32Array, o: Int32Array, d: number) => unknown) => {
      const xs: number[] = [];
      let last: AnyRec = {};
      for (let rep = 0; rep < 3; rep++) {
        const t0 = performance.now();
        last = fn(facts, ordinals, n) as AnyRec;
        xs.push(performance.now() - t0);
      }
      return { ms: Number(p50(xs).toFixed(2)), last };
    };
    const typed = timeBuilder(buildQueryGroups);
    const map = timeBuilder(buildQueryGroupsMap);
    typedVsMap.push({
      n, distinctTemplates: distinct,
      typedMs: typed.ms, mapMs: map.ms,
      speedup: Number((map.ms / typed.ms).toFixed(3)),
      typedProbes: (typed.last.stats as AnyRec)?.hashTableProbes ?? null,
      featureSetsTyped: typed.last.featureSetCount, featureSetsMap: map.last.featureSetCount,
      signaturesTyped: typed.last.signatureCount, signaturesMap: map.last.signatureCount,
      identicalCounts: typed.last.featureSetCount === map.last.featureSetCount && typed.last.signatureCount === map.last.signatureCount,
    });
  }

  // 2. Evidence runs on real-profile corpora (25k, 100k), ordinals sorted by id.
  const postingFor = (docs: AnyRec[], term: string, field: "title" | "body"): PostingList => {
    const ords: number[] = [];
    const tfs: number[] = [];
    docs.forEach((d, i) => {
      const text = String(d[field] || "");
      let tf = 0;
      for (const w of text.toLowerCase().split(/\s+/)) if (w === term) tf++;
      if (tf > 0) { ords.push(i); tfs.push(tf); }
    });
    return { term, field, ordinals: new Int32Array(ords), tfs: new Uint32Array(tfs) };
  };
  const runsReport: AnyRec = {};
  for (const n of [25000, 100000]) {
    const docs = mixedCorpus(n).slice().sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
    const terms: Array<[string, "body" | "title"]> = [
      ["network", "body"], ["search", "body"], ["index", "body"], ["the", "body"], ["version", "body"],
      ["network", "title"], ["search", "title"],
    ];
    const rows: AnyRec[] = [];
    for (const [term, field] of terms) {
      const p = postingFor(docs, term, field);
      const ordRuns = buildOrdinalRuns(p);
      const seqRuns = buildSequenceRuns(p);
      const st = runStats(p, ordRuns, seqRuns);
      const dfFrac = n ? p.ordinals.length / n : 0;
      const entries1M = Math.round(dfFrac * 1000000);
      const runRate = p.ordinals.length ? ordRuns.length / p.ordinals.length : 0;
      const runs1M = Math.round(entries1M * runRate);
      rows.push({
        term, field,
        entries: st.entries, dfFrac: Number(dfFrac.toFixed(4)),
        ordinalRuns: ordRuns.length, sequenceRuns: seqRuns.length,
        meanOrdinalRunLength: Number(st.meanRunLength.toFixed(3)),
        meanSequenceRunLength: seqRuns.length ? Number((st.entries / seqRuns.length).toFixed(3)) : 0,
        largestOrdinalRun: st.largestRun,
        baselineDocTfBytes: st.baselineDocTfBytes,
        ordinalRunHeaderBytes: st.ordinalRunHeaderBytes,
        compressionOrdinalRuns: Number(st.compressionVsBaselineOrdinalRuns.toFixed(3)),
        sequenceHeaderBytesAdded: st.sequenceRunHeaderBytes,
        // Weak single-token body pack only; title hits differ in score/signature.
        ...(field === "body" ? {
          repSkipR10: representativeSkipOverRuns(ordRuns, 10),
          repSkipR10SequenceHeaders: representativeSkipOverRuns(seqRuns, 10).headersExaminedUntilDone,
          repSkipR10SingleListHeaders: representativeSkipOverRuns(ordRuns, 10).headersExaminedSingleList,
        } : {}),
        extrapolate1M: {
          entries: entries1M,
          ordinalRuns: runs1M,
          ordinalRunHeaderBytes: runs1M * 12,
          baselineDocTfBytes: entries1M * 8,
          compression: entries1M * 8 > 0 && runs1M ? Number(((entries1M * 8) / (runs1M * 12)).toFixed(3)) : 0,
        },
      });
    }
    runsReport[n] = rows;
  }
  return { typedVsMap400k: typedVsMap, evidenceRuns: runsReport };
}

export async function runProfile(): Promise<AnyRec> {
  const iterations = Number(argVal("iterations", "15"));
  const sizes = argVal("sizes", "5000,25000").split(",").map(Number).filter(Boolean);
  const report: AnyRec = {
    node: proc?.argv[0] ?? "unknown",
    selftest: runSelfTest(),
    sizes: {},
  };
  if (!hasFlag("synthetic-only")) {
    for (const n of sizes) report.sizes[n] = await profileSize(n, iterations);
  }
  if (!hasFlag("engine-only")) {
    report.synthetic = syntheticCeiling();
    report.phase2 = profilePhase2();
  }
  return report;
}

if (proc && proc.argv.some((a) => a.includes("profile"))) {
  runProfile().then((r) => cons.log(JSON.stringify(r, null, 2))).catch((e) => { cons.error(e); throw e; });
}
