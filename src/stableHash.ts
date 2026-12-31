/**
 * Small deterministic, browser-safe canonical serializer and 64-bit
 * fingerprint. This is compatibility/corruption detection, not a
 * cryptographic authenticity primitive.
 *
 * `stableFingerprint` streams the canonical serialization into the hash in
 * bounded chunks instead of materializing the whole canonical text (and the
 * intermediate per-level join strings) first. The emitted code-unit sequence
 * — and therefore every fingerprint value — is identical to the historical
 * serialize-then-hash implementation for every input, including legacy
 * schema-v1 artifacts, because both walk the same canonical rules below.
 * `stableStringify` keeps its original materializing implementation; it is
 * the reference form the streaming path must (and differential-tests do)
 * match exactly.
 */

function canonical(value: unknown, seen: Set<object>): string {
  if (value == null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value !== "object") return "null";
  if (seen.has(value)) throw new TypeError("Cannot fingerprint a cyclic value");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonical(item, seen)).join(",")}]`;
    }
    const rec = value as Record<string, unknown>;
    const fields: string[] = [];
    for (const key of Object.keys(rec).sort()) {
      const item = rec[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      fields.push(`${JSON.stringify(key)}:${canonical(item, seen)}`);
    }
    return `{${fields.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function stableStringify(value: unknown): string {
  return canonical(value, new Set());
}

const HASH_SEED_A = 0x811c9dc5;
const HASH_SEED_B = 0x9e3779b9;
/** Native `Array.prototype.map` at module load; arrays whose `map` differs take the historical fallback in `writeCanonical`. */
const NATIVE_ARRAY_MAP = Array.prototype.map;

/**
 * Incremental form of the historical fingerprint hash.
 *
 * Feed canonical text with `updateText` in any chunking (including one code
 * unit at a time, or splitting a surrogate pair across chunks): the digest
 * equals hashing the concatenation. Feed whole values with `updateValue` to
 * stream their canonical serialization without materializing it. A
 * fingerprinter that throws mid-`updateValue` (cyclic value) has partial
 * state and must be reset or discarded before reuse.
 */
export class CanonicalFingerprinter {
  private a = HASH_SEED_A;
  private b = HASH_SEED_B;

  updateText(text: string): this {
    let a = this.a;
    let b = this.b;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      a = Math.imul(a ^ code, 0x01000193) >>> 0;
      b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
      b = ((b << 13) | (b >>> 19)) >>> 0;
    }
    this.a = a;
    this.b = b;
    return this;
  }

  updateValue(value: unknown): this {
    writeCanonical(this, value, new Set());
    return this;
  }

  digest(): string {
    return `${this.a.toString(16).padStart(8, "0")}${this.b.toString(16).padStart(8, "0")}`;
  }

  reset(): this {
    this.a = HASH_SEED_A;
    this.b = HASH_SEED_B;
    return this;
  }
}

function writeCanonical(hasher: CanonicalFingerprinter, value: unknown, seen: Set<object>): void {
  if (value == null) {
    hasher.updateText("null");
    return;
  }
  if (typeof value === "string") {
    hasher.updateText(JSON.stringify(value));
    return;
  }
  if (typeof value === "boolean") {
    hasher.updateText(value ? "true" : "false");
    return;
  }
  if (typeof value === "number") {
    hasher.updateText(Number.isFinite(value) ? JSON.stringify(value) : "null");
    return;
  }
  if (typeof value === "bigint") {
    hasher.updateText(JSON.stringify(String(value)));
    return;
  }
  if (typeof value !== "object") {
    hasher.updateText("null");
    return;
  }
  if (seen.has(value)) throw new TypeError("Cannot fingerprint a cyclic value");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      // Historical semantics are defined by `value.map(...).join(",")`:
      // length is snapshotted once by `map`, holes (absent indices, incl.
      // indices deleted by length-mutating getters) invoke no callback and
      // join as empty slots, and a missing/non-function `map` (e.g.
      // null-prototype arrays) throws. Replicate all three while streaming
      // the dense/native case; arrays with an own/patched `map` fall back
      // to the historical materializing form for that array only, so the
      // fingerprint stays bit-identical to `hash(stableStringify(v))` for
      // every input the historical algorithm accepts. Adversarial proxies
      // whose traps mutate between reads remain fail-closed/divergent in
      // trap-call order only — no in-repo input can be sparse or proxied.
      const mapFn = (value as { map?: unknown }).map;
      if (typeof mapFn !== "function") throw new TypeError("value.map is not a function");
      if (mapFn !== NATIVE_ARRAY_MAP) {
        const mapped = (mapFn as (cb: (item: unknown) => string) => unknown).call(value, (item) =>
          canonical(item, seen)
        );
        hasher.updateText(`[${(mapped as { join: (sep: string) => string }).join(",")}]`);
        return;
      }
      const length = value.length;
      hasher.updateText("[");
      for (let i = 0; i < length; i++) {
        if (i > 0) hasher.updateText(",");
        if (i in value) writeCanonical(hasher, value[i], seen);
      }
      hasher.updateText("]");
      return;
    }
    const rec = value as Record<string, unknown>;
    hasher.updateText("{");
    let first = true;
    for (const key of Object.keys(rec).sort()) {
      const item = rec[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      if (!first) hasher.updateText(",");
      first = false;
      hasher.updateText(JSON.stringify(key));
      hasher.updateText(":");
      writeCanonical(hasher, item, seen);
    }
    hasher.updateText("}");
  } finally {
    seen.delete(value);
  }
}

/**
 * Fingerprint a value without materializing its canonical text. When the
 * caller already holds canonical text (stored bytes decoded to a string),
 * pass the string: it is hashed in place, exactly as the historical
 * string fast path did, and never re-serialized.
 */
export function stableFingerprint(value: unknown): string {
  const hasher = new CanonicalFingerprinter();
  if (typeof value === "string") hasher.updateText(value);
  else writeCanonical(hasher, value, new Set());
  return hasher.digest();
}
