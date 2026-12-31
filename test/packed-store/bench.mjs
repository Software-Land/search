/**
 * Before/after measurements for packed positional postings and the streaming
 * fingerprint. "Before" is reproduced in-process: the historical
 * serialize-then-hash fingerprint (embedded reference) and the retained-Map
 * `buildPositionalIndex`. "After" is the current `dist/` implementation.
 *
 * Run one size per process (corpora plus both representations exceed default
 * heap growth heuristics when accumulated):
 *   node --expose-gc --max-old-space-size=6144 test/packed-store/bench.mjs 25000
 *   node --expose-gc --max-old-space-size=6144 test/packed-store/bench.mjs 100000
 */
import { generateArticle, generateSettings } from "../../benchmarks/memory/lib/generate.mjs";
import { stableFingerprint } from "../../dist/stableHash.js";
import { buildPositionalIndex } from "../../dist/indexing/positionalIndex.js";
import { buildPackedPositionalFromDocuments, packedBytesPerEntry } from "../../dist/indexing/packedPositional.js";
import { buildIndex } from "../../dist/indexing/indexDocuments.js";
import { compileLexicalIndex } from "../../dist/indexing/lexicalIndex.js";

const SCHEMA = {
  title: { type: "text", role: "title" },
  summary: { type: "text", role: "summary" },
  body: { type: "text", role: "body" },
};
const SEED = 0x60d6e7ed;

function referenceCanonical(value, seen = new Set()) {
  if (value == null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value !== "object") return "null";
  if (seen.has(value)) throw new TypeError("Cannot fingerprint a cyclic value");
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((item) => referenceCanonical(item, seen)).join(",")}]`;
    const fields = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      fields.push(`${JSON.stringify(key)}:${referenceCanonical(item, seen)}`);
    }
    return `{${fields.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function referenceFingerprint(value) {
  const text = typeof value === "string" ? value : referenceCanonical(value);
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
    b = ((b << 13) | (b >>> 19)) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

function mixedCorpus(n) {
  const settingsN = Math.floor(n * 0.3);
  return [
    ...generateSettings(settingsN, SEED ^ 0x11),
    ...generateArticle(n - settingsN, { bodyTokens: 40, seed: SEED ^ 0x22, diverse: false }),
  ];
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function gc() {
  if (global.gc) global.gc();
}

function timed(fn, reps) {
  const times = [];
  let out;
  for (let i = 0; i < reps; i++) {
    const start = performance.now();
    out = fn();
    times.push(performance.now() - start);
  }
  return { ms: median(times), out };
}

function offHeapBytes() {
  const usage = process.memoryUsage();
  return usage.external + (usage.arrayBuffers || 0);
}

function measureBuild(label, build) {
  gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const externalBefore = offHeapBytes();
  const start = performance.now();
  const built = build();
  const buildMs = performance.now() - start;
  const heapAfterBuild = process.memoryUsage().heapUsed;
  const externalAfterBuild = offHeapBytes();
  gc();
  const heapRetained = process.memoryUsage().heapUsed;
  const externalRetained = offHeapBytes();
  const result = {
    label,
    buildMs: Number(buildMs.toFixed(1)),
    // Heap-only deltas miss ArrayBuffer backing stores (off-heap "external"),
    // so both are reported; packed retained cost is the external delta.
    buildPeakApproxMB: Number(((heapAfterBuild - heapBefore) / 1048576).toFixed(2)),
    buildExternalMB: Number(((externalAfterBuild - externalBefore) / 1048576).toFixed(2)),
    retainedDeltaMB: Number(((heapRetained - heapBefore) / 1048576).toFixed(2)),
    retainedExternalMB: Number(((externalRetained - externalBefore) / 1048576).toFixed(2)),
    built,
  };
  return result;
}

for (const sizeArg of (process.argv[2] || "25000").split(",")) {
  const n = Number(sizeArg);
  const docs = mixedCorpus(n);
  const index = buildIndex(docs, SCHEMA, []);
  const analyzed = index.documents;

  const artifact = compileLexicalIndex(docs, { schema: SCHEMA, plugins: [] });
  const fpObject = { compatibility: artifact.compatibility, corpus: artifact.corpus, data: artifact.data };
  const reps = n >= 100000 ? 3 : 5;
  const beforeFp = timed(() => referenceFingerprint(fpObject), reps);
  const afterFp = timed(() => stableFingerprint(fpObject), reps);
  if (beforeFp.out !== afterFp.out) throw new Error(`fingerprint mismatch at ${n}`);

  const legacy = measureBuild("legacy-map", () => buildPositionalIndex(analyzed));
  let legacyEntries = 0;
  let legacyPositions = 0;
  for (const field of ["title", "summary", "body"]) {
    for (const postings of legacy.built.fields[field].terms.values()) {
      for (const row of postings.byDoc.values()) {
        legacyEntries += 1;
        legacyPositions += row.length;
      }
    }
  }
  const legacyRetainedBytes = legacy.retainedDeltaMB * 1048576;

  const packed = measureBuild("packed", () => buildPackedPositionalFromDocuments(analyzed));
  if (packed.built.entryCount !== legacyEntries || packed.built.positionCount !== legacyPositions) {
    throw new Error(`entry/position mismatch at ${n}: packed ${packed.built.entryCount}/${packed.built.positionCount} legacy ${legacyEntries}/${legacyPositions}`);
  }

  console.log(
    JSON.stringify(
      {
        n,
        node: process.version,
        fingerprint: {
          equal: true,
          beforeMs: Number(beforeFp.ms.toFixed(2)),
          afterMs: Number(afterFp.ms.toFixed(2)),
          speedup: Number((beforeFp.ms / afterFp.ms).toFixed(2)),
        },
        positional: {
          entries: legacyEntries,
          positions: legacyPositions,
          legacy: {
            buildMs: legacy.buildMs,
            buildPeakApproxMB: legacy.buildPeakApproxMB,
            retainedMB: legacy.retainedDeltaMB,
            retainedExternalMB: legacy.retainedExternalMB,
            approxBytesPerEntry: legacyEntries ? Math.round(legacyRetainedBytes / legacyEntries) : 0,
          },
          packed: {
            buildMs: packed.buildMs,
            buildPeakApproxMB: packed.buildPeakApproxMB,
            buildExternalMB: packed.buildExternalMB,
            retainedMB: packed.retainedDeltaMB,
            retainedExternalMB: packed.retainedExternalMB,
            bufferBytes: packed.built.byteLength,
            // Buffer-only B/entry at THIS bench corpus shape (350 terms,
            // mean df ~2300, ~1.27 positions/entry) — not a universal
            // retained-memory figure. At df=1 the same buffer is 16 B/entry
            // and true retained heap is ~98 B/entry vs ~317 legacy
            // (independent review measurement). Quote with df context.
            bytesPerEntry: Number(packedBytesPerEntry(packed.built).toFixed(2)),
          },
        },
      },
      null,
      2
    )
  );
}
