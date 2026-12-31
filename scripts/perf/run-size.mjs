#!/usr/bin/env node
/**
 * Isolated single-size benchmark child. One process = one corpus size =
 * one dist checkout, so peak/retained memory and OOM failures are
 * attributable and never contaminate neighbouring sizes. The parent
 * (run-all.mjs) spawns this per (size, run) and aggregates the JSON
 * written to --out. On failure the child still writes a JSON error
 * record (with the phase it died in) and exits non-zero.
 *
 *   node --expose-gc scripts/perf/run-size.mjs --size 100000 --out /tmp/r100k.json
 *
 * Primary configuration mirrors scripts/prod-search-bench.mjs:
 * default indexed retrieval (compiled lexical artifact supplied),
 * default hybrid relationship strategy (omitted = package default),
 * limit 10, relatedLimit 5, morphology() + authored relevance plugins.
 *
 * Modes: sync (search), async (searchAsync), worker-loopback (public
 * browser client over the in-process loopback transport: protocol
 * overhead only, no clone/thread hop), worker-threads (public browser
 * client over a real node:worker_threads Worker: structured clone of
 * the init payload included in init wall time, reported separately).
 */
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { writeFileSync, renameSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  CORPUS_GENERATOR_VERSION,
  DEFAULT_SEED,
  QUERIES,
  PROD7_QUERY_IDS,
  CONFIGURED_CONCEPTS,
  buildRelationshipMap,
  generateCorpus,
  computeDfStats,
  classifyDf,
  queryDfClass,
} from "./corpus.mjs";
import { summarizeSamples, snapMemory, extractMeta, resultSummary } from "./bench-lib.mjs";

const SCHEMA = {
  title: { type: "text", role: "title" },
  body: { type: "text", role: "body" },
};
const SEARCH_OPTS = { limit: 10, relatedLimit: 5 };

let phase = "startup";

function log(...args) {
  process.stderr.write(`[run-size ${phase}] ${args.join(" ")}\n`);
}

function defaultBudget(size) {
  // Sample counts are reported per query in the output; large sizes trade
  // iterations for feasibility (p95/p99 from few samples = near-max, and
  // the report says so). Multiple runs pool evidence at small sizes.
  if (size <= 25000) return { warmup: 2, iterations: 7 };
  if (size <= 100000) return { warmup: 2, iterations: 5 };
  if (size <= 250000) return { warmup: 1, iterations: 3 };
  if (size <= 500000) return { warmup: 1, iterations: 3 };
  return { warmup: 1, iterations: 2 };
}

