/**
 * Randomized differential tests: every indexed primitive is compared
 * against the legacy Set/scan semantics reimplemented here from the
 * pre-change code (baseline 0768688). `suggestTypoForms` with a plain Set
 * still runs the legacy scan in production code and serves as an oracle
 * for the segment-indexed `VocabLookup` path.
 */
import { VocabLookup } from "../../dist/query/vocabLookup.js";
import { suggestTypoForms } from "../../dist/query/analyze.js";
import {
  compoundSpellSegment,
  salvageContainedTerm,
} from "../../dist/query/analyzeRepair.js";
import {
  allowPrefixMatch,
  DEFAULT_STOP,
  levenshtein,
} from "../../dist/text/text.js";
import { isAllDigitToken } from "../../dist/text/versionForms.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABETS = ["abc", "abcdefgh", "abcdefghijklmnopqrstuvwxyz", "abcd0123", "aab"];

function randomWord(rnd, alphabet, maxLen) {
  const len = Math.floor(rnd() * (maxLen + 1));
  let w = "";
  for (let i = 0; i < len; i++) w += alphabet[Math.floor(rnd() * alphabet.length)];
  return w;
}

function applyEdits(rnd, word, alphabet, edits) {
  let w = word;
  for (let e = 0; e < edits; e++) {
    const op = Math.floor(rnd() * 3);
    if (op === 0 && w.length > 0) {
      const i = Math.floor(rnd() * w.length);
      w = w.slice(0, i) + alphabet[Math.floor(rnd() * alphabet.length)] + w.slice(i + 1);
    } else if (op === 1) {
      const i = Math.floor(rnd() * (w.length + 1));
      w = w.slice(0, i) + alphabet[Math.floor(rnd() * alphabet.length)] + w.slice(i);
    } else if (w.length > 0) {
      const i = Math.floor(rnd() * w.length);
      w = w.slice(0, i) + w.slice(i + 1);
    }
  }
  return w;
}

// --- Legacy references (pre-change semantics, baseline 0768688) ---

function legacyHasVocabularyPrefix(token, set) {
  const t = String(token || "");
  if (t.length < 4) return false;
  for (const w of set) {
    if (typeof w === "string" && w.length > t.length && w.startsWith(t)) return true;
  }
  return false;
}

function legacyPrefixCompletions(prefix, vocab) {
  const t = String(prefix || "");
  if (t.length < 4) return [];
  if (isAllDigitToken(t) || /\d/.test(t)) return [];
  if (DEFAULT_STOP.has(t)) return [];
  const out = [];
  for (const w of vocab) {
    if (typeof w !== "string" || !/^[a-z]+$/.test(w)) continue;
    if (w.length <= t.length) continue;
    if (!allowPrefixMatch(t, w)) continue;
    out.push(w);
    if (out.length > 48) return [];
  }
  out.sort();
  return out;
}

function legacyLexiconWords(set, { min = 5, max = 18, cap = 400 } = {}) {
  const out = [];
  for (const w of set) {
    if (typeof w !== "string") continue;
    if (w.length >= min && w.length <= max && !/^\d+$/.test(w)) out.push(w);
  }
  out.sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  return cap > 0 ? out.slice(0, cap) : out;
}

function legacyIsNearSingleLexiconWord(token, lexicon) {
  const t = String(token || "");
  if (t.length < 6) return false;
  for (const w of lexicon) {
    if (typeof w !== "string" || w.length < 6) continue;
    if (w.startsWith(t) || (t.startsWith(w) && t.length - w.length <= 3)) return true;
    const longer = Math.max(w.length, t.length);
    const shorter = Math.min(w.length, t.length);
    if (longer - shorter <= 3 && shorter / longer >= 0.7 && levenshtein(t, w) <= 3) return true;
  }
  return false;
}

// --- Battery ---

