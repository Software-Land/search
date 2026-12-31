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
import { wasmKernelOrNull, wasmKernelStatus } from "./kernel/wasm.js";
import { tsKernel } from "./kernel/kernel.js";
import { buildAlignedBlockDiscovery, boundAlignedFacts, signalsFromAnalyzedQuery } from "./alignedDiscovery.js";
import { BLOCK_SIZE, buildBlockDiscovery } from "./retrievalDiscovery.js";
import { buildIndex } from "../indexing/indexDocuments.js";
import { packEvidenceInputs, producerEligibility, type GroupEvidenceInput } from "./groupEvidence.js";
import { computeRetainProof } from "./groupPruning.js";
import { extractFeatures } from "../features/features.js";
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
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length && !(argv[idx + 1] as string).startsWith("--")) {
    return argv[idx + 1] as string;
  }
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
  let maskPlan: AnyRec;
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
    const meta = metas[metas.length - 1] as AnyRec;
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
    // Residual per-sample, then median: metas[] also contains warmup runs, so
    // align by taking the last totalSamples.length entries (the timed ones,
    // pushed in order by medianOfSamples). Mixing p50(total) with a single
    // sample's accounted sum could go negative / misattribute (Bugbot).
    const timedMetas = metas.slice(-totalSamples.length);
    const residualSamples = timedMetas.map((m, i) => {
      const acc = [m.retrieveMs, m.featureMs, m.relationshipMs, m.selectionMs, m.rankMs]
        .reduce<number>((s, v) => s + (typeof v === "number" ? v : 0), 0);
      return (totalSamples[i] as number) - acc;
    });
    rows.push({
      query,
      searchP50Ms: Number(p50(totalSamples).toFixed(3)),
      prepareQueryP50Ms: Number(p50(prepSamples).toFixed(3)),
      analyzeOnlyP50Ms: Number(p50(analyzedSamples).toFixed(3)),
      buildQueryPlanP50Ms: Number(p50(planSamples).toFixed(3)),
      planExactHits: plan.exactHits?.length ?? null,
      planPrefixHits: plan.prefixHits?.length ?? null,
      breakdown,
      residualMs: Number(p50(residualSamples).toFixed(3)),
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

/**
 * Phase 3 real-evidence measurement: production retrieval + extractFeatures
 * per hit → groupEvidence producer (directClass stamped via classifyDirect
 * when absent; occurrence always computed by extractFeatures) → typed
 * grouping → P1 retain proof (top-10 + related-5 production config).
 * Counters separate discovery (every match touched once by grouping) from
 * materialization (Σ retained under P1) and per-band headers (1/signature).
 * Masks: concept i set when any concept form ∈ doc title/body token|lemma set.
 */
async function profilePhase3(): Promise<AnyRec> {
  const queries = ["network", "search index", "tls", "virtual private network", "searching"];
  const sizes: AnyRec = {};
  for (const n of [25000, 100000]) {
    const docs = mixedCorpus(n);
    const plugins = [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }, { key: "ide", aliases: [["integrated", "development", "environment"]] }] })];
    const lexical = compileLexicalIndex(docs as never, { schema: SCHEMA, plugins });
    const engine = SearchEngine.create({ schema: SCHEMA, plugins, lexicalIndex: lexical, retriever: "indexed" });
    await engine.index(docs as never);
    const eng = engine as unknown as AnyRec;
    const index = eng._index as any;
    const ordById = new Map<string, number>();
    (index.documents as any[]).forEach((d, i) => ordById.set(d.id, i));
    const rows: AnyRec[] = [];
    for (const query of queries) {
      const q = eng._prepareQuery(query, {}) as any;
      const hits = eng.retriever.retrieve(q, index, { candidateLimit: 10_000_000 }) as any[];
      const tProd = performance.now();
      const evidences: GroupEvidenceInput[] = [];
      const masks: Array<[number, number]> = [];
      const ordinals: number[] = [];
      let eligible = 0;
      let eligiblePackedLane = 0;
      const ineligibleReasons: Record<string, number> = {};
      const concepts: any[] = q.concepts ?? [];
      for (const hit of hits) {
        const doc = hit.document;
        const fv = extractFeatures(q, doc, {
          retrievalScore: typeof hit.retrievalScore === "number" ? hit.retrievalScore : 0,
          relationship: hit.relationship ?? null,
        });
        const input = { ...(fv as unknown as GroupEvidenceInput) };
        const elig = producerEligibility(input);
        if (elig.eligible) eligible++;
        // Packed-evidence lane (production eligible queries): retrievalScore
        // is zeroed by finalize; measure eligibility under that lane.
        if (producerEligibility({ ...input, retrievalScore: 0 }).eligible) eligiblePackedLane++;
        else for (const r of elig.reasons) ineligibleReasons[r] = (ineligibleReasons[r] ?? 0) + 1;
        evidences.push(input);
        let tm = 0, bm = 0;
        concepts.forEach((c, i) => {
          const forms: string[] = (c.forms ?? []).map((f: string) => String(f).toLowerCase());
          if (forms.some((f) => doc.titleTokenSet?.has(f) || doc.titleLemmaSet?.has(f))) tm |= 1 << i;
          if (forms.some((f) => doc.bodyTokenSet?.has(f) || doc.bodyLemmaSet?.has(f))) bm |= 1 << i;
        });
        masks.push([tm, bm]);
        ordinals.push(hit.documentOrdinal ?? ordById.get(doc.id) ?? -1);
      }
      const producerMs = performance.now() - tProd;
      const tStamp = performance.now();
      let facts: Int32Array;
      let stampFailures = 0;
      try {
        facts = packEvidenceInputs(evidences.map((e, i) => ({ ...e, directBodyOccurrenceCount: e.directBodyOccurrenceCount ?? -1 })), masks);
      } catch {
        // Batch fail-closed (some candidate ineligible): fall back per-candidate
        // stamping with occurrence forced from fv (extractFeatures sets it; a
        // missing value counts as uncomputed and is reported, not hidden).
        facts = new Int32Array(evidences.length * EVIDENCE_FACT_COUNT);
        const { stampEvidenceFacts } = await import("./groupEvidence.js");
        evidences.forEach((e, i) => {
          try { stampEvidenceFacts(e, facts, i); } catch { stampFailures++; }
          facts[i * EVIDENCE_FACT_COUNT + F.TITLE_CONCEPT_MASK] = masks[i]?.[0] ?? 0;
          facts[i * EVIDENCE_FACT_COUNT + F.BODY_CONCEPT_MASK] = masks[i]?.[1] ?? 0;
        });
      }
      const stampMs = performance.now() - tStamp;
      const matches = hits.length;
      // Phase 4-A (review §6): never build groups over zero-filled facts.
      // Any failed stamp records an error row and skips the query entirely.
      if (stampFailures > 0) {
        rows.push({
          query, matches, eligible, eligiblePackedLane, ineligible: matches - eligible,
          ineligibleReasons, stampFailures, stampMsPerHit: matches ? Number((stampMs / matches).toFixed(5)) : 0,
          error: "producer-ineligible-batch: no groups built over defaulted facts",
        });
        continue;
      }
      const ordArr = Int32Array.from(ordinals);
      const buildSamples = medianOfSamples(() => { buildQueryGroups(facts, ordArr, n); }, 3, 1);
      const table = buildQueryGroups(facts, ordArr, n);
      const proofP1 = computeRetainProof(table, { limit: 10, relatedLimit: 5, strategy: "hybrid" });
      rows.push({
        query,
        matches,
        eligible,
        eligiblePackedLane,
        ineligible: matches - eligible,
        ineligibleReasons,
        stampMsPerHit: matches ? Number((stampMs / matches).toFixed(5)) : 0,
        concepts: concepts.length,
        producerMsTotal: Number(producerMs.toFixed(2)),
        producerMsPerHit: matches ? Number((producerMs / matches).toFixed(4)) : 0,
        buildMsP50: Number(p50(buildSamples).toFixed(2)),
        buildMsPer10kMatches: matches ? Number((p50(buildSamples) / (matches / 10000)).toFixed(3)) : 0,
        featureSets: table.featureSetCount,
        signatures: table.signatureCount,
        retrievalGroups: table.stats.retrievalGroups,
        scoreAvoidedPct: matches ? Number((100 * table.stats.scoreComputationsAvoided / matches).toFixed(2)) : 0,
        proofP1: proofP1.sound ? {
          materializationTouches: proofP1.materializationTouches,
          skipped: proofP1.skippedTotal,
          uniformDepth: proofP1.uniformDepth,
          perBandTouches: proofP1.materializationTouches + proofP1.perBandHeaders,
        } : { sound: false, failReason: proofP1.failReason },
        extrapolate1M: {
          method: "matches x10 (DF stationarity 25k->100k); signatures saturated-assumed constant (banded fact space); retained <= signatures x uniformDepth(10)",
          matches: matches * 10,
          msGroupingAtBuildRate: Number((p50(buildSamples) * 10).toFixed(1)),
        },
      });
    }
    sizes[n] = rows;
  }
  return { sizes, config: "top-10 + related-5, hybrid, typed builder, producer-stamped facts" };
}

