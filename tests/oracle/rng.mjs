/**
 * Deterministic randomness for the correctness-oracle harness.
 * Same mulberry32 family as benchmarks/memory/lib/generate.mjs and the
 * existing equivalence tests so seeds stay comparable across suites.
 * No Math.random anywhere in this harness: every corpus/query is a pure
 * function of its seed.
 */

export function mulberry32(seed) {
  let value = seed >>> 0;
  return () => {
    value |= 0;
    value = (value + 0x6d2b79f5) | 0;
    let next = Math.imul(value ^ (value >>> 15), 1 | value);
    next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

/** Alpha-only short code token, e.g. qaaa, qaab. Digits avoided: prefix code rejects digit tokens. */
export function codeToken(index) {
  let value = index;
  let suffix = "";
  for (let i = 0; i < 3; i++) {
    suffix = String.fromCharCode(97 + (value % 26)) + suffix;
    value = Math.floor(value / 26);
  }
  return `q${suffix}`;
}

/** Deterministic Fisher-Yates shuffle on a copy. */
export function permuted(items, seed) {
  const out = [...items];
  const rng = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function dedupeQueries(rawQueries) {
  const seen = new Set();
  const out = [];
  for (const raw of rawQueries) {
    const query = String(raw || "").trim().toLowerCase();
    if (query.length < 1 || seen.has(query)) continue;
    seen.add(query);
    out.push(query);
  }
  return out;
}
