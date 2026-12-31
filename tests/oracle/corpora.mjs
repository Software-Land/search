/**
 * Reusable corpus generators for the correctness-oracle harness.
 *
 * DF classes are constructed, not tuned: marker terms are planted at exact
 * document rates (see expectedMarkerCounts) and assertDfClass verifies the
 * measured DF matches the construction. Sizes scale via CORPUS_PRESETS up
 * to 1M documents (`max` is manual-only: generating it allocates the full
 * corpus in memory, so CI never requests it).
 *
 * Prerequisite: `npm run build` (dist/ and tools/search-lexical emit).
 */
import { attachLexicalFrequency } from "../../tools/search-lexical/index.js";
import { generateArticle, generateSettings } from "../../benchmarks/memory/lib/generate.mjs";
import { mulberry32, pick } from "./rng.mjs";
import {
  loadSoftwareLandRelevanceInputs,
  loadSoftwareLandJson,
  frozenCorpusScenarioRows,
} from "../../test/helpers/software-land-fixture.js";
import { enforcedV1HistoricalTopNRows } from "../../test/helpers/v1-historical-topn-contract.js";

export const SCHEMA = {
  title: { type: "text", role: "title" },
  body: { type: "text", role: "body" },
};

export const CORPUS_PRESETS = Object.freeze({
  smoke: 120,
  ci: 1500,
  volume: 25000,
  stress: 100000,
  max: 1000000,
});

export const DF_CLASSES = Object.freeze(["rare", "common", "extreme", "mixed"]);

export const DF_MARKERS = Object.freeze({
  rare: "dfmarkerrare",
  common: "dfmarkercommon",
  half: "dfmarkerhalf",
});

