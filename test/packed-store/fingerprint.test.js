/**
 * Differential tests for the streaming canonical fingerprint.
 *
 * The expected values come from an independent copy of the historical
 * serialize-then-hash algorithm (the pre-streaming implementation), so
 * equality here proves the streaming path preserves every schema-v1
 * fingerprint value — including legacy-alias artifacts — rather than merely
 * agreeing with itself.
 */
import { CanonicalFingerprinter, stableFingerprint, stableStringify } from "../../dist/stableHash.js";
import {
  compileLexicalIndex,
  lexicalCorpusFingerprint,
  lexicalHydrationFingerprint,
  parseLexicalIndex,
} from "../../dist/indexing/lexicalIndex.js";
import { SearchEngine } from "../../dist/index.js";

// Independent reference: historical canonical() + hash loop, verbatim rules.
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

const SCHEMA = {
  title: { type: "text", role: "title" },
  summary: { type: "text", role: "summary" },
  body: { type: "text", role: "body" },
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("streaming fingerprint value preservation", () => {
  const cases = [
    ["null", null],
    ["undefined", undefined],
    ["true", true],
    ["false", false],
    ["zero", 0],
    ["negative zero", -0],
    ["integer", 42],
    ["negative", -17],
    ["float", 0.1],
    ["exponent large", 1e21],
    ["exponent small", 1e-7],
    ["nan", Number.NaN],
    ["infinity", Infinity],
    ["negative infinity", -Infinity],
    ["bigint", 9007199254740993n],
    ["empty string", ""],
    ["plain string", "hello world"],
    ["raw hashed string passthrough", "{\"b\":1,\"a\":[true,null]}"],
    ["escapes", "quote \" backslash \\ newline \n tab \t cr \r bell \b form \f"],
    ["control chars", "\u0000\u0001\u001f\u007f"],
    ["unicode", "café 🎉 \u4e2d\u6587"],
    ["lone high surrogate", "\ud800x"],
    ["lone low surrogate", "x\udc00"],
    ["paired surrogates", "\ud83c\udf89"],
    ["empty array", []],
    ["empty object", {}],
    ["nested arrays", [1, [2, [3, [[]]]], "x"]],
    ["mixed array", [null, true, 1, "a", {}, [], undefined, () => 1, Symbol("s")]],
    ["key order canonical", { z: 1, a: 2, m: { y: 1, b: 2 } }],
    ["skipped object values", { keep: 1, skipU: undefined, skipF: () => 1, skipS: Symbol("s") }],
    ["numeric keys sort", { 10: "a", 2: "b", 1: "c" }],
    ["date has no keys", new Date(0)],
    ["map has no keys", new Map([["a", 1]])],
    ["set has no keys", new Set([1, 2])],
    ["typed array keys", new Uint32Array([3, 1, 2])],
    ["deep artifact-ish", { data: { terms: [["alpha", "alpha", [0, 2, 0, 3], []]], documents: [["a", 2, 3, "alpha", [], [], []]] }, format: "search-lexical-index", version: 1 }],
  ];

  test.each(cases)("matches historical fingerprint: %s", (_name, value) => {
    expect(stableStringify(value)).toBe(referenceCanonical(value));
    expect(stableFingerprint(value)).toBe(referenceFingerprint(value));
  });

  test("shared (non-cyclic) references fingerprint like duplicated subtrees", () => {
    const shared = { x: [1, 2] };
    const dag = { a: shared, b: [shared, shared] };
    expect(stableFingerprint(dag)).toBe(referenceFingerprint(dag));
    expect(stableFingerprint(dag)).toBe(stableFingerprint({ a: { x: [1, 2] }, b: [{ x: [1, 2] }, { x: [1, 2] }] }));
  });

  test("cyclic values throw the historical TypeError", () => {
    const cyclic = { list: [] };
    cyclic.list.push(cyclic);
    expect(() => stableFingerprint(cyclic)).toThrow(new TypeError("Cannot fingerprint a cyclic value"));
    expect(() => stableStringify(cyclic)).toThrow(new TypeError("Cannot fingerprint a cyclic value"));
  });

  test("chunked text feeding equals whole-text hashing at every split", () => {
    const texts = ["", "a", "héllo 🎉 \ud800 \" \\ \n", referenceCanonical({ b: [1, "x", null], a: { c: 2 } })];
    for (const text of texts) {
      const expected = stableFingerprint(text);
      expect(new CanonicalFingerprinter().updateText(text).digest()).toBe(expected);
      for (let split = 0; split <= text.length; split++) {
        const chunked = new CanonicalFingerprinter()
          .updateText(text.slice(0, split))
          .updateText(text.slice(split))
          .digest();
        expect(chunked).toBe(expected);
      }
      const byUnit = new CanonicalFingerprinter();
      for (let i = 0; i < text.length; i++) byUnit.updateText(text[i]);
      expect(byUnit.digest()).toBe(expected);
    }
  });

  test("updateValue streaming equals value fingerprint; reset restores seeds", () => {
    const value = { z: [3, 2, 1], a: "é" };
    const fingerprinter = new CanonicalFingerprinter();
    expect(fingerprinter.updateValue(value).digest()).toBe(stableFingerprint(value));
    expect(fingerprinter.reset().updateText("abc").digest()).toBe(stableFingerprint("abc"));
    expect(fingerprinter.reset().updateValue(value).digest()).toBe(stableFingerprint(value));
  });
});

describe("fingerprint differential on generated schema-v1 artifacts", () => {
  function generatedCorpus(n, seed) {
    const rand = mulberry32(seed);
    const words = ["alpha", "beta", "gamma", "network", "search", "index", "café", "🎉", "tls", "1.2", "a-b"];
    const docs = [];
    for (let i = 0; i < n; i++) {
      const pick = () => words[Math.floor(rand() * words.length)];
      const title = Array.from({ length: 1 + Math.floor(rand() * 5) }, pick).join(" ");
      const body = Array.from({ length: Math.floor(rand() * 30) }, pick).join(" ");
      const doc = {
        id: `doc-${String(i).padStart(4, "0")}`,
        title,
        summary: rand() < 0.3 ? `${pick()} ${pick()}` : "",
        body,
      };
      if (rand() < 0.2) doc.lexicalFrequency = { [pick()]: 2, [pick()]: 1 };
      if (rand() < 0.1) doc.lexicalFrequency = { ngrams: { [pick()]: 3 } };
      docs.push(doc);
    }
    return docs;
  }

  test.each([
    ["empty", 0],
    ["one", 1],
    ["few", 7],
    ["hundreds", 300],
  ])("integrity and corpus fingerprints match historical values (%s, %i docs)", (_label, n) => {
    const docs = generatedCorpus(n, 0x60d6e7ed);
    const artifact = compileLexicalIndex(docs, { schema: SCHEMA, plugins: [] });
    const integrityInput = { compatibility: artifact.compatibility, corpus: artifact.corpus, data: artifact.data };
    expect(artifact.integrity).toBe(referenceFingerprint(integrityInput));
    expect(stableFingerprint(integrityInput)).toBe(referenceFingerprint(integrityInput));
    expect(artifact.corpus.documentCount).toBe(n);
    // Round-trip through the validating parser (hashes again on load).
    expect(parseLexicalIndex(artifact).artifact.integrity).toBe(artifact.integrity);
  });

  test("corpus fingerprint collapses duplicate ids last-wins, matching load dedupe", () => {
    const docs = [
      { id: "dup", title: "first title", summary: "", body: "first body" },
      { id: "other", title: "other", summary: "", body: "body" },
      { id: "dup", title: "last title", summary: "s", body: "last body" },
    ];
    const deduped = [docs[1], docs[2]];
    expect(lexicalCorpusFingerprint(docs, SCHEMA)).toBe(lexicalCorpusFingerprint(deduped, SCHEMA));
    expect(lexicalHydrationFingerprint(docs, SCHEMA)).toBe(lexicalHydrationFingerprint(deduped, SCHEMA));
    const artifact = compileLexicalIndex(docs, { schema: SCHEMA, plugins: [] });
    expect(artifact.corpus.documentCount).toBe(2);
  });

  test("legacy-alias artifact sealed with the historical fingerprint still loads", async () => {
    const docs = generatedCorpus(12, 7);
    const artifact = compileLexicalIndex(docs, { schema: SCHEMA, plugins: [] });
    const legacy = { ...artifact, format: "search-v2-lexical-index" };
    // integrity does not cover `format`, so the historical seal remains valid.
    const parsed = parseLexicalIndex(legacy);
    expect(parsed.artifact.format).toBe("search-lexical-index");
    const engine = SearchEngine.create({ schema: SCHEMA, lexicalIndex: legacy });
    await engine.index(docs);
    expect(engine.search("alpha", { limit: 3 }).length).toBeGreaterThan(0);
  });

  test("tampered payloads and headers still fail closed with typed errors", async () => {
    const docs = generatedCorpus(6, 11);
    const artifact = compileLexicalIndex(docs, { schema: SCHEMA, plugins: [] });

    const tamperedIntegrity = { ...artifact, integrity: "0000000000000000" };
    expect(() => parseLexicalIndex(tamperedIntegrity)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );

    const tamperedData = structuredClone(artifact);
    tamperedData.data.terms[0][2].push(999);
    expect(() => parseLexicalIndex(tamperedData)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );

    const tamperedCorpus = structuredClone(artifact);
    tamperedCorpus.corpus.fingerprint = "ffffffffffffffff";
    expect(() => parseLexicalIndex(tamperedCorpus)).toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );

    const futureVersion = { ...artifact, version: 2 };
    expect(() => parseLexicalIndex(futureVersion)).toThrow(
      expect.objectContaining({ name: "ArtifactVersionError" })
    );

    const engine = SearchEngine.create({ schema: SCHEMA, lexicalIndex: tamperedIntegrity });
    await expect(engine.index(docs)).rejects.toThrow(
      expect.objectContaining({ name: "ArtifactValidationError" })
    );
  });
});