function hashKey(key) {
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

async function main() {
  const { values } = parseArgs({
    options: {
      size: { type: "string" },
      out: { type: "string" },
      seed: { type: "string", default: String(DEFAULT_SEED) },
      warmup: { type: "string" },
      iterations: { type: "string" },
      modes: { type: "string", default: "sync,async,worker-loopback,worker-threads" },
      "worker-threads-max": { type: "string", default: "100000" },
      queries: { type: "string", default: "all" },
      "dist-root": { type: "string" },
      "artifact-probe-max": { type: "string", default: "100000" },
    },
    strict: true,
  });
  const size = Number(values.size);
  const outPath = values.out;
  if (!Number.isInteger(size) || size <= 0 || !outPath) {
    throw new Error("--size (positive int) and --out are required");
  }
  // Remove any previous run's report up front: the failure handler's
  // keep-existing check can then only ever see this run's own writes.
  try { rmSync(outPath, { force: true }); } catch { /* best effort */ }
  const seed = Number(values.seed) >>> 0;
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const distRoot = values["dist-root"]
    ? path.resolve(values["dist-root"])
    : path.resolve(scriptDir, "../../dist");
  const budget = defaultBudget(size);
  const warmup = values.warmup !== undefined ? Math.max(0, Number(values.warmup) || 0) : budget.warmup;
  const iterations = values.iterations !== undefined ? Math.max(1, Number(values.iterations) || 1) : budget.iterations;
  const workerThreadsMax = Number(values["worker-threads-max"]);
  const artifactProbeMax = Number(values["artifact-probe-max"]);
  let modes = values.modes.split(",").map((s) => s.trim()).filter(Boolean);
  const modesSkipped = [];
  if (modes.includes("worker-threads") && size > workerThreadsMax) {
    modes = modes.filter((m) => m !== "worker-threads");
    modesSkipped.push({
      mode: "worker-threads",
      reason: `size ${size} > --worker-threads-max ${workerThreadsMax} (init-payload clone cost); worker-loopback still measured`,
    });
  }
  const queries = values.queries === "prod7"
    ? QUERIES.filter((q) => PROD7_QUERY_IDS.includes(q.id))
    : QUERIES;

  const distUrl = (rel) => pathToFileURL(path.join(distRoot, rel)).href;
  phase = "import-dist";
  const api = await import(distUrl("index.js"));
  const { compileLexicalIndex } = await import(distUrl("indexing/lexicalIndex.js"));
  const browserApi = modes.some((m) => m.startsWith("worker"))
    ? await import(distUrl("browser/index.js"))
    : null;
  const { SearchEngine, morphology, compileAuthoredRelevance, DEFAULT_RELATIONSHIP_STRATEGY } = api;

  const memoryStages = [];
  const snap = (label, opts) => {
    const s = snapMemory(label, opts);
    memoryStages.push(s);
    return s;
  };
  snap("start");

  phase = "generate-corpus";
  const tGen = performance.now();
  const documents = generateCorpus(size, seed);
  const genMs = performance.now() - tGen;
  snap("after-corpus-gc", { gc: true });
  log(`generated ${documents.length} docs in ${genMs.toFixed(0)} ms`);

  phase = "compute-df";
  const tDf = performance.now();
  const dfStats = computeDfStats(documents, queries);
  const dfMs = performance.now() - tDf;
  snap("after-df-gc", { gc: true });
  log(`df pass ${dfMs.toFixed(0)} ms types=${dfStats.distinctTypes} tokens=${dfStats.totalTokens}`);

  phase = "compile-authored";
  const tAuthored = performance.now();
  let relationshipMap = buildRelationshipMap(size);
  const relationshipMapEntryCount = Object.keys(relationshipMap).length;
  let authored = compileAuthoredRelevance({
    configuredConcepts: CONFIGURED_CONCEPTS,
    relationshipMap,
    documents,
  });
  const authoredCompileMs = performance.now() - tAuthored;
  const plugins = [morphology(), ...(authored.plugins || [])];

  phase = "compile-lexical-artifact";
  const tArtifact = performance.now();
  let lexicalIndex = compileLexicalIndex(documents, { schema: SCHEMA, plugins });
  const artifactCompileMs = performance.now() - tArtifact;
  let artifactBytes = null;
  {
    const json = JSON.stringify(lexicalIndex);
    artifactBytes = Buffer.byteLength(json);
  }
  snap("after-artifact-compile-gc", { gc: true });
  log(`artifact ${artifactBytes} bytes (${(artifactBytes / size).toFixed(1)}/doc) compile ${artifactCompileMs.toFixed(0)} ms`);

  phase = "create-engine-and-index";
  let engine = SearchEngine.create({
    schema: SCHEMA,
    plugins,
    lexicalIndex,
    documentRelationships: authored.documentRelationships ?? null,
    retriever: "indexed",
    // relationshipStrategy omitted on purpose: package default (hybrid).
  });
  const tIndex = performance.now();
  const indexInfo = await engine.index(documents);
  const indexHydrationMs = performance.now() - tIndex;
  snap("after-index-post-gc", { gc: true });
  log(`index(hydration) ${indexHydrationMs.toFixed(0)} ms info=${JSON.stringify(indexInfo)}`);

  // ---- mode runners -------------------------------------------------
  let peakRssMb = 0;
  const notePeak = () => {
    const rss = process.memoryUsage().rss / 1048576;
    if (rss > peakRssMb) peakRssMb = rss;
  };

  async function benchQueries(runQuery, label) {
    const perQuery = {};
    for (const q of queries) {
      phase = `bench:${label}:${q.id}`;
      for (let i = 0; i < warmup; i++) await runQuery(q.text);
      const samples = [];
      let last = null;
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        last = await runQuery(q.text);
        samples.push(performance.now() - t0);
        notePeak();
      }
      const stats = summarizeSamples(samples);
      perQuery[q.id] = {
        text: q.text,
        kind: q.kind,
        dfClass: queryDfClass(dfStats.perQuery[q.id], size),
        stats,
        meta: extractMeta(last?.meta),
        result: resultSummary(last?.results, last?.related),
      };
      log(`${label} ${q.id} p50=${stats.p50Ms}ms metaMatch=${perQuery[q.id].meta.matchCount}`);
    }
    return perQuery;
  }

  const modesOut = {};

  if (modes.includes("sync")) {
    phase = "mode:sync";
    modesOut.sync = {
      initMs: null,
      queries: await benchQueries(async (text) => {
        const results = engine.search(text, SEARCH_OPTS);
        return { results, related: [], meta: engine.lastSearchMeta };
      }, "sync"),
    };
  }

  if (modes.includes("async")) {
    phase = "mode:async";
    modesOut.async = {
      initMs: null,
      queries: await benchQueries(async (text) => {
        const results = await engine.searchAsync(text, SEARCH_OPTS);
        return { results, related: [], meta: engine.lastSearchMeta };
      }, "async"),
    };
  }

  function makeWorkerClient(workerLike) {
    let pending = null;
    const client = browserApi.createSearchClient({
      worker: workerLike,
      onResult: ({ result }) => { pending?.(result); },
      onError: ({ error }) => { pending?.({ results: [], related: [], meta: null, __error: String(error?.message || error) }); },
    });
    return {
      client,
      async init(payload) {
        const t0 = performance.now();
        const ready = await client.init(payload);
        return { initWallMs: performance.now() - t0, ready };
      },
      async search(text) {
        const result = await new Promise((resolve) => {
          pending = resolve;
          client.setQuery(text, SEARCH_OPTS);
        });
        pending = null;
        if (result?.__error) throw new Error(`worker search failed: ${result.__error}`);
        return { results: result.results, related: result.related, meta: result.meta };
      },
      terminate() { try { client.terminate(); } catch { /* already disposed */ } },
    };
  }

  const workerInitPayload = () => ({
    documents,
    schema: SCHEMA,
    lexicalIndex,
    configuredConcepts: CONFIGURED_CONCEPTS,
    relationshipMap,
    retriever: "indexed",
    _includeRetrievalDiagnostics: true,
  });

  if (modes.includes("worker-loopback")) {
    phase = "mode:worker-loopback-init";
    const runtime = browserApi.createWorkerRuntime({
      SearchEngine,
      english: morphology,
      compileAuthoredRelevance,
    });
    const wc = makeWorkerClient(browserApi.createLoopbackTransport(runtime));
    const { initWallMs, ready } = await wc.init(workerInitPayload());
    modesOut["worker-loopback"] = {
      initWallMs: Number(initWallMs.toFixed(1)),
      workerIndexBuildMs: ready?.payload?.indexBuildMs ?? ready?.indexBuildMs ?? null,
      workerDocumentCount: ready?.payload?.documentCount ?? ready?.documentCount ?? null,
      note: "same-process loopback transport: protocol overhead only, no structured clone, no thread hop",
      queries: await benchQueries((t) => wc.search(t), "worker-loopback"),
    };
    wc.terminate();
  }

  if (modes.includes("worker-threads")) {
    phase = "mode:worker-threads-init";
    const worker = new Worker(new URL("./worker-entry.mjs", import.meta.url), {
      type: "module",
      workerData: { distRoot },
    });
    const adapter = {
      postMessage: (m) => worker.postMessage(m),
      addEventListener: (type, fn) => {
        if (type === "message") worker.on("message", (data) => fn({ data }));
      },
      terminate: () => worker.terminate(),
    };
    const wc = makeWorkerClient(adapter);
    const { initWallMs, ready } = await wc.init(workerInitPayload());
    let threadUsage = null;
    try { threadUsage = worker.resourceUsage(); } catch { threadUsage = null; }
    modesOut["worker-threads"] = {
      initWallMs: Number(initWallMs.toFixed(1)),
      workerIndexBuildMs: ready?.payload?.indexBuildMs ?? ready?.indexBuildMs ?? null,
      workerDocumentCount: ready?.payload?.documentCount ?? ready?.documentCount ?? null,
      threadResourceUsageAtInit: threadUsage,
      note: "real node:worker_threads Worker; initWallMs includes structured clone of documents+artifact",
      queries: await benchQueries((t) => wc.search(t), "worker-threads"),
    };
    try { threadUsage = worker.resourceUsage(); } catch { /* keep init snapshot */ }
    modesOut["worker-threads"].threadResourceUsageAfterQueries = threadUsage;
    wc.terminate();
    await worker.terminate().catch(() => {});
  }

  // Cross-mode identity on public results (id/order/score/class/rel-source).
  // Computed before the probe so the interim report below is complete.
  phase = "identity";
  const identity = {};
  for (const q of queries) {
    const keys = {};
    for (const [mode, data] of Object.entries(modesOut)) {
      const key = data.queries[q.id]?.result?.key;
      keys[mode] = key ? hashKey(key) : null;
      if (mode === "sync") keys._syncKey = key;
    }
    const uniq = new Set(Object.values(keys).filter((v) => v && !String(v).startsWith("{")));
    const hashes = new Set(Object.entries(keys).filter(([k]) => !k.startsWith("_")).map(([, v]) => v));
    identity[q.id] = { matchAllModes: hashes.size === 1, keyHashes: keys, distinctHashes: [...uniq] };
  }

  const probeRelationships = authored.documentRelationships ?? null;
  let probeEngine = null;

  // Retained snapshot with the primary engine still alive: release the
  // caller's references (artifact envelope, authored state, documents
  // array) so this measures engine state retained after the caller
  // drops its inputs. Before the interim write so even an
  // interim-only report carries the retained stage.
  lexicalIndex = null;
  authored = null;
  documents.length = 0;
  snap("retained-after-drop-post-gc", { gc: true });

  // Persist primary measurements BEFORE the best-effort probe: a fatal
  // probe failure (heap abort, SIGKILL) then leaves a complete interim
  // report on disk instead of discarding finished measurements. The
  // final write below rewrites it with the probe result; run-all
  // marks probe-pending reports "incomplete", not "ok".
  try {
    await writeReport({ pending: true, note: "interim report written before no-artifact probe; rewritten on completion" });
  } catch (interimErr) {
    log(`interim report failed (final write will retry): ${interimErr?.message || interimErr}`);
  }

  // Secondary probe: compile-at-index (no supplied artifact) build time
  // on a freshly generated corpus with fresh plugin instances, so the
  // measured build is cold (the primary run above already exercised
  // its own document/plugin objects). The primary engine is released
  // first to give the probe heap headroom.
  phase = "no-artifact-probe";
  let noArtifactProbe = null;
  if (size <= artifactProbeMax) {
    try {
      // Best-effort secondary probe: a failure here must never discard the
      // primary measurements above. GC first so leftover state from the
      // query modes does not inflate the probe's peak pressure.
      if (typeof globalThis.gc === "function") { globalThis.gc(); globalThis.gc(); }
      engine = null;
      const probeDocuments = generateCorpus(size, seed);
      const probeAuthored = compileAuthoredRelevance({
        configuredConcepts: CONFIGURED_CONCEPTS,
        relationshipMap,
        documents: probeDocuments,
      });
      const probePlugins = [morphology(), ...(probeAuthored.plugins || [])];
      probeEngine = SearchEngine.create({
        schema: SCHEMA,
        plugins: probePlugins,
        documentRelationships: probeRelationships,
        retriever: "indexed",
      });
      const t0 = performance.now();
      const info = await probeEngine.index(probeDocuments);
      noArtifactProbe = { indexMs: Number((performance.now() - t0).toFixed(1)), indexInfo: info };
      log(`no-artifact index ${noArtifactProbe.indexMs} ms`);
    } catch (probeErr) {
      noArtifactProbe = { error: String(probeErr?.message || probeErr) };
      log(`no-artifact probe failed (primary measurements retained): ${noArtifactProbe.error}`);
    }
  } else {
    noArtifactProbe = { skipped: true, reason: `size ${size} > --artifact-probe-max ${artifactProbeMax}` };
  }
  relationshipMap = null;
  probeEngine = null;

  // writeReport is a hoisted function declaration (defined below); the
  // interim call above already persisted modes/identity/build data.
  async function writeReport(noArtifactProbe) {
    phase = "write-report";
    const report = {
    harness: "scripts/perf/run-size v1",
    size,
    seed,
    corpusGeneratorVersion: CORPUS_GENERATOR_VERSION,
    distRoot,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpuModel: (await import("node:os")).cpus()[0]?.model ?? null,
    cpuCount: (await import("node:os")).cpus().length,
    totalMemMb: Math.round((await import("node:os")).totalmem() / 1048576),
    exposeGc: typeof globalThis.gc === "function",
    nodeExecArgv: process.execArgv,
    defaultRelationshipStrategy: DEFAULT_RELATIONSHIP_STRATEGY,
    wasm: false,
    wasmNote: "no WebAssembly in this package (pure TS compiled to JS in dist/); WASM-vs-TS is not applicable",
    budget: { warmup, iterations, modes, modesSkipped, querySet: values.queries, searchOpts: SEARCH_OPTS },
    corpus: {
      docs: dfStats.docs,
      distinctTypes: dfStats.distinctTypes,
      totalTokens: dfStats.totalTokens,
      titleTokens: dfStats.titleTokens,
      bodyTokens: dfStats.bodyTokens,
      meanBodyTokens: Number(dfStats.meanBodyTokens.toFixed(1)),
      genMs: Number(genMs.toFixed(1)),
      dfMs: Number(dfMs.toFixed(1)),
    },
    df: {
      note: "surface-token DF over title+body under harness tokenizer (lowercase alnum split); classes: rare <0.1%, medium <2%, common <=20%, extremely-common >20% of N (rarest query term)",
      byTerm: dfStats.dfByTerm,
      perQuery: Object.fromEntries(Object.entries(dfStats.perQuery).map(([id, q]) => [
        id,
        { ...q, class: queryDfClass(q, size), rarestDf: q.terms.length ? Math.min(...q.terms.map((t) => t.df)) : null },
      ])),
    },
    build: {
      authoredCompileMs: Number(authoredCompileMs.toFixed(1)),
      relationshipMapEntries: relationshipMapEntryCount,
      artifactCompileMs: Number(artifactCompileMs.toFixed(1)),
      artifactBytes,
      artifactBytesPerDoc: Number((artifactBytes / size).toFixed(1)),
      indexHydrationMs: Number(indexHydrationMs.toFixed(1)),
      indexInfo,
      noArtifactProbe,
    },
    memoryStages,
    peakRssMbDuringQueries: Number(peakRssMb.toFixed(1)),
    modes: modesOut,
    identity,
    };
    const tmpPath = `${outPath}.tmp-${process.pid}`;
    writeFileSync(tmpPath, JSON.stringify(report, null, 2));
    renameSync(tmpPath, outPath);
  }
  await writeReport(noArtifactProbe);
  log(`wrote ${outPath}`);
}

main().catch((err) => {
  const message = err && err.stack ? err.stack : String(err);
  process.stderr.write(`[run-size FAILED phase=${phase}] ${message}\n`);
  // Best-effort error record; argv --out may itself be the problem.
  try {
    const outIdx = process.argv.indexOf("--out");
    const outArg = process.argv.find((a) => a.startsWith("--out="))?.slice(6)
      || (outIdx >= 0 ? process.argv[outIdx + 1] : undefined);
    // Never clobber a usable interim/final report with the error record.
    let keepExisting = false;
    if (outArg) {
      try {
        const existing = JSON.parse(readFileSync(outArg, "utf8"));
        keepExisting = Boolean(existing && !existing.error && existing.modes);
      } catch { keepExisting = false; }
    }
    if (outArg && !keepExisting) {
      writeFileSync(outArg, JSON.stringify({
        harness: "scripts/perf/run-size v1",
        error: { phase, message: String(err?.message || err), stack: message },
        node: process.version,
        exposeGc: typeof globalThis.gc === "function",
      }, null, 2));
    }
  } catch { /* nothing else to do */ }
  process.exit(3);
});
