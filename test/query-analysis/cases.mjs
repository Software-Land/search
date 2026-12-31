/**
 * Differential case battery for indexed query analysis.
 * Shared by the golden-capture script (run against pre-change code) and the
 * jest differential tests (run against the indexed implementation).
 * Each case's `run` must be deterministic and return JSON-safe data.
 */
import { analyzeQuery, suggestTypoForms } from "../../dist/query/analyze.js";
import {
  compoundSpellSegment,
  salvageContainedTerm,
} from "../../dist/query/analyzeRepair.js";
import { morphology, SearchEngine } from "../../dist/index.js";
import { compileConfiguredConceptPlugin } from "../../dist/relationships/configuredConcepts.js";
import { synonyms } from "../../dist/query/synonyms.js";

/** Canonical JSON: sorted object keys, undefined-valued keys dropped (JSON semantics). */
export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v === undefined ? null : v)).join(",")}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

const LEX_A = [
  "index", "indexed", "indexing", "search", "searching", "security",
  "application", "appsec", "testing", "test", "frame", "frames", "learning",
  "machine", "network", "networking", "networks", "virtual", "private",
  "system", "systems", "binary", "tree", "baker", "bakey", "bakes",
  "ide", "what", "kubernetes", "container", "containers", "platform",
  "tls12", "abc12345", "examining", "testinf", "development", "environment",
  "integrated", "fenwick", "zebra", "migration",
];

