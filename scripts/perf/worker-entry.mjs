/**
 * node:worker_threads entry for the "worker-threads" benchmark mode.
 *
 * Bridges parentPort messages to the public browser WorkerRuntime
 * (createWorkerRuntime().dispatch). The dist root is passed via
 * workerData so the same entry works against a baseline checkout:
 *   new Worker(url, { type: "module", workerData: { distRoot } })
 *
 * Protocol messages are structured-cloned by Node, exactly as a browser
 * Worker would clone them. Init wall time therefore includes cloning the
 * documents + lexical artifact payload; the runtime also reports its own
 * indexBuildMs on READY, which the harness records separately.
 */
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import path from "node:path";

const distRoot = workerData?.distRoot || path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../dist");
const url = (rel) => pathToFileURL(path.join(distRoot, rel)).href;

const [{ SearchEngine, morphology, compileAuthoredRelevance }, { createWorkerRuntime }] =
  await Promise.all([import(url("index.js")), import(url("browser/index.js"))]);

const runtime = createWorkerRuntime({
  SearchEngine,
  english: morphology,
  compileAuthoredRelevance,
});

parentPort.on("message", (message) => {
  runtime.dispatch(message, (reply) => parentPort.postMessage(reply));
});