/**
 * Phase 4-C bitmap discovery profile (report §13): real mixed corpus,
 * literal-token block summaries (title/body tokenized lowercase; production
 * title tokens are non-stop analyzed tokens — approximation documented),
 * dense vs sparse discovery timing, bound violations vs real
 * extractFeatures+scoreFeatures (packed lane: retrievalScore zeroed),
 * measured sparse/dense crossover, 1M extrapolation.
 */
async function profilePhase4(): Promise<AnyRec> {
  const { scoreFeatures } = await import("../ranking/rank.js");
  const {
    buildBlockDiscovery, boundFactsForBlock, discoverBlocks, sparseEntryEstimate, BLOCK_SIZE,
  } = await import("./retrievalDiscovery.js");
  const tokenize = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const queries = ["network", "search index", "tls", "virtual private network", "searching"];
  const sizes: AnyRec = {};
  const crossoverPoints: Array<{ dfFraction: number; denseMs: number; sparseMs: number }> = [];
  for (const n of [25000, 100000]) {
    const docs = mixedCorpus(n);
    const tBuild0 = performance.now();
    const discoveryDocs = docs.map((d, i) => ({
      ordinal: i,
      titleTokens: tokenize(String(d.title ?? "")),
      bodyTokens: tokenize(String(d.body ?? "")),
      related: false,
    }));
    const discoveryIndex = buildBlockDiscovery(discoveryDocs);
    const buildMs = performance.now() - tBuild0;
    const plugins = [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }, { key: "ide", aliases: [["integrated", "development", "environment"]] }] })];
    const lexical = compileLexicalIndex(docs as never, { schema: SCHEMA, plugins });
    const engine = SearchEngine.create({ schema: SCHEMA, plugins, lexicalIndex: lexical, retriever: "indexed" });
    await engine.index(docs as never);
    const eng = engine as unknown as AnyRec;
    const index = eng._index as any;
    const rows: AnyRec[] = [];
    for (const query of queries) {
      const q = eng._prepareQuery(query, {}) as any;
      const hits = eng.retriever.retrieve(q, index, { candidateLimit: 10_000_000 }) as any[];
      const terms = tokenize(query);
      const isTls = query === "tls";
      const assumptions = {
        completeLiterals: true,
        noConfiguredConcepts: !isTls,
        noVersionTokens: true,
        noShortLiteral: terms.every((t) => t.length >= 3),
      };
      // Threshold: score floor of top-10 primary hits (packed lane).
      const scoredHits = hits.map((h) => {
        const fv = extractFeatures(q, h.document, { retrievalScore: 0, relationship: h.relationship ?? null });
        return { ord: h.documentOrdinal ?? -1, score: Number(scoreFeatures({ ...fv, retrievalScore: 0 }).toFixed(6)), related: fv.relevanceKind === "related" };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
      const topPrimary = scoredHits.filter((x) => !x.related).slice(0, 10);
      const thresholdQ6 = topPrimary.length ? Math.round((topPrimary[topPrimary.length - 1] as { score: number }).score * 1e6) : 0;
      const relatedNeeded = scoredHits.some((x) => x.related);
      // Dense path timing (median of 5 after warmup).
      let denseRes: AnyRec = null as unknown as AnyRec;
      const denseSamples: number[] = [];
      for (let r = 0; r < 7; r++) {
        const t0 = performance.now();
        denseRes = discoverBlocks(discoveryIndex, terms, { thresholdScoreQ6: thresholdQ6, relatedNeeded, internalAssumptions: assumptions }) as unknown as AnyRec;
        if (r >= 2) denseSamples.push(performance.now() - t0);
      }
      const denseMs = p50(denseSamples);
      // Sparse path: union postings -> touched blocks (timed).
      const sparseEst = sparseEntryEstimate(discoveryIndex, terms);
      const sparseWalk = () => {
        const blocks = new Set<number>();
        for (const term of terms) {
          const td = discoveryIndex.terms.get(term);
          if (!td) continue;
          for (const ord of td.postings) blocks.add(Math.floor(ord / BLOCK_SIZE));
        }
        return blocks.size;
      };
      const sparseSamples: number[] = [];
      let sparseBlocks = 0;
      for (let r = 0; r < 7; r++) {
        const t0 = performance.now();
        sparseBlocks = sparseWalk();
        if (r >= 2) sparseSamples.push(performance.now() - t0);
      }
      const sparseMs = p50(sparseSamples);
      const dfFraction = sparseEst.postingsRead / n;
      crossoverPoints.push({ dfFraction, denseMs, sparseMs });
      // Bound violations vs production on sampled docs in skipped blocks.
      let boundViolations = 0;
      let boundChecked = 0;
      let firstViolation: AnyRec | null = null;
      if (denseRes.mode === "dense") {
        const skipped = new Set<number>();
        const cand = new Set<number>(denseRes.candidateBlocks as unknown as Iterable<number>);
        for (let b = 0; b < discoveryIndex.blockCount; b++) if (!cand.has(b)) skipped.add(b);
        outer: for (const b of skipped) {
          const bound = boundFactsForBlock(discoveryIndex, terms, b, assumptions);
          if (!bound) continue;
          for (const term of terms) {
            const td = discoveryIndex.terms.get(term);
            if (!td) continue;
            for (const ord of td.postings) {
              if (Math.floor(ord / BLOCK_SIZE) !== b) continue;
              const doc = (index.documents as any[])[ord];
              if (!doc) continue;
              const fv = extractFeatures(q, doc, { retrievalScore: 0, relationship: null });
              const prodQ6 = Math.round(Number(scoreFeatures({ ...fv, retrievalScore: 0 }).toFixed(6)) * 1e6);
              boundChecked++;
              if (bound.scoreQ6 < prodQ6) {
                boundViolations++;
                if (!firstViolation) {
                  firstViolation = {
                    ordinal: ord, boundQ6: bound.scoreQ6, prodQ6,
                    bound: { qc: bound.facts[F.QUERY_COVERAGE_MILLI], tc: bound.facts[F.TITLE_COVERAGE_MILLI], pq: bound.facts[F.TITLE_PREFIX_QUALITY_MILLI], bodyLex: bound.facts[F.BODY_LEXICAL_MILLI], lexCov: bound.facts[F.LEXICAL_COVERAGE_MILLI], flags: bound.facts[F.FLAGS], bp: bound.facts[F.BODY_PHRASE_COUNT], occ: bound.facts[F.DIRECT_BODY_OCCURRENCE_COUNT] },
                    prod: { qc: fv.queryCoverage, tc: fv.titleCoverage, pq: fv.titlePrefixQuality, bodyLex: fv.bodyLexicalMatch, lexCov: fv.lexicalConceptCoverage, bp: fv.bodyPhraseCount, occ: fv.directBodyOccurrenceCount },
                  };
                }
              }
              if (boundChecked >= 300) break outer;
            }
          }
        }
      }
      rows.push({
        query, terms, mode: denseRes.mode, failReason: denseRes.failReason ?? null,
        thresholdQ6, matchesApprox: hits.length,
        blocksTotal: discoveryIndex.blockCount,
        candidateBlocks: (denseRes.candidateBlocks as unknown[]).length,
        skippedBlocks: denseRes.skippedBlocks,
        wordsProcessed: denseRes.wordsProcessed,
        entriesEnumerated: denseRes.entriesEnumerated,
        postingsRead: sparseEst.postingsRead,
        dfFraction: Number(dfFraction.toFixed(5)),
        denseMs: Number(denseMs.toFixed(3)), sparseMs: Number(sparseMs.toFixed(3)),
        sparseBlocksTouched: sparseBlocks,
        boundViolations, boundChecked, firstViolation,
      });
    }
    sizes[String(n)] = { buildMs: Number(buildMs.toFixed(1)), indexBytes: discoveryIndex.bytesUsed, rows };
  }
  // Measured crossover: largest dfFraction where sparse was faster, smallest
  // where dense was faster.
  const sparseFaster = crossoverPoints.filter((p) => p.sparseMs < p.denseMs).map((p) => p.dfFraction);
  const denseFaster = crossoverPoints.filter((p) => p.denseMs <= p.sparseMs).map((p) => p.dfFraction);
  const crossover = {
    maxDfSparseFaster: sparseFaster.length ? Math.max(...sparseFaster) : null,
    minDfDenseFaster: denseFaster.length ? Math.min(...denseFaster) : null,
    points: crossoverPoints,
  };
  // 1M extrapolation (stationarity): blocks and words scale by docs; per-word
  // dense cost constant; entries scale by DF.
  const extrapolate1M = rows1m();
  function rows1m(): AnyRec {
    const out: AnyRec = {};
    for (const sizeKey of Object.keys(sizes)) {
      const n = Number(sizeKey);
      const factor = 1_000_000 / n;
      const wordsAt = (docs: number) => Math.ceil(docs / BLOCK_SIZE / 32);
      out[sizeKey] = (sizes[sizeKey].rows as AnyRec[]).map((r) => ({
        query: r.query,
        wordsAt1M: wordsAt(1_000_000) * (r.terms as unknown[]).length,
        denseMsAt1M: Number((r.denseMs * (wordsAt(1_000_000) / Math.max(1, wordsAt(n)))).toFixed(2)),
        sparseMsAt1M: Number((r.sparseMs * factor).toFixed(2)),
        entriesAt1M: Math.round((r.entriesEnumerated as number) * factor),
        postingsAt1M: Math.round((r.postingsRead as number) * factor),
      }));
    }
    return out;
  }
  return { sizes, crossover, extrapolate1M, config: "literal-token block summaries; threshold=top10 primary floor; tls configured -> fail-closed expected" };
}


