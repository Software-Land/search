/**
 * Deterministic mixed corpus for the baseline benchmark harness.
 *
 * Design constraints:
 * - Prefix-stable: document `i` depends only on (seed, i), so corpora at
 *   different sizes are nested prefixes of one another (plus the fixed
 *   specials at indices 0..9). Two sizes are therefore comparable.
 * - High-cardinality vocabulary: a Zipf-sampled base vocabulary plus a
 *   synthetic long tail (12,288 types; ~50-80x the closed prod-bench
 *   vocabulary), so document frequency spans rare -> extremely-common
 *   within one corpus. (An earlier 49k-type/22% draft made query
 *   analysis dominate every measurement; tuned down after profiling.)
 * - Longer articles than scripts/prod-search-bench.mjs (mean ~180 body
 *   tokens vs 40), plus short settings-style documents and a linked
 *   article segment with realistic document->document relationships.
 *
 * The query set is fixed a priori in QUERIES (held out from generation:
 * the generator never plants query-specific documents beyond the fixed
 * specials, which mirror prod-search-bench.mjs). DF classes in the report
 * are computed from the actual corpus (computeDfStats), never assumed.
 */

export const CORPUS_GENERATOR_VERSION = "perf-corpus-v1";
export const DEFAULT_SEED = 0x60d6e7ed;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function zipfIndex(rng, n, s = 1.15) {
  // Inverse-CDF Pareto ranks are unbounded; reject draws past the
  // vocabulary so the finite sample stays Zipf rather than wrapping.
  for (;;) {
    const x = rng();
    const inv = (1 - x) ** (-1 / (s - 1)) - 1;
    const rank = Math.floor(inv);
    if (rank >= 0 && rank < n) return rank;
  }
}

const BASE_VOCAB = [
  "the", "of", "and", "to", "in", "a", "is", "for", "on", "with", "as", "by", "from",
  "this", "that", "are", "was", "be", "or", "an", "it", "not", "can", "when",
  "search", "index", "document", "query", "title", "body", "token", "rank",
  "network", "protocol", "security", "certificate", "encryption", "session", "client",
  "server", "request", "response", "cache", "latency", "throughput", "worker", "heap",
  "memory", "system", "data", "service", "user", "users", "access", "control",
  "virtual", "private", "tunnel", "routing", "gateway", "signal", "beacon",
  "integrity", "property", "verification", "signature", "evidence", "ranking",
  "constraint", "prefix", "suffix", "lemma", "morphology", "term", "terms",
  "posting", "candidate", "result", "results", "engine", "runtime", "browser",
  "artifact", "compile", "lexical", "semantic", "graph", "edge", "node", "nodes",
  "source", "target", "manual", "editorial", "hybrid", "related", "guide",
  "overview", "reference", "implementation", "behavior", "version", "release",
  "notes", "update", "change", "setting", "settings", "option", "options",
  "device", "account", "accounts", "password", "backup", "sync", "display",
  "keyboard", "privacy", "location", "camera", "microphone", "wireless",
  "bluetooth", "wifi", "nfc", "vpn", "tls", "http", "https", "dns", "tcp", "udp",
  "handshake", "pinning", "layer", "transport", "environment", "development",
  "integrated", "editor", "debugger", "compiler", "gateway", "cluster", "station",
  "ridge", "north", "field", "observations", "sensors", "stream", "streams",
  "input", "output", "channel", "packet", "packets", "frame", "header", "payload",
  "buffer", "array", "string", "function", "object", "module", "package",
  "library", "framework", "platform", "mobile", "desktop", "serverless",
  "storage", "database", "record", "records", "file", "files", "folder",
  "permission", "permissions", "policy", "rule", "rules", "default", "custom",
  "manual", "automatic", "advanced", "simple", "common", "general", "specific",
  "internal", "external", "local", "remote", "global", "primary", "secondary",
];

