# Baseline benchmark harness (Workstream A)

Portable, isolated-process benchmark harness for the Software.Land Search
100x project. Built on `scripts/prod-search-bench.mjs` methodology
(deterministic seed `0x60d6e7ed` lineage, public `SearchEngine` API,
limit 10 / relatedLimit 5, interleaved warmups and repeats) and extended
with: larger/higher-cardinality corpora, DF-classified queries, sync /
async / Worker modes, build vs hydration timing, artifact size,
per-query work counters, memory stages, and explicit failure recording.

This harness measures the current checkout. It never modifies `src/**`.
It is not a CI latency gate.

## Files

| file | role |
| --- | --- |
| `corpus.mjs` | deterministic prefix-stable corpus (specials + settings + long articles + linked articles), query set, relationship authoring, surface-token DF stats |
| `bench-lib.mjs` | percentiles, memory snapshots, meta extraction, result identity keys |
| `run-size.mjs` | isolated child: one size, one dist checkout, writes one JSON (error record + exit 3 on failure) |
| `run-all.mjs` | parent: spawns children sequentially (ascending size), aggregates JSON, records OOM/timeout/crash explicitly |
| `worker-entry.mjs` | `node:worker_threads` entry bridging `parentPort` to the public WorkerRuntime |
| `compare.mjs` | baseline-vs-candidate p50 speedups + identity check from two run-all JSONs |

## Quick start

Requires a built checkout (`npm ci && npm run build`), then:

```bash
# smoke (fast)
node --expose-gc scripts/perf/run-size.mjs --size 2000 --out /tmp/perf-smoke.json

# full baseline, two runs, sizes ascending; worker-threads capped at 100k
node --expose-gc scripts/perf/run-all.mjs \
  --sizes 25000,100000,250000,500000,1000000 --runs 2 \
  --out scripts/perf/results/baseline.json
```

Notes:

- Run with `--expose-gc` so retained-heap snapshots are meaningful
  (same convention as `benchmarks/memory/`). The flag is recorded in
  every output.
- `--dist-root DIR` points the harness at another checkout's `dist/`
  (baseline comparisons). Default: this repo's `dist/`.
- Budgets adapt by size unless `--warmup/--iterations` are passed:
  <=25k: 2+7, <=100k: 2+5, <=250k: 1+3, <=500k: 1+3, above: 1+2.
  Per-query sample counts are recorded; at large sizes p95/p99 rest on
  few samples (near-max) and the report treats them accordingly.
  Always reported as `budget` + per-query `stats.n`.
- `--queries prod7` restricts to the seven `prod-search-bench.mjs`
  queries; default `all` runs the full 28-query set.
- `--modes sync,async,worker-loopback,worker-threads` (default all;
  worker-threads auto-skipped above `--worker-threads-max`, default
  100000, with the reason recorded).
- Failed/timed-out sizes appear as `status: "failed"` entries with the
  child stderr tail. Nothing is extrapolated to unmeasured sizes.

## What is measured

Per size: corpus generation time, DF pass time, authored-relevance
compile time, lexical artifact compile time + artifact bytes (+/doc),
engine index/hydration time with artifact, no-artifact compile-at-index
time (probe, <=100k by default), memory stages (RSS / heapUsed /
heapTotal / external / ArrayBuffers, post-GC retained), peak RSS during
queries.

Per query per mode: warmup + timed samples summarized as
min/p50/p95/p99/mean/max, top result id/score, result count, and the
meta work counters (matches, distinct docs examined, materialized,
fully evaluated, bound-rejected, posting entries visited/decoded/
skipped, posting blocks total/decoded/classified/skipped-unread,
signatures discovered, representatives retained, FeatureVectors
constructed by lane, packed ranking-evidence + fallback reason,
pruning/stage3A fallback reasons, relationship expanded/related counts
and phase timings). Sync/async `search()` exposes primary results only;
related rows are taken from meta counts (worker payloads include the
related array). Worker meta is the protocol subset (+ retrieval
diagnostics when `_includeRetrievalDiagnostics` is set by the harness).

DF classes are computed from the corpus with the harness surface
tokenizer (rarest query term): rare <0.1%, medium <2%, common <=20%,
extremely-common >20% of N. Engine `matchCount` is reported alongside.

There is no WebAssembly in this package (pure TypeScript compiled to
JS); the harness records `wasm: false` rather than inventing a split.
