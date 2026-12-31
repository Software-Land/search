#!/usr/bin/env node
/**
 * Compare two run-all.mjs outputs (baseline vs candidate dist checkout),
 * same harness, same machine: per-size/per-query p50 speedups for one
 * mode. Identity mismatches are flagged, never hidden.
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
  for (const entry of doc.entries || []) {
    if (entry.status !== "ok" || !entry.report) continue;
    const size = entry.size;
    if (!bySize.has(size)) bySize.set(size, []);
    bySize.get(size).push(entry.report);
  }
  return { doc, bySize };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

const base = load(values.baseline);
const cand = load(values.candidate);
const mode = values.mode;
const out = { mode, baselineGitSha: base.doc.gitSha, candidateGitSha: cand.doc.gitSha, sizes: {} };

for (const size of [...base.bySize.keys()].sort((a, b) => a - b)) {
  if (!cand.bySize.has(size)) continue;
  const baseReports = base.bySize.get(size);
  const candReports = cand.bySize.get(size);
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
  out.sizes[size] = { geometricMeanP50: geo, rows };
}

process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
