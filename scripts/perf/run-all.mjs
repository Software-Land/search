#!/usr/bin/env node
/**
 * Parent orchestrator: spawns run-size.mjs as an isolated child process
 * per (run, size), sequentially in ascending size order, and aggregates
 * results into one JSON document. A child OOM/crash/timeout is recorded
 * as an explicit failure entry — never extrapolated, never retried
 * silently. Child stderr is kept (tail) for every failure.
 *
 *   node --expose-gc scripts/perf/run-all.mjs \
 *     --sizes 25000,100000,250000,500000,1000000 --runs 2 \
 *     --out scripts/perf/results/baseline.json
 *
 * Baseline comparisons: point --dist-root at another checkout's dist/
 * (same harness code) to produce a comparable JSON, then use
 * compare.mjs. This process never imports the engine itself.
 */
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import os from "node:os";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../..");

function gitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function runChild(args) {
  return new Promise((resolve) => {
    const forwarded = process.execArgv.filter((a) => a === "--expose-gc" || a.startsWith("--max-old-space-size"));
    const child = spawn(process.execPath, [...forwarded, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, Number(argsTimeoutMs));
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => {
      stderr += d;
      process.stderr.write(d);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout: stdout.slice(-2000), stderr: stderr.slice(-8000) });
    });
  });
}

let argsTimeoutMs = 20 * 60 * 1000;

async function main() {
  const { values } = parseArgs({
    options: {
      sizes: { type: "string", default: "25000,100000" },
      runs: { type: "string", default: "1" },
      out: { type: "string", default: path.join(scriptDir, "results/baseline.json") },
      seed: { type: "string" },
      warmup: { type: "string" },
      iterations: { type: "string" },
      modes: { type: "string" },
      queries: { type: "string", default: "all" },
      "dist-root": { type: "string" },
      "worker-threads-max": { type: "string" },
      "artifact-probe-max": { type: "string" },
      "timeout-ms": { type: "string", default: String(20 * 60 * 1000) },
      "child-out-dir": { type: "string" },
    },
    strict: true,
  });
  argsTimeoutMs = Number(values["timeout-ms"]);
  const sizes = values.sizes.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
  const runs = Math.max(1, Number(values.runs) || 1);
  const outPath = path.resolve(values.out);
  const childDir = values["child-out-dir"] ? path.resolve(values["child-out-dir"]) : path.join(path.dirname(outPath), "children");
  mkdirSync(childDir, { recursive: true });
  mkdirSync(path.dirname(outPath), { recursive: true });

  const entries = [];
  for (let run = 1; run <= runs; run++) {
    for (const size of sizes) {
      const childOut = path.join(childDir, `size-${size}-run-${run}.json`);
      const args = [path.join(scriptDir, "run-size.mjs"), "--size", String(size), "--out", childOut, "--queries", values.queries];
      if (values.seed) args.push("--seed", values.seed);
      if (values.warmup) args.push("--warmup", values.warmup);
      if (values.iterations) args.push("--iterations", values.iterations);
      if (values.modes) args.push("--modes", values.modes);
      if (values["dist-root"]) args.push("--dist-root", values["dist-root"]);
      if (values["worker-threads-max"]) args.push("--worker-threads-max", values["worker-threads-max"]);
      if (values["artifact-probe-max"]) args.push("--artifact-probe-max", values["artifact-probe-max"]);
      const started = Date.now();
      rmSync(childOut, { force: true }); // never attach a previous run's report to this attempt
      process.stderr.write(`\n=== run ${run}/${runs} size ${size} -> ${childOut} ===\n`);
      const res = await runChild(args);
      const wallMs = Date.now() - started;
      let report = null;
      let parseError = null;
      if (existsSync(childOut)) {
        try { report = JSON.parse(readFileSync(childOut, "utf8")); } catch (e) { parseError = String(e); }
      }
      // A complete final report without an error field is authoritative
      // even if the child was later killed; an interim report (probe
      // still pending: child died during the probe) is usable but
      // visibly "incomplete", never silently "ok". Exit code/signal
      // are recorded on the entry either way.
      const probePending = Boolean(report?.build?.noArtifactProbe?.pending);
      const status = report && !report.error ? (probePending ? "incomplete" : "ok") : "failed";
      const entry = {
        run,
        size,
        status,
        exitCode: res.code,
        signal: res.signal,
        wallMs,
        timedOut: res.timedOut === true, // harness deadline fired (not any SIGKILL: OOM killer uses the same signal)
        childOut,
        ...(parseError ? { parseError } : {}),
        ...(status === "failed" ? { stderrTail: res.stderr } : {}),
        report,
      };
      entries.push(entry);
      process.stderr.write(`=== ${status} size=${size} run=${run} wall=${(wallMs / 1000).toFixed(1)}s exit=${res.code}${res.signal ? ` signal=${res.signal}` : ""} ===\n`);
    }
  }

  const combined = {
    harness: "scripts/perf/run-all v1",
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    repoRoot,
    distRoot: values["dist-root"] ? path.resolve(values["dist-root"]) : path.resolve(repoRoot, "dist"),
    host: {
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuModel: os.cpus()[0]?.model ?? null,
      cpuCount: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / 1048576),
      loadavg: os.loadavg(),
      uptimeSec: os.uptime(),
    },
    args: { sizes, runs, queries: values.queries, modes: values.modes ?? "default", seed: values.seed ?? "default(0x60d6e7ed)", timeoutMs: argsTimeoutMs },
    entries,
  };
  writeFileSync(outPath, JSON.stringify(combined, null, 2));
  const nOk = entries.filter((e) => e.status === "ok").length;
  const nIncomplete = entries.filter((e) => e.status === "incomplete").length;
  process.stdout.write(`wrote ${outPath} (${nOk}/${entries.length} ok${nIncomplete ? `, ${nIncomplete} incomplete` : ""})\n`);
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