const SETTINGS_NOUNS = [
  "wifi", "bluetooth", "display", "sound", "privacy", "network", "keyboard", "mouse",
  "battery", "storage", "notifications", "accounts", "language", "accessibility",
  "security", "updates", "apps", "location", "camera", "microphone", "hotspot", "vpn",
  "nfc", "fingerprint", "passkeys", "autofill", "backup", "sync", "cast",
];
const SETTINGS_BODY = [
  "change", "this", "setting", "on", "your", "device", "to", "control", "how", "apps",
  "use", "network", "access", "and", "privacy", "permissions", "when", "connected",
  "wireless", "accessories", "or", "saved", "accounts", "open", "the", "page", "and",
  "choose", "an", "option", "for", "notifications", "display", "sound", "battery",
];

const ARTICLE_TOPICS = [
  "tls handshake", "virtual private network", "near field communication",
  "wi-fi calling", "bluetooth pairing", "certificate pinning", "dns over https",
  "worker cancellation", "heap snapshot", "inverted index", "constraint ranking",
  "prefix completion", "lexical frequency", "relationship graph", "search explanation",
  "integrated development environment", "posting block pruning", "heap allocation",
];

/** Synthetic long-tail vocabulary: pure function of the type index. */
const SYL_A = ["ba", "be", "bi", "bo", "bu", "da", "de", "di", "do", "du", "fa", "fe", "fi", "fo", "fu", "ga", "ge", "gi", "go", "gu", "ha", "he", "hi", "ho", "hu", "ka", "ke", "ki", "ko", "ku"];
const SYL_B = ["la", "le", "li", "lo", "lu", "ma", "me", "mi", "mo", "mu", "na", "ne", "ni", "no", "nu", "pa", "pe", "pi", "po", "pu", "ra", "re", "ri", "ro", "ru", "sa", "se", "si", "so", "su"];
const SYL_C = ["ta", "te", "ti", "to", "tu", "va", "ve", "vi", "vo", "vu", "za", "ze", "zi", "zo", "zu", "xa", "xe", "xi", "xo", "xu", "bra", "bre", "bri", "bro", "bru", "dra", "dre", "dri", "dro", "dru"];
export const SYNTHETIC_VOCAB_SIZE = 12288;

export function syntheticToken(index) {
  const a = SYL_A[index % SYL_A.length];
  const b = SYL_B[Math.floor(index / SYL_A.length) % SYL_B.length];
  const c = SYL_C[Math.floor(index / (SYL_A.length * SYL_B.length)) % SYL_C.length];
  const d = Math.floor(index / (SYL_A.length * SYL_B.length * SYL_C.length));
  return `${a}${b}${c}${d > 0 ? d : ""}`;
}

const SPECIALS = [
  {
    id: "network",
    title: "Network Guide",
    body: "network protocol notes search index document",
  },
  {
    id: "search-index",
    title: "Search Index Guide",
    body: "search index search index",
  },
  {
    id: "search-index-prefix",
    title: "Searching Indexes",
    body: "searching indexes",
  },
  {
    id: "searching",
    title: "Searching Documents",
    body: "searching the index",
  },
  {
    id: "tls",
    title: "TLS 1.2 Vulnerability",
    body: "transport layer security handshake certificate pinning",
  },
  {
    id: "integrity",
    title: "Integrity Is Not Obedience",
    body: "integrity is a property of systems and people",
  },
  {
    id: "ide-guide",
    title: "Integrated Development Environment Guide",
    body: "integrated development environment editor debugger compiler",
  },
  {
    id: "rel-main",
    title: "Zephyr Relay Primary",
    body: "zephyr relay primary beacon routing gateway",
  },
  {
    id: "rel-neighbor",
    title: "Xenon Beacon Neighbor",
    body: "xenon beacon neighbor relay gateway",
  },
  {
    id: "rare-quorvex",
    title: "Quorvexil Field Notes",
    body: "quorvexil observations from the north ridge station",
  },
];

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function articleBody(rng, topic, bodyTokens) {
  const words = [];
  for (let w = 0; w < bodyTokens; w++) {
    if (rng() < 0.1) {
      words.push(syntheticToken(Math.floor(rng() * SYNTHETIC_VOCAB_SIZE)));
    } else {
      words.push(BASE_VOCAB[zipfIndex(rng, BASE_VOCAB.length)]);
    }
    if (w % 60 === 0) words.push(topic.split(" ")[0]);
  }
  return words.join(" ");
}