async function profilePhase5(): Promise<AnyRec> {
  const wk = wasmKernelOrNull();
  const status = wasmKernelStatus();
  const out: AnyRec = { wasmAvailable: wk !== null, abiVersion: status.abiVersion, built: status.built };
  if (!wk) { out.note = "wasm unavailable; TS fallback only"; return out; }
  // --- Builder TS vs WASM at 400k slots, 1% and 20% distinct patterns.
  const rng5 = mulberry5(20261231);
  const mkRow5 = (): number[] => {
    const r = new Array(EVIDENCE_FACT_COUNT).fill(0);
    r[F.QUERY_COVERAGE_MILLI] = Math.floor(rng5() * 10001);
    r[F.TITLE_COVERAGE_MILLI] = Math.floor(rng5() * 10001);
    r[F.BODY_LEXICAL_MILLI] = Math.floor(rng5() * 10001);
    r[F.BODY_PHRASE_COUNT] = Math.floor(rng5() * 6);
    r[F.DIRECT_BODY_OCCURRENCE_COUNT] = Math.floor(rng5() * 3);
    r[F.TITLE_TOKEN_COUNT] = 5;
    r[F.RETRIEVAL_SCORE_MILLI] = Math.floor(rng5() * 10001);
    return r;
  };
  const N5 = 400_000;
  const ords5 = new Int32Array(N5);
  for (let i = 0; i < N5; i++) ords5[i] = i;
  const builderRows: AnyRec[] = [];
  for (const distinct of [4_000, 80_000]) {
    const patterns = Array.from({ length: distinct }, () => mkRow5());
    const facts = new Int32Array(N5 * EVIDENCE_FACT_COUNT);
    for (let i = 0; i < N5; i++) facts.set(patterns[Math.floor(rng5() * distinct)] as number[], i * EVIDENCE_FACT_COUNT);
    const medTs = medianOfSamples(() => { buildQueryGroups(facts, ords5, N5, tsKernel); }, 5, 1);
    const medW = medianOfSamples(() => { buildQueryGroups(facts, ords5, N5, wk); }, 5, 1);
    const tsMs = p50(medTs), wMs = p50(medW);
    builderRows.push({ distinct, distinctPct: distinct / N5, tsMs, wasmMs: wMs, ratio: tsMs / Math.max(1e-9, wMs) });
  }
  out.builder400k = builderRows;
  // --- Bitmap word ops: OR two term bitmaps + popcount, 100k and 1M docs.
  const bitmapRows: AnyRec[] = [];
  for (const docs of [100_000, 1_000_000]) {
    const W = Math.ceil(docs / 32);
    const a = new Uint32Array(W), b = new Uint32Array(W), dst = new Uint32Array(W);
    for (let i = 0; i < W; i++) { a[i] = Math.floor(rng5() * 2 ** 32) >>> 0; b[i] = Math.floor(rng5() * 2 ** 32) >>> 0; }
    const iters = docs <= 100_000 ? 200 : 20;
    const medTs = medianOfSamples(() => {
      for (let k = 0; k < iters; k++) { let pc = 0; for (let i = 0; i < W; i++) { const v = (a[i] as number) | (b[i] as number); dst[i] = v; let x = v; while (x) { pc += x & 1; x >>>= 1; } } if (pc === -1) cons.log(pc); }
    }, 3, 1);
    const dstW = new Uint32Array(b);
    const medW = medianOfSamples(() => {
      for (let k = 0; k < iters; k++) { wk.wordsOrInto!(dstW, 0, a, 0, W); const pc = wk.wordsPopcount!(dstW, 0, W); if (pc === -1) cons.log(pc); }
    }, 3, 1);
    const tsMs = p50(medTs), wMs = p50(medW);
    bitmapRows.push({ docs, words: W, iters, tsMs, wasmMs: wMs, ratio: tsMs / Math.max(1e-9, wMs) });
  }
  out.bitmapOps = bitmapRows;
  // --- Aligned vs literal summary build at 25k real mixed corpus.
  {
    const docs = mixedCorpus(25_000);
    const plugins = [morphology()];
    const t0 = performance.now();
    const live = buildIndex(docs as never, SCHEMA as never, plugins as never);
    const analyzedMs = performance.now() - t0;
    const analyzed = live.documents.map((d, i) => ({
      ordinal: i, titleTokens: d.titleTokens, titleLemmas: d.titleLemmas,
      bodyTokens: d.bodyTokens, bodyLemmas: d.bodyLemmas,
      nonStopTitleCount: d.nonStopTitle.length,
    }));
    const tA = performance.now();
    const alignedIdx = buildAlignedBlockDiscovery(analyzed);
    const alignedMs = performance.now() - tA;
    const tokenize5 = (x: string): string[] => x.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const tL = performance.now();
    const litIdx = buildBlockDiscovery(docs.map((d, i) => ({
      ordinal: i, titleTokens: tokenize5(String(d.title ?? "")), bodyTokens: tokenize5(String(d.body ?? "")), related: false,
    })));
    const litMs = performance.now() - tL;
    out.summaries25k = {
      analyzedBuildMs: analyzedMs,
      aligned: { buildMs: alignedMs, bytesUsed: alignedIdx.bytesUsed, bytesPerDoc: alignedIdx.bytesUsed / 25_000, bytesPerBlock: alignedIdx.bytesUsed / Math.max(1, alignedIdx.blockCount), keyCount: alignedIdx.keyCount, blockCount: alignedIdx.blockCount },
      literal: { buildMs: litMs, bytesUsed: litIdx.bytesUsed, bytesPerDoc: litIdx.bytesUsed / 25_000, bytesPerBlock: litIdx.bytesUsed / Math.max(1, litIdx.blockCount), blockCount: litIdx.blockCount },
    };
  }
  return out;
}

