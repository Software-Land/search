/**
 * Open-addressing typed-array hash table (Phase 2 builder replacement).
 *
 * Replaces the JS Map in the Phase 1 prototype builder for the per-slot
 * grouping loop. Keys are u32 hashes; values are i32 (feature-set id + 1
 * encoding is unnecessary — empty slots are marked by vals[i] < 0).
 * Collision resolution is linear probing with full verification by the
 * caller (`equals`), so hash collisions can never merge distinct fact
 * tuples. Growth doubles capacity and rehashes from the stored hash keys
 * (no verifier needed on rehash: (hash,id) pairs move verbatim).
 *
 * Determinism: feature-set ids are assigned by first occurrence in slot
 * order by the caller, independent of table layout/rehash timing, so the
 * typed builder produces byte-identical group tables to the Map builder.
 */
export type TypedHashStats = {
  capacity: number;
  inserts: number;
  probes: number;
  grows: number;
  maxProbeRun: number;
};

function nextPow2(v: number): number {
  let p = 16;
  while (p < v) p <<= 1;
  return p;
}

export class TypedHashTable {
  private hashes: Uint32Array;
  private vals: Int32Array;
  private used = 0;
  private probes = 0;
  private grows = 0;
  private maxProbeRun = 0;

  constructor(expectedEntries = 16) {
    const cap = nextPow2(Math.max(16, expectedEntries * 2));
    this.hashes = new Uint32Array(cap);
    this.vals = new Int32Array(cap).fill(-1);
  }

  get capacity(): number { return this.hashes.length; }
  get size(): number { return this.used; }

  stats(): TypedHashStats {
    return { capacity: this.hashes.length, inserts: this.used, probes: this.probes, grows: this.grows, maxProbeRun: this.maxProbeRun };
  }

  private grow(): void {
    const oldHashes = this.hashes;
    const oldVals = this.vals;
    const cap = oldHashes.length * 2;
    this.hashes = new Uint32Array(cap);
    this.vals = new Int32Array(cap).fill(-1);
    const mask = cap - 1;
    for (let i = 0; i < oldHashes.length; i++) {
      const v = oldVals[i] as number;
      if (v < 0) continue;
      const h = oldHashes[i] as number;
      let s = h & mask;
      while ((this.vals[s] as number) >= 0) s = (s + 1) & mask;
      this.hashes[s] = h;
      this.vals[s] = v;
    }
    this.grows++;
  }

  /** Grow if the next insert would exceed ~0.7 load. Call before probing. */
  ensureForInsert(): void {
    if ((this.used + 1) * 10 > this.hashes.length * 7) this.grow();
  }

  /** Low-level slot access for hot loops that inline probing (no closure). */
  slotFor(hash: number): number { return (hash >>> 0) & (this.hashes.length - 1); }
  hashAt(slot: number): number { return this.hashes[slot] as number; }
  valAt(slot: number): number { return this.vals[slot] as number; }
  nextSlot(slot: number): number { return (slot + 1) & (this.hashes.length - 1); }
  setSlot(slot: number, hash: number, value: number): void {
    this.hashes[slot] = hash >>> 0;
    this.vals[slot] = value;
    this.used++;
  }

  /**
   * Find value for `hash` whose stored value satisfies `equals`, else insert
   * `value` (lazily produced by makeValue only on insert) and return it.
   * `equals` receives candidate stored values with the same hash.
   */
  getOrInsert(hash: number, equals: (storedValue: number) => boolean, makeValue: () => number): number {
    // Grow before probing when load would exceed ~0.7 after this insert.
    if ((this.used + 1) * 10 > this.hashes.length * 7) this.grow();
    const mask = this.hashes.length - 1;
    let s = (hash >>> 0) & mask;
    let run = 0;
    for (;;) {
      run++; this.probes++;
      if (run > this.maxProbeRun) this.maxProbeRun = run;
      const v = this.vals[s] as number;
      if (v < 0) {
        const value = makeValue();
        this.hashes[s] = hash >>> 0;
        this.vals[s] = value;
        this.used++;
        return value;
      }
      if ((this.hashes[s] as number) === (hash >>> 0) && equals(v)) return v;
      s = (s + 1) & mask;
    }
  }
}