/**
 * Generate `n` documents. Prefix-stable in `n` for a fixed seed:
 * generateCorpus(m, seed) is a prefix of generateCorpus(n, seed) for m < n.
 */
export function generateCorpus(n, seed = DEFAULT_SEED) {
  const docs = new Array(n);
  const specialCount = Math.min(SPECIALS.length, n);
  for (let i = 0; i < specialCount; i++) docs[i] = { ...SPECIALS[i] };
  for (let i = specialCount; i < n; i++) {
    const rng = mulberry32((seed ^ Math.imul(i + 1, 2654435761)) >>> 0);
    const bucket = i % 10;
    if (bucket <= 2) {
      const noun = SETTINGS_NOUNS[i % SETTINGS_NOUNS.length];
      const title = `${noun.replace(/-/g, " ")} settings`;
      const words = [];
      const len = 14 + Math.floor(rng() * 10);
      for (let w = 0; w < len; w++) words.push(SETTINGS_BODY[(i + w) % SETTINGS_BODY.length]);
      words.push(noun.replace(/-/g, " "));
      docs[i] = { id: `setting-${i}`, title, body: words.join(" ") };
    } else if (bucket === 9) {
      const topic = ARTICLE_TOPICS[i % ARTICLE_TOPICS.length];
      const target = i + 10;
      const titleExtra = [];
      const tlen = 3 + Math.floor(rng() * 4);
      for (let t = 0; t < tlen; t++) titleExtra.push(BASE_VOCAB[zipfIndex(rng, BASE_VOCAB.length)]);
      const cluster = Math.floor(i / 5000);
      const lead = `see also article-${target} cluster${cluster} cluster${cluster} gateway routing`;
      docs[i] = {
        id: `article-${i}`,
        title: `${topic} ${titleExtra.join(" ")} linked`,
        body: `${lead} ${articleBody(rng, topic, 120 + Math.floor(rng() * 60))}`,
      };
    } else {
      const topic = ARTICLE_TOPICS[i % ARTICLE_TOPICS.length];
      const titleExtra = [];
      const tlen = 4 + Math.floor(rng() * 5);
      for (let t = 0; t < tlen; t++) {
        titleExtra.push(rng() < 0.08
          ? syntheticToken(Math.floor(rng() * SYNTHETIC_VOCAB_SIZE))
          : BASE_VOCAB[zipfIndex(rng, BASE_VOCAB.length)]);
      }
      docs[i] = {
        id: `article-${i}`,
        title: `${topic} ${titleExtra.join(" ")}`,
        body: articleBody(rng, topic, 180 + Math.floor(rng() * 100) - 50),
      };
    }
  }
  return docs;
}

export const CONFIGURED_CONCEPTS = [
  { key: "tls", aliases: [["transport", "layer", "security"]] },
  { key: "ide", aliases: [["integrated", "development", "environment"]] },
];

/** Document->document and form->form edges (directional, authored). */
export function buildRelationshipMap(n) {
  const map = {
    "rel-main": [{ kind: "related", to: { document: "rel-neighbor" } }],
    beacon: [{ kind: "equivalent", to: { form: "signal" } }],
  };
  // Linked-article chain: every 997th linked doc points at the next one.
  for (let i = 19; i + 10 < n; i += 997) {
    if (i % 10 !== 9) continue;
    map[`article-${i}`] = [{ kind: "related", to: { document: `article-${i + 10}` } }];
  }
  return map;
}

