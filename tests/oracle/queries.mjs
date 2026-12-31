/**
 * Query generators for the correctness-oracle harness, by class.
 * Every generator is a pure function of (documents, seed). Classes where
 * the product may legitimately produce no rewrite (ambiguous prefixes,
 * body-only typos) are still valuable differentials: all lanes and the
 * analyzer oracles must agree on the outcome, whatever it is.
 */
import { mulberry32, pick, dedupeQueries } from "./rng.mjs";
import { alphaCode } from "./corpora.mjs";

export const QUERY_CLASSES = Object.freeze([
  "exact-title",
  "title-token",
  "title-phrase",
  "prefix-unique",
  "prefix-ambiguous",
  "typo",
  "morphology",
  "short-literal",
  "version",
  "no-match",
  "caller-supplied",
]);

function naiveTokens(text) {
  return String(text || "").toLowerCase().match(/[a-z0-9.]+/g) || [];
}

export function titleTokenVocabulary(documents) {
  const counts = new Map();
  for (const doc of documents || []) {
    for (const tok of new Set(naiveTokens(doc.title).filter((t) => t.length >= 3 && !/^\d+$/.test(t)))) {
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
  }
  return counts;
}

export function dropChar(word, rng) {
  if (word.length < 4) return word.slice(0, -1) || word;
  const at = 1 + Math.floor(rng() * (word.length - 2));
  return word.slice(0, at) + word.slice(at + 1);
}

export function swapAdjacent(word, rng) {
  if (word.length < 4) return word;
  const at = 1 + Math.floor(rng() * (word.length - 2));
  return word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2);
}

export function substituteChar(word, rng) {
  if (word.length < 3) return word;
  const at = 1 + Math.floor(rng() * (word.length - 1));
  const replacement = word[at] === "x" ? "z" : "x";
  return word.slice(0, at) + replacement + word.slice(at + 1);
}

export function morphologyVariant(word) {
  if (word.length >= 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length >= 4 && word.endsWith("s")) return word.slice(0, -1);
  if (word.length >= 4) return `${word}s`;
  return word;
}

function uniquePrefixStub(vocab, rng) {
  const candidates = [...vocab.entries()].filter(([tok, df]) => df === 1 && tok.length >= 6 && /^[a-z]+$/.test(tok));
  if (!candidates.length) return null;
  const [tok] = pick(rng, candidates);
  const len = Math.max(4, Math.min(tok.length - 1, 4 + Math.floor(rng() * 3)));
  return tok.slice(0, len);
}

function ambiguousPrefixStub(vocab, rng) {
  const words = [...vocab.keys()].filter((t) => /^[a-z]+$/.test(t) && t.length >= 6);
  const byPrefix = new Map();
  for (const w of words) {
    const key = w.slice(0, 4);
    if (!byPrefix.has(key)) byPrefix.set(key, []);
    byPrefix.get(key).push(w);
  }
  const shared = [...byPrefix.entries()].filter(([, list]) => list.length >= 2);
  if (shared.length) return pick(rng, shared)[0];
  const head = [...vocab.entries()].sort((a, b) => b[1] - a[1])[0];
  return head ? head[0].slice(0, 4) : null;
}

export function generateQueries(documents, { count = 120, seed = 0x60d6e7ed, classes = QUERY_CLASSES, configuredQueries = [] } = {}) {
  const rng = mulberry32(seed);
  const docs = (documents || []).filter((d) => String(d.title || "").trim());
  const vocab = titleTokenVocabulary(documents);
  const vocabSet = new Set(vocab.keys());
  const dotted = [];
  for (const doc of docs) {
    for (const m of String(doc.title).match(/\d+\.\d+/g) || []) dotted.push(m);
  }
  const enabled = new Set(classes);
  const out = [];
  const seen = new Set();
  const push = (q) => {
    const s = String(q ?? "").trim().toLowerCase();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  if (enabled.has("caller-supplied")) for (const q of configuredQueries) push(q);
  if (enabled.has("version")) {
    for (const span of dotted.slice(0, 4)) {
      push(span);
      push(span.split(".").pop());
    }
    push("2");
    push("1");
  }
  if (enabled.has("short-literal")) {
    for (const q of ["a", "in", "ts", "tl", "2"]) push(q);
  }
  let guard = 0;
  while (out.length < count && guard < count * 200 + 1000) {
    guard += 1;
    const doc = pick(rng, docs);
    if (!doc) break;
    const tokens = naiveTokens(doc.title).filter((t) => t.length >= 2);
    if (!tokens.length) continue;
    const mode = rng();
    if (enabled.has("exact-title") && mode < 0.08) push(doc.title);
    else if (enabled.has("title-phrase") && mode < 0.3 && tokens.length >= 2) push(`${tokens[0]} ${tokens[1]}`);
    else if (enabled.has("prefix-unique") && mode < 0.45) {
      const stub = uniquePrefixStub(vocab, rng);
      if (stub) push(stub);
    } else if (enabled.has("prefix-ambiguous") && mode < 0.58) {
      const stub = ambiguousPrefixStub(vocab, rng);
      if (stub) push(stub);
    } else if (enabled.has("typo") && mode < 0.72) {
      const long = tokens.filter((t) => /^[a-z]+$/.test(t) && t.length >= 6);
      if (long.length) {
        const word = pick(rng, long);
        const r = rng();
        push(r < 0.4 ? dropChar(word, rng) : r < 0.7 ? swapAdjacent(word, rng) : substituteChar(word, rng));
      }
    } else if (enabled.has("morphology") && mode < 0.84) {
      const word = pick(rng, tokens.filter((t) => /^[a-z]+$/.test(t)));
      if (word) push(morphologyVariant(word));
    } else if (enabled.has("no-match") && mode < 0.92) {
      let candidate = `nomatch${alphaCode(Math.floor(rng() * 4096))}zz`;
      let tries = 0;
      while (vocabSet.has(candidate) && tries++ < 8) candidate = `nomatch${alphaCode(Math.floor(rng() * 4096))}zz`;
      push(candidate);
    } else if (enabled.has("title-token")) {
      push(tokens[0]);
      if (tokens[0].length >= 4) push(tokens[0].slice(0, 4));
    }
  }
  let fallback = 0;
  while (out.length < count) {
    push(`nomatch${alphaCode(fallback)}zz`);
    fallback += 1;
  }
  return dedupeQueries(out).slice(0, count);
}

/** Fixed provenance-path queries. "" and stop-only queries are intentional. */
export function adversarialQuerySet() {
  return [
    "", "   ", "the", "the of and", "a", "ab", "2", "1", "1.2", "tls 1.2",
    "tls", "tl", "TLS", "transport layer secur", "transport layer security",
    "serach", "searching", "searc", "integ", "kubernetez", "h3ll0 w0rld",
    "searchindex", "zzzzzz", "Tls Configuration", "200fps",
  ];
}