function mulberry5(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}


async function profilePhase6(): Promise<AnyRec> {
  const { scoreFeatures } = await import("../ranking/rank.js");
  const docs = mixedCorpus(25_000);
  const plugins = [morphology(), compileConfiguredConceptPlugin({ configuredConcepts: [{ key: "tls", aliases: [["transport", "layer", "security"]] }, { key: "ide", aliases: [["integrated", "development", "environment"]] }] })];
  const live = buildIndex(docs as never, SCHEMA as never, plugins as never);
  const tA = performance.now();
  const alignedIdx = buildAlignedBlockDiscovery(live.documents.map((d, i) => ({
    ordinal: i, titleTokens: d.titleTokens, titleLemmas: d.titleLemmas,
    bodyTokens: d.bodyTokens, bodyLemmas: d.bodyLemmas,
    summaryTokens: d.summaryTokens, summaryLemmas: d.summaryLemmas,
    nonStopTitleCount: d.nonStopTitle.length,
  })));
  const buildMs = performance.now() - tA;
  const lexicon = [...live.surfaceVocabulary];
  const queries = ["tls", "searh index", "sear ind", "transport layer security", "tls protocol", "search index", "searching indexes", "network", "version 2.0 search", "go search"];
  const rows: AnyRec[] = [];
  for (const q of queries) {
    const aq = analyzeQuery(q, { plugins: plugins as never, lexicon: lexicon as never, prefixLexicon: lexicon as never });
    const signals = signalsFromAnalyzedQuery(aq as never, live.surfaceVocabulary as never);
    const concepts: string[][] = aq.concepts.map((c) => [...c.forms]);
    const prod: number[] = new Array(live.documents.length);
    for (let i = 0; i < live.documents.length; i++) {
      const doc = live.documents[i] as never;
      const fv = extractFeatures(aq as never, doc, { retrievalScore: 0, relationship: null });
      prod[i] = Math.round(Number(scoreFeatures(fv as never).toFixed(6)) * 1e6);
    }
    const sorted = [...prod].sort((a, b) => b - a);
    const threshold = sorted[Math.min(99, sorted.length - 1)] ?? 0;
    let violations = 0, nulls = 0, skippedBlocks = 0;
    const firstViol: AnyRec[] = [];
    const blockBounds: Array<number | null> = [];
    for (let b = 0; b < alignedIdx.blockCount; b++) {
      const bd = boundAlignedFacts(alignedIdx, concepts, concepts.length, b, signals);
      blockBounds.push(bd ? bd.scoreQ6 : null);
      if (bd !== null && bd.scoreQ6 < threshold) skippedBlocks++;
    }
    for (let i = 0; i < live.documents.length; i++) {
      const bd = blockBounds[Math.floor(i / BLOCK_SIZE)] ?? null;
      if (bd === null) nulls++;
      else if (bd < (prod[i] as number)) {
        violations++;
        if (firstViol.length < 2) firstViol.push({ doc: i, bound: bd, prod: prod[i] });
      }
    }
    rows.push({
      query: q, signals, concepts: concepts.length,
      violations, pairs: live.documents.length, nullBoundDocs: nulls,
      thresholdRank100: threshold,
      skippedBlocks, totalBlocks: alignedIdx.blockCount,
      skipRate: alignedIdx.blockCount ? skippedBlocks / alignedIdx.blockCount : 0,
      firstViolations: firstViol,
    });
  }
  return { docs: 25_000, alignedBytes: alignedIdx.bytesUsed, alignedBuildMs: buildMs, blockCount: alignedIdx.blockCount, rows };
}