describe("sparse / exotic array historical semantics (review must-fix 1)", () => {
  test("holes join as empty slots exactly like historical map+join", () => {
    const sparse = new Array(3);
    sparse[1] = 7;
    const nested = { a: [1, , 3], b: [[,]], c: new Array(2) };
    for (const value of [sparse, nested, [,], [, ,], [undefined, , null]]) {
      expect(stableStringify(value)).toBe(referenceCanonical(value));
      expect(stableFingerprint(value)).toBe(referenceFingerprint(value));
      // Internal consistency: fingerprint equals hashing the retained stringify form.
      expect(stableFingerprint(value)).toBe(stableFingerprint(stableStringify(value)));
    }
    expect(stableStringify(sparse)).toBe("[,7,]");
  });

  test("null-prototype arrays throw like historical; null-prototype objects work", () => {
    const arr = [1, 2];
    Object.setPrototypeOf(arr, null);
    expect(() => stableFingerprint(arr)).toThrow(TypeError);
    expect(() => stableFingerprint(arr)).toThrow(/map is not a function/);
    expect(() => referenceFingerprint(arr)).toThrow(/map is not a function/);
    const obj = Object.create(null);
    obj.b = 1;
    obj.a = [2];
    expect(stableFingerprint(obj)).toBe(referenceFingerprint(obj));
  });

  test("own overridden map follows the historical fallback", () => {
    const arr = [1, 2, 3];
    arr.map = () => ["OVERRIDDEN"];
    expect(stableFingerprint(arr)).toBe(referenceFingerprint(arr));
  });

  test("patched Array.prototype.map is honored historically, then restored cleanly", () => {
    const original = Array.prototype.map;
    Array.prototype.map = function () {
      return ["PATCHED"];
    };
    try {
      expect(stableFingerprint([1, 2, 3])).toBe(referenceFingerprint([1, 2, 3]));
    } finally {
      Array.prototype.map = original;
    }
    expect(stableFingerprint([1, 2, 3])).toBe(referenceFingerprint([1, 2, 3]));
  });

  test("length-mutating getters snapshot length once like map", () => {
    const makeShrink = () => {
      const a = [10, 20, 30];
      Object.defineProperty(a, "0", {
        enumerable: true,
        configurable: true,
        get() {
          a.length = 1;
          return 10;
        },
      });
      return a;
    };
    const makeGrow = () => {
      const a = [10, 20];
      Object.defineProperty(a, "0", {
        enumerable: true,
        configurable: true,
        get() {
          a.push(30, 40);
          return 10;
        },
      });
      return a;
    };
    expect(stableFingerprint(makeShrink())).toBe(referenceFingerprint(makeShrink()));
    expect(stableFingerprint(makeShrink())).toBe(stableFingerprint("[10,,]"));
    expect(stableFingerprint(makeGrow())).toBe(referenceFingerprint(makeGrow()));
    expect(stableFingerprint(makeGrow())).toBe(stableFingerprint("[10,20]"));
  });

  test("dense proxy arrays fingerprint like their targets", () => {
    const target = [1, "x", [2, 3]];
    const proxy = new Proxy(target, {});
    expect(stableFingerprint(proxy)).toBe(referenceFingerprint(proxy));
    expect(stableFingerprint(proxy)).toBe(stableFingerprint(target));
  });

  test("seeded sparse fuzz matches historical impl (2000 cases)", () => {
    const rand = mulberry32(0xc0ffee);
    const gen = (depth) => {
      const r = rand();
      if (depth <= 0 || r < 0.35) {
        return [null, true, 1.5, "s", 7][Math.floor(rand() * 5)];
      }
      if (r < 0.7) {
        const len = Math.floor(rand() * 6);
        const arr = new Array(len);
        for (let i = 0; i < len; i++) {
          if (rand() < 0.7) arr[i] = gen(depth - 1);
        }
        return arr;
      }
      const obj = {};
      const keys = Math.floor(rand() * 4);
      for (let i = 0; i < keys; i++) obj[`k${Math.floor(rand() * 3)}`] = gen(depth - 1);
      return obj;
    };
    for (let i = 0; i < 2000; i++) {
      const value = gen(3);
      expect(stableFingerprint(value)).toBe(referenceFingerprint(value));
    }
  });
});