describe("indexed primitives vs legacy scan semantics (seeded randomized)", () => {
  test("membership, prefix, completions, lexiconWords, spelling, near-word, compound, salvage", () => {
    const ROUNDS = 100;
    for (let round = 0; round < ROUNDS; round++) {
      const rnd = mulberry32(0x9e3779b9 + round * 7919);
      const alphabet = ALPHABETS[Math.floor(rnd() * ALPHABETS.length)];
      const vocab = [];
      const vocabSize = Math.floor(rnd() * 180);
      for (let i = 0; i < vocabSize; i++) vocab.push(randomWord(rnd, alphabet, 14));
      vocab.push("testalpha", "testbeta", "testgamma", "searching", "searchhh", "abc12345", "12345", "aaaaaa", "ababab", "application", "security", "kubernetes");
      const set = new Set(vocab);
      const lookup = new VocabLookup(vocab);
      const ctx = `round=${round} alphabet=${alphabet}`;

      for (let p = 0; p < 10; p++) {
        const probe = rnd() < 0.5 && vocab.length
          ? applyEdits(rnd, vocab[Math.floor(rnd() * vocab.length)], alphabet, Math.floor(rnd() * 3))
          : randomWord(rnd, alphabet, 9);
        expect({ ctx, probe, got: lookup.has(probe) }).toEqual({ ctx, probe, got: set.has(probe) });
        expect(lookup.hasVocabularyPrefix(probe)).toBe(legacyHasVocabularyPrefix(probe, set));
        expect(lookup.hasNearSingleWord(probe)).toBe(legacyIsNearSingleLexiconWord(probe, set));
      }
      for (const pre of ["test", "sear", "aaaa", "abc", "abcd", "zzzz", "testa", "", "ab1c", "appl"]) {
        expect(lookup.prefixCompletions(pre)).toEqual(legacyPrefixCompletions(pre, set));
      }
      for (const opts of [{}, { min: 7, max: 24 }, { min: 3, max: 6, cap: 5 }, { min: 5, max: 18, cap: 0 }]) {
        expect(lookup.lexiconWords(opts)).toEqual(legacyLexiconWords(set, opts));
      }
      const queries = [];
      for (let q = 0; q < 18; q++) {
        if (vocab.length && rnd() < 0.75) {
          queries.push(applyEdits(rnd, vocab[Math.floor(rnd() * vocab.length)], alphabet, Math.floor(rnd() * 4)));
        } else {
          queries.push(randomWord(rnd, alphabet, 14));
        }
      }
      queries.push("", "a", "ab", "abc", "abcd", "abcde", "abcdef", "abcdefg", "searchhhh", "aaaaaa", "abc12346", "12345", "ab12c");
      for (const q of queries) {
        expect(suggestTypoForms(q, lookup)).toEqual(suggestTypoForms(q, set));
      }
      const longWords = ["application", "security", "kubernetes", "container", "platform", "network", "searching", "testinghouse"];
      const longSet = new Set([...vocab.filter((w) => w.length >= 5), ...longWords]);
      const longLookup = new VocabLookup(longSet);
      for (let q = 0; q < 6; q++) {
        const glued = applyEdits(
          rnd,
          longWords[Math.floor(rnd() * longWords.length)] + longWords[Math.floor(rnd() * longWords.length)],
          alphabet,
          Math.floor(rnd() * 3)
        );
        expect(compoundSpellSegment(glued, longLookup)).toEqual(compoundSpellSegment(glued, longSet));
        const junk = randomWord(rnd, "qxz", 6) + longWords[Math.floor(rnd() * longWords.length)] + randomWord(rnd, "qxz", 5);
        expect(
          salvageContainedTerm(junk, { lexicon: longLookup, configuredConceptKeys: ["kubernetes", "appsec"] })
        ).toEqual(
          salvageContainedTerm(junk, { lexicon: longSet, configuredConceptKeys: ["kubernetes", "appsec"] })
        );
      }
    }
  }, 60000);

  test("segment completeness: every <=2-edit neighbour in band is considered (exhaustive small alphabet)", () => {
    // All words over {a,b} up to length 7 containing a spread of shapes;
    // every query within 2 edits of some word must match the legacy scan.
    const vocab = [];
    const gen = (prefix, left) => {
      if (left === 0) { if (prefix.length >= 3) vocab.push(prefix); return; }
      gen(prefix + "a", left - 1);
      gen(prefix + "b", left - 1);
    };
    for (let len = 3; len <= 6; len++) gen("", len);
    vocab.push("aaaaaaa", "bbbbbbbb", "aabbaabb", "abc12345", "security", "application");
    const set = new Set(vocab);
    const lookup = new VocabLookup(vocab);
    const rnd = mulberry32(12345);
    for (let i = 0; i < 600; i++) {
      const base = vocab[Math.floor(rnd() * vocab.length)];
      const q = applyEdits(rnd, base, "abc", Math.floor(rnd() * 3));
      expect(suggestTypoForms(q, lookup)).toEqual(suggestTypoForms(q, set));
    }
    // Untouched exact words (distance 0) never suggest themselves.
    for (const w of vocab) {
      const hits = suggestTypoForms(w, lookup);
      expect(hits.some((h) => h.provenance === "edit-distance" && h.form === w)).toBe(false);
    }
  });
});