export async function runProfile(): Promise<AnyRec> {
  const iterations = Number(argVal("iterations", "15"));
  const sizes = argVal("sizes", "5000,25000").split(",").map(Number).filter(Boolean);
  const report: AnyRec = {
    node: proc?.argv[0] ?? "unknown",
    selftest: hasFlag("phase3-only") || hasFlag("phase5-only") || hasFlag("phase6-only") ? undefined : runSelfTest(),
    sizes: {},
  };
  if (hasFlag("phase3-only")) {
    report.phase3 = await profilePhase3();
    return report;
  }
  if (hasFlag("phase4-only")) {
    report.phase4 = await profilePhase4();
    return report;
  }
  if (hasFlag("phase5-only")) {
    report.phase5 = await profilePhase5();
    return report;
  }
  if (hasFlag("phase6-only")) {
    report.phase6 = await profilePhase6();
    return report;
  }
  if (!hasFlag("synthetic-only")) {
    for (const n of sizes) report.sizes[n] = await profileSize(n, iterations);
  }
  if (!hasFlag("engine-only")) {
    report.synthetic = syntheticCeiling();
    report.phase2 = profilePhase2();
    report.phase3 = await profilePhase3();
  }
  return report;
}

if (proc && proc.argv.some((a) => a.includes("profile")) && !proc.argv.includes("--selftest")) {
  runProfile().then((r) => cons.log(JSON.stringify(r, null, 2))).catch((e) => { cons.error(e); throw e; });
} else if (proc && proc.argv.includes("--selftest")) {
  cons.log(JSON.stringify({ selftest: runSelfTest() }, null, 2));
}
