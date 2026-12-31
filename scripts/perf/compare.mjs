#!/usr/bin/env node
/**
 * Compare two run-all.mjs outputs (baseline vs candidate dist checkout),
 * same harness, same machine: per-size/per-query p50 speedups for one
 * mode. Identity mismatches are flagged, never hidden; sizes with no
 * successful report on either side are reported under `missing`
 * (usually crash/timeout/OOM) instead of being dropped.
 *
 *   node scripts/perf/compare.mjs --baseline v064.json --candidate main.json --mode sync
 */
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string" },
    mode: { type: "string", default: "sync" },
  },
  strict: true,
});

function load(file) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const bySize = new Map();
  const failedBySize = new Map();
  const incompleteBySize = new Map();
  for (const entry of doc.entries || []) {
    const size = entry.size;
    const usable = (entry.status === "ok" || entry.status === "incomplete")
      && entry.report && !entry.report.error;
    if (!usable) {
      failedBySize.set(size, (failedBySize.get(size) || 0) + 1);
      continue;
    }
    if (!bySize.has(size)) bySize.set(size, []);
    bySize.get(size).push(entry.report);
    if (entry.status === "incomplete") {
      incompleteBySize.set(size, (incompleteBySize.get(size) || 0) + 1);
    }
  }
  return { doc, bySize, failedBySize, incompleteBySize };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

const base = load(values.baseline);
const cand = load(values.candidate);
const mode = values.mode;
const out = { mode, baselineGitSha: base.doc.gitSha, candidateGitSha: cand.doc.gitSha, sizes: {} };

const allSizes = [...new Set([
  ...base.bySize.keys(), ...cand.bySize.keys(),
  ...base.failedBySize.keys(), ...cand.failedBySize.keys(),
])].sort((a, b) => a - b);
for (const size of allSizes) {
  const baseReports = base.bySize.get(size) || [];
  const candReports = cand.bySize.get(size) || [];
  if (!baseReports.length || !candReports.length) {
    // A missing side usually means crash/timeout/OOM at this size — surface
    // it instead of silently dropping the size from the comparison.
    out.sizes[size] = {
      geometricMeanP50: null,
      rows: [],
      missing: {
        baseline: baseReports.length === 0,
        candidate: candReports.length === 0,
        baselineFailedRuns: base.failedBySize.get(size) || 0,
        candidateFailedRuns: cand.failedBySize.get(size) || 0,
      },
    };
    continue;
  }
  const queryIds = Object.keys(baseReports[0].modes[mode]?.queries || {});
  const rows = [];
  for (const qid of queryIds) {
    const bP50 = median(baseReports.map((r) => r.modes[mode]?.queries[qid]?.stats?.p50Ms).filter((v) => v != null));
    const cP50 = median(candReports.map((r) => r.modes[mode]?.queries[qid]?.stats?.p50Ms).filter((v) => v != null));
    const bKey = baseReports[0].modes[mode]?.queries[qid]?.result?.key;
    const cKey = candReports[0].modes[mode]?.queries[qid]?.result?.key;
    rows.push({
      query: qid,
      baselineP50Ms: bP50,
      candidateP50Ms: cP50,
      speedupP50: bP50 != null && cP50 ? Number((bP50 / cP50).toFixed(3)) : null,
      identity: bKey === cKey,
    });
  }
  const valid = rows.filter((r) => r.speedupP50 && r.speedupP50 > 0);
  const geo = valid.length
    ? Number(Math.exp(valid.reduce((s, r) => s + Math.log(r.speedupP50), 0) / valid.length).toFixed(3))
    : null;
  out.sizes[size] = {
    geometricMeanP50: geo,
    rows,
    incompleteRuns: {
      baseline: base.incompleteBySize.get(size) || 0,
      candidate: cand.incompleteBySize.get(size) || 0,
    },
  };
}

process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