export const QUERIES = [
  { id: "network", text: "network", kind: "required-single" },
  { id: "search-index", text: "search index", kind: "required-conjunction" },
  { id: "searching", text: "searching", kind: "required-morphology" },
  { id: "searc", text: "searc", kind: "required-prefix" },
  { id: "serach", text: "serach", kind: "required-misspelling" },
  { id: "tls", text: "tls", kind: "required-concept" },
  { id: "integ", text: "integ", kind: "required-prefix-short" },
  { id: "virtual-private-network", text: "virtual private network", kind: "conjunction-3" },
  { id: "transport-layer-security", text: "transport layer security", kind: "concept-alias-phrase" },
  { id: "ide", text: "ide", kind: "concept-key" },
  { id: "integrated-development-environment", text: "integrated development environment", kind: "concept-alias-long" },
  { id: "netwo", text: "netwo", kind: "prefix" },
  { id: "certific", text: "certific", kind: "prefix" },
  { id: "netwrok", text: "netwrok", kind: "misspelling" },
  { id: "indexes", text: "indexes", kind: "morphology" },
  { id: "networks", text: "networks", kind: "morphology" },
  { id: "quorvexil", text: "quorvexil", kind: "rare" },
  { id: "zephyr", text: "zephyr", kind: "relationship-source" },
  { id: "zephyr-relay", text: "zephyr relay", kind: "relationship-phrase" },
  { id: "beacon", text: "beacon", kind: "equivalent-recall" },
  { id: "signal", text: "signal", kind: "equivalent-peer" },
  { id: "certificate-pinning", text: "certificate pinning", kind: "phrase" },
  { id: "zzqxnomatch", text: "zzqxnomatchterm", kind: "no-match" },
  { id: "se-short-prefix", text: "se", kind: "adversarial-short-prefix" },
  { id: "the-stopword", text: "the", kind: "adversarial-stopword" },
  { id: "repeated-search", text: "search search search", kind: "adversarial-repeated" },
  { id: "long-conjunction", text: "search index ranking evidence constraint prefix morphology", kind: "adversarial-long-conjunction" },
  { id: "tls-version", text: "tls 1.2", kind: "adversarial-dotted-version" },
];

export const PROD7_QUERY_IDS = ["network", "search-index", "searching", "searc", "serach", "tls", "integ"];

function surfaceTokens(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * One pass over the corpus: distinct type count, total tokens, and
 * document frequency for every query term. DF here is *surface-token* DF
 * under the harness tokenizer (lowercase alnum split of title+body),
 * independent of engine tokenization/stopword policy. The report also
 * records engine matchCount per query; class thresholds use this DF.
 */
export function computeDfStats(docs, queries) {
  const queryTerms = new Set();
  for (const q of queries) for (const t of surfaceTokens(q.text)) queryTerms.add(t);
  const df = new Map([...queryTerms].map((t) => [t, 0]));
  const types = new Set();
  let totalTokens = 0;
  let titleTokens = 0;
  let bodyTokens = 0;
  for (const doc of docs) {
    const titleToks = surfaceTokens(doc.title);
    const bodyToks = surfaceTokens(doc.body);
    titleTokens += titleToks.length;
    bodyTokens += bodyToks.length;
    totalTokens += titleToks.length + bodyToks.length;
    const seen = new Set();
    for (const t of titleToks) { types.add(t); seen.add(t); }
    for (const t of bodyToks) { types.add(t); seen.add(t); }
    for (const t of seen) if (df.has(t)) df.set(t, df.get(t) + 1);
  }
  const perQuery = {};
  for (const q of queries) {
    const terms = surfaceTokens(q.text);
    perQuery[q.id] = {
      text: q.text,
      kind: q.kind,
      terms: terms.map((t) => ({ term: t, df: df.get(t) ?? 0 })),
    };
  }
  return {
    docs: docs.length,
    distinctTypes: types.size,
    totalTokens,
    titleTokens,
    bodyTokens,
    meanBodyTokens: docs.length ? bodyTokens / docs.length : 0,
    dfByTerm: Object.fromEntries(df),
    perQuery,
  };
}

/** DF-fraction classes used in the report. */
export function classifyDf(df, n) {
  if (n <= 0) return "empty";
  const f = df / n;
  if (f < 0.001) return "rare";
  if (f < 0.02) return "medium";
  if (f <= 0.2) return "common";
  return "extremely-common";
}

/** Query-level class from its rarest term (conjunctions are gated by it). */
export function queryDfClass(qStats, n) {
  if (!qStats.terms.length) return "empty";
  const minDf = Math.min(...qStats.terms.map((t) => t.df));
  return classifyDf(minDf, n);
}