const TEST_PREFIX_WORDS = Array.from({ length: 60 }, (_, i) => `test${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);

function customDictPlugin() {
  const words = ["wizard", "gizmo", "kubernetes", "tl", "ab"];
  return {
    name: "custom-dict",
    lexicon: () => words,
    lemmaTableKeys: () => ["wizards", "gizmos", "tlx"],
  };
}

function lemmasPlugin() {
  return morphology({ lemmas: { wizardry: "wizard", gizmos: "gizmo" } });
}

function configuredPlugin() {
  return compileConfiguredConceptPlugin({
    configuredConcepts: [
      { key: "appsec", aliases: [["application", "security"], ["app", "security"]] },
      { key: "ide", aliases: [["integrated", "development", "environment"]] },
    ],
  });
}

function engineWithCorpus() {
  const engine = new SearchEngine({
    plugins: [morphology(), configuredPlugin()],
  });
  const schema = {
    title: { type: "text", role: "title" },
    summary: { type: "text", role: "summary" },
    body: { type: "text", role: "body" },
  };
  void schema;
  engine.index([
    { id: "a", title: "Binary Indexed Tree", summary: "prefix sums", body: "a fenwick tree also called a binary indexed tree bit maintains partial sums" },
    { id: "b", title: "Application Security Guide", summary: "appsec basics", body: "application security testing for modern platforms and networks" },
    { id: "c", title: "Virtual Private Network", summary: "vpn setup", body: "virtual private network configuration and security systems" },
    { id: "d", title: "Kubernetes Containers", summary: "platform containers", body: "container platform orchestration with testing and monitoring" },
    { id: "e", title: "Zebra Migration", summary: "herds", body: "zebra migration crosses open grassland" },
  ]);
  return engine;
}

const ANALYZE_QUERIES = [
  "search",
  "serach",
  "searc",
  "searchhhh",
  "netwrok",
  "netwrk",
  "networkkk",
  "bakex",
  "index",
  "indexx",
  "indxe",
  "testing",
  "testinf",
  "tls12",
  "abc12346",
  "ab12c",
  "s3",
  "h2",
  "k8s",
  "appsecurity",
  "applicatonsecurity",
  "abcdefgh",
  "binary indexed",
  "binary index",
  "virtual private network",
  "what is the network",
  "the search index",
  "wizrd",
  "wizardry",
  "gizmos",
  "wizerd",
  "test",
  "testi",
  "netwo",
  "fundamentallyunknownword",
  "qqqqkuberneteszzzz",
  "machine learning",
  "t3st1ng",
  "s3arch",
  "n3tw0rk",
  "integrated development",
  "ide",
  "",
  "   ",
  "12345",
  "search 12345",
];

function analyzeCase(id, query, makeOpts) {
  return {
    id,
    kind: "analyze",
    run: () => analyzeQuery(query, makeOpts()),
  };
}

export const CASES = [];

// --- Setup A: plain morphology + curated lexicon, no prefixLexicon override.
for (const q of ANALYZE_QUERIES) {
  CASES.push(analyzeCase(`A:${q}`, q, () => ({ plugins: [morphology()], lexicon: [...LEX_A] })));
}

// --- Setup B: distinct prefixLexicon (surface scope larger than title lexicon).
for (const q of ["index", "binary index", "netwo", "testi", "test", "search", "serach", "indexed"]) {
  CASES.push(analyzeCase(`B:${q}`, q, () => ({
    plugins: [morphology()],
    lexicon: LEX_A.filter((w) => w !== "index" && w !== "indexed" && w !== "indexing"),
    prefixLexicon: [...LEX_A, "testicle", ...TEST_PREFIX_WORDS],
  })));
}

// --- Setup B2: prefix overflow (>48 completions) and unique completion.
for (const q of ["test", "index", "indx"]) {
  CASES.push(analyzeCase(`B2:${q}`, q, () => ({
    plugins: [morphology()],
    lexicon: LEX_A.filter((w) => !w.startsWith("test") && !w.startsWith("ind")),
    prefixLexicon: [...TEST_PREFIX_WORDS, "indexed", "indexing", "induction"],
  })));
}

// --- Setup C: custom plugin lexicon + lemmaTableKeys (distinct scopes).
for (const q of ["wizard", "wizrd", "wizerd", "wizardry", "gizmos", "gizmo", "tl", "the wizard"]) {
  CASES.push(analyzeCase(`C:${q}`, q, () => ({ plugins: [morphology(), customDictPlugin()], lexicon: [...LEX_A] })));
}

// --- Setup D: lemma-table morphology plugin.
for (const q of ["wizardry", "wizrd", "gizmos", "gizmo"]) {
  CASES.push(analyzeCase(`D:${q}`, q, () => ({ plugins: [lemmasPlugin()], lexicon: [...LEX_A] })));
}

// --- Setup E: configured concepts.
for (const q of ["appsec", "application security", "app security", "ide", "integrated development environment", "integrated develop", "binary ide", "appsecurity"]) {
  CASES.push(analyzeCase(`E:${q}`, q, () => ({
    plugins: [morphology(), configuredPlugin()],
    lexicon: [...LEX_A],
  })));
}

// --- Setup F: synonyms explicit intent.
for (const q of ["testing", "testinf", "qa", "machine learning"]) {
  CASES.push(analyzeCase(`F:${q}`, q, () => ({
    plugins: [morphology(), synonyms({ testing: ["examining"], qa: ["testing"] })],
    lexicon: [...LEX_A],
  })));
}

// --- Engine _prepareQuery cases (title + surface scopes, typo companions).
const ENGINE_QUERIES = [
  "binary indexed tree",
  "binary index",
  "serach",
  "network",
  "netwrok",
  "appsec",
  "application security",
  "kubernetes",
  "kuberntes",
  "zzqqxxunknown",
  "the virtual private network",
  "test",
  "continer",
];
for (const q of ENGINE_QUERIES) {
  CASES.push({
    id: `engine:${q}`,
    kind: "prepare",
    run: () => engineWithCorpus()._prepareQuery(q),
  });
}

// --- Direct suggestTypoForms (legacy Set API) cases.
const SUGGEST_SET = new Set(LEX_A);
const SUGGEST_QUERIES = [
  "serach", "searc", "searchhhh", "netwrok", "bakex", "indxe", "abc12346",
  "ab12c", "abcd12", "s3", "index", "testi", "abcdef", "zzzzz", "",
];
for (const q of SUGGEST_QUERIES) {
  CASES.push({
    id: `suggest:${q}`,
    kind: "suggest",
    run: () => suggestTypoForms(q, SUGGEST_SET),
  });
}

// --- Direct compoundSpellSegment / salvageContainedTerm (legacy Set API) cases.
const COMPOUND_SET = new Set(LEX_A);
for (const q of ["applicatonsecurity", "applicatensecurity", "searchsecurity", "short", "binaryindexedtree"]) {
  CASES.push({
    id: `compound:${q}`,
    kind: "compound",
    run: () => compoundSpellSegment(q, COMPOUND_SET),
  });
}
for (const q of ["qqqqkuberneteszzzz", "xxxxcontainersyyyy", "shortjunk", "qqqqappseczzzz"]) {
  CASES.push({
    id: `salvage:${q}`,
    kind: "salvage",
    run: () => salvageContainedTerm(q, {
      lexicon: COMPOUND_SET,
      configuredConceptKeys: new Set(["appsec", "kubernetes", "ide"]),
    }),
  });
}