/** Variable-length base-26 alpha code (codeToken saturates at 26^3). */
export function alphaCode(index) {
  let value = Math.max(0, Math.floor(index));
  let out = "";
  do {
    out = String.fromCharCode(97 + (value % 26)) + out;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return out;
}

function docId(index) {
  return `doc-${String(index).padStart(6, "0")}`;
}

function plantedSpecials() {
  return [
    { id: "planted-rare", title: "ZxqwUniqueTerm Guide", body: "zxqwuniqueterm appears in exactly one document" },
    { id: "planted-version", title: "TLS 1.2 Vulnerability", body: "transport layer security version 1.2 notes" },
    { id: "planted-word", title: "200FPS: CSS vs Canvas", body: "frame rate measurement 200fps" },
    { id: "planted-alpha", title: "Alphabet Soup Recipe", body: "alpha alphabet alpine soup" },
    { id: "planted-alpine", title: "Alpine Guide", body: "mountain alpine guide" },
    { id: "planted-alpha-notes", title: "Alpha Notes", body: "alpha only notes" },
    { id: "tie-a", title: "Identical Topic", body: "identical topic body evidence" },
    { id: "tie-b", title: "Identical Topic", body: "identical topic body evidence" },
    { id: "tie-c", title: "Identical Topic", body: "identical topic body evidence" },
    { id: "weak-body", title: "Unrelated Heading", body: "repeated repeated repeated evidence evidence evidence" },
  ];
}

const SHARED_POOL = [
  "search", "index", "document", "query", "title", "body", "token", "lemma", "rank",
  "network", "protocol", "security", "certificate", "session", "client", "server",
  "request", "response", "cache", "browser", "runtime", "worker", "memory",
  "display", "keyboard", "storage", "privacy", "access", "settings", "guide",
];

function rareStyleDoc(index, rng, bodyTokens) {
  const unique = `topic${alphaCode(index)}`;
  const words = [];
  for (let i = 0; i < bodyTokens; i++) {
    words.push(rng() < 0.6 ? `${unique}${alphaCode(Math.floor(rng() * 97))}` : pick(rng, SHARED_POOL));
  }
  return {
    id: docId(index),
    title: `${unique} Guide`,
    body: words.join(" "),
  };
}

function plantMarkers(documents, dfClass) {
  const n = documents.length;
  for (let i = 0; i < n; i++) {
    const add = [];
    if (i === 0) add.push(DF_MARKERS.rare);
    if (dfClass === "extreme") {
      add.push(DF_MARKERS.common);
      if (i % 2 === 0) add.push(DF_MARKERS.half);
    } else if (dfClass === "common" || dfClass === "mixed") {
      if (i % 3 === 0) add.push(DF_MARKERS.common);
    }
    if (add.length) documents[i] = { ...documents[i], body: `${documents[i].body || ""} ${add.join(" ")}`.trim() };
  }
  return documents;
}

export function expectedMarkerCounts(n, dfClass) {
  const count = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  const everyThird = count === 0 ? 0 : Math.floor((count - 1) / 3) + 1;
  const everySecond = count === 0 ? 0 : Math.floor((count - 1) / 2) + 1;
  return {
    [DF_MARKERS.rare]: count > 0 ? 1 : 0,
    [DF_MARKERS.common]:
      dfClass === "extreme" ? count : dfClass === "common" || dfClass === "mixed" ? everyThird : 0,
    [DF_MARKERS.half]: dfClass === "extreme" ? everySecond : 0,
  };
}

/** Harness-side DF measurement (presence per doc over title+body naive tokens). */
export function measureDf(documents) {
  const df = new Map();
  for (const doc of documents || []) {
    const seen = new Set();
    const text = `${doc.title || ""} ${doc.body || ""}`.toLowerCase();
    for (const tok of text.match(/[a-z0-9.]+/g) || []) {
      if (tok.length >= 2) seen.add(tok);
    }
    for (const tok of seen) df.set(tok, (df.get(tok) || 0) + 1);
  }
  return df;
}

/** Throws unless measured marker DF exactly matches the construction for dfClass. */
export function assertDfClass(documents, dfClass) {
  const df = measureDf(documents);
  const expected = expectedMarkerCounts(documents.length, dfClass);
  const measured = Object.fromEntries(Object.keys(expected).map((m) => [m, df.get(m) || 0]));
  for (const [term, want] of Object.entries(expected)) {
    if (measured[term] !== want) {
      throw new Error(`DF marker mismatch class=${dfClass} term=${term} measured=${measured[term]} expected=${want} n=${documents.length}`);
    }
  }
  return { n: documents.length, dfClass, measured, expected };
}

export function generateCorpus({ n = CORPUS_PRESETS.smoke, dfClass = "mixed", seed = 0x60d6e7ed, bodyTokens } = {}) {
  const total = Math.max(0, Math.floor(Number(n) || 0));
  const perDoc = bodyTokens == null ? (total >= 100000 ? 12 : 24) : Math.max(1, Math.floor(bodyTokens));
  const rng = mulberry32(seed);
  let documents;
  if (dfClass === "rare") {
    documents = Array.from({ length: total }, (_, i) => rareStyleDoc(i, rng, perDoc));
  } else if (dfClass === "extreme") {
    documents = Array.from({ length: total }, (_, i) => {
      const doc = rareStyleDoc(i, rng, perDoc);
      doc.body = `${doc.body} sharedhead sharedhead`;
      return doc;
    });
  } else if (dfClass === "common") {
    documents = Array.from({ length: total }, (_, i) => {
      const words = [];
      for (let j = 0; j < perDoc; j++) {
        // Zipf-leaning: head terms recur in a large fraction of documents.
        const head = rng() < 0.45;
        words.push(head ? pick(rng, SHARED_POOL.slice(0, 8)) : pick(rng, SHARED_POOL));
      }
      return { id: docId(i), title: `${pick(rng, SHARED_POOL)} ${pick(rng, SHARED_POOL)} Entry`, body: words.join(" ") };
    });
  } else if (dfClass === "mixed") {
    const specials = plantedSpecials();
    const rest = Math.max(0, total - specials.length);
    const rareCount = Math.floor(rest / 2);
    const benchCount = rest - rareCount;
    const settingsCount = Math.floor(benchCount * 0.3);
    documents = [
      ...specials,
      ...Array.from({ length: rareCount }, (_, i) => rareStyleDoc(100000 + i, rng, perDoc)),
      ...generateSettings(settingsCount, seed ^ 0x11),
      ...generateArticle(benchCount - settingsCount, { bodyTokens: Math.max(8, perDoc), seed: seed ^ 0x22, diverse: false }),
    ].slice(0, total);
  } else {
    throw new Error(`unknown dfClass ${JSON.stringify(dfClass)} (expected ${DF_CLASSES.join(" | ")})`);
  }
  return plantMarkers(documents, dfClass);
}

/** Frozen Software.Land inputs + query inventory, read-only (never regenerated here). */
export function loadSoftwareLand() {
  const inputs = loadSoftwareLandRelevanceInputs();
  const oracle = loadSoftwareLandJson("query-result-oracle.json");
  const strict = loadSoftwareLandJson("strict-contracts.json");
  const regressions = loadSoftwareLandJson("regression-scenarios.json");
  const indexedDocuments = attachLexicalFrequency(inputs.documents, inputs.lexicalFrequency);
  const scenarioQueries = [
    ...frozenCorpusScenarioRows(strict),
    ...frozenCorpusScenarioRows(regressions),
  ].map((row) => row.query).filter(Boolean);
  const historicalQueries = [
    ...new Set([
      ...(inputs.historical?.rows || []).map((r) => r.query),
      ...enforcedV1HistoricalTopNRows(inputs.historical?.rows || []),
    ].filter(Boolean)),
  ];
  return {
    ...inputs,
    // Raw checked-in concepts (pre relevance-config filtering). The frozen
    // first-result contract is defined on the retrieval-mode engine built
    // from these; loader-filtered `configuredConcepts` serve authored lanes.
    rawConfiguredConcepts: loadSoftwareLandJson("configured-concepts.json"),
    indexedDocuments,
    oracleRows: oracle.rows || [],
    oracle,
    scenarioQueries,
    historicalQueries,
    frozenQueries: [...new Set([...(oracle.rows || []).map((r) => r.query).filter(Boolean), ...scenarioQueries, ...historicalQueries])],
  };
}
