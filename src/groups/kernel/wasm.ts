/**
 * WASM kernel (Phase 5, workstream J start) — production-candidate mirror
 * of the TS reference kernel over the measured hot loops: FNV hashing,
 * banded signature key, fx10000 Q6 score, the chunked open-addressing
 * feature-dedup builder loop, and bitmap word ops for discovery.
 *
 * Source: kernel/wasm/kernel.rs (single-file Rust, no crates, zero npm
 * deps; rustc → wasm32-unknown-unknown). Bytes are base64-embedded in
 * kernel/wasm/wasmBytes.ts (regenerate with kernel/wasm/build.sh) so
 * loading is a plain WebAssembly.instantiate on bytes — no file fetch,
 * no instantiateStreaming (CSP-friendly).
 *
 * Shared layout: one linear memory; scratch row/out at offset 0, then
 * 8-byte-aligned regions for facts / hash table / reps / outputs carved
 * per build session by this wrapper. Deterministic integer math only.
 *
 * Failure handling: any detection/instantiation failure (no WebAssembly,
 * no instantiateSync — e.g. browsers without it — CSP-blocked, corrupt
 * bytes) yields null and callers fall back to the TS kernel. The WASM
 * build is used only when a caller explicitly passes wasmKernel (or
 * createWasmKernel()); tsKernel remains the default everywhere.
 * Semantics must match kernel.ts bit-for-bit (self-test block 13).
 * One instance must not interleave a build session with bitmap staging
 * (shared scratch regions); use separate instances if ever needed.
 */
import {
  compareWithinScore,
  DEFAULT_WEIGHTS_Q6,
  scoreQ6FromFacts as tsScoreQ6,
  type GroupKernel,
  type ScoreWeightsQ6,
  type WasmBuildSession,
} from "./kernel.js";
import { EVIDENCE_FACT_COUNT } from "../types.js";
import { WASM_KERNEL_BASE64 } from "./wasm/wasmBytes.js";

export const WASM_ABI_VERSION = 2 as const;

type WasmExports = {
  memory: { buffer: ArrayBuffer; grow: (pages: number) => number };
  hash_facts: (factsPtr: number, slot: number, factCount: number) => number;
  hash_retrieval: (factsPtr: number, slot: number, factCount: number) => number;
  signature_key: (factsPtr: number, slot: number, factCount: number, outPtr: number) => void;
  score_q6: (factsPtr: number, slot: number, factCount: number) => number;
  build_chunk: (
    factsPtr: number, slotCount: number, factCount: number,
    hashesPtr: number, valsPtr: number, tableCap: number,
    repsPtr: number, slotFeaturePtr: number, retrievalHashesPtr: number,
    startSlot: number, chunkSlots: number, outPtr: number,
  ) => number;
  words_or_into: (dstPtr: number, srcPtr: number, startWord: number, wordCount: number) => void;
  words_or: (dstPtr: number, aPtr: number, bPtr: number, wordCount: number) => void;
  words_popcount: (ptr: number, startWord: number, wordCount: number) => number;
  words_first_set: (ptr: number, wordCount: number, startBit: number) => number;
};

type WasmGlobal = {
  Module?: new (bytes: Uint8Array) => unknown;
  Instance?: new (module: unknown, imports: Record<string, unknown>) => { exports: WasmExports };
};

function wasmGlobal(): WasmGlobal | null {
  const g = globalThis as unknown as { WebAssembly?: WasmGlobal };
  return g.WebAssembly ?? null;
}

function decodeBase64(b64: string): Uint8Array {
  // Buffer-free decoder (works in browsers and Node): atob when present,
  // else a manual decode. Bytes are ~3KB, cost is irrelevant.
  const g = globalThis as unknown as { atob?: (s: string) => string; Buffer?: { from: (s: string, enc: string) => Uint8Array } };
  if (g.Buffer) return g.Buffer.from(b64, "base64");
  const bin = g.atob ? g.atob(b64) : "";
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const ROW_OFF = 0; // 27 i32 scratch row (108 bytes)
const OUT_OFF = 128; // [featureCount, probes] i32
const SIG_OFF = 144; // 4 u32 signature words
const STAGE_A_OFF = 256; // bitmap staging (words)
const STAGE_B_OFF = 256 + 65536 * 4; // second bitmap staging region
const BUILD_BASE = 1024; // build regions start here (8-aligned)

function nextPow2(v: number): number {
  let p = 16;
  while (p < v) p <<= 1;
  return p;
}

class WasmKernelImpl implements GroupKernel {
  readonly compareWithinScore = compareWithinScore;
  private readonly ex: WasmExports;
  /** Interleave guard: one instance shares linear-memory scratch between
   *  builder sessions and bitmap staging; overlapping use would corrupt
   *  silently, so bitmap ops throw while a build session is active (and a
   *  second build session cannot start until finish()). */
  private buildActive = false;

  constructor(exports_: WasmExports) {
    this.ex = exports_;
  }

  private i32View(): Int32Array {
    return new Int32Array(this.ex.memory.buffer);
  }

  private u32View(): Uint32Array {
    return new Uint32Array(this.ex.memory.buffer);
  }

  private u8View(): Uint8Array {
    return new Uint8Array(this.ex.memory.buffer);
  }

  private ensureBytes(n: number): void {
    const cur = this.ex.memory.buffer.byteLength;
    if (n <= cur) return;
    const pages = Math.ceil((n - cur) / 65536);
    this.ex.memory.grow(pages);
  }

  private copyRow(facts: Int32Array, slot: number): void {
    const view = this.i32View();
    const src = slot * EVIDENCE_FACT_COUNT;
    for (let i = 0; i < EVIDENCE_FACT_COUNT; i++) view[ROW_OFF / 4 + i] = facts[src + i] as number;
  }

  hashFacts(facts: Int32Array, slot: number): number {
    this.copyRow(facts, slot);
    return this.ex.hash_facts(ROW_OFF, 0, EVIDENCE_FACT_COUNT) >>> 0;
  }

  hashRetrieval(facts: Int32Array, slot: number): number {
    this.copyRow(facts, slot);
    return this.ex.hash_retrieval(ROW_OFF, 0, EVIDENCE_FACT_COUNT) >>> 0;
  }

  signatureKey128(facts: Int32Array, slot: number, out: Uint32Array, outOff: number): void {
    this.copyRow(facts, slot);
    this.ex.signature_key(ROW_OFF, 0, EVIDENCE_FACT_COUNT, SIG_OFF);
    const view = this.u32View();
    for (let i = 0; i < 4; i++) out[outOff + i] = view[SIG_OFF / 4 + i] as number;
  }

  scoreQ6FromFacts(facts: Int32Array, slot: number, w: ScoreWeightsQ6 = DEFAULT_WEIGHTS_Q6): number {
    // WASM mirror is specialized to the default weights; any custom
    // weights object falls back to the TS implementation (exact).
    if (w !== DEFAULT_WEIGHTS_Q6) return tsScoreQ6(facts, slot, w);
    this.copyRow(facts, slot);
    return this.ex.score_q6(ROW_OFF, 0, EVIDENCE_FACT_COUNT) | 0;
  }

  beginBuild(facts: Int32Array): WasmBuildSession {
    if (this.buildActive) throw new Error("wasm kernel: build session already active (shared linear memory; call finish() first)");
    this.buildActive = true;
    let hashesOff = 0, valsOff = 0, repsOff = 0, slotFeatureOff = 0, retrievalOff = 0;
    let slots = 0;
    try {
      slots = Math.floor(facts.length / EVIDENCE_FACT_COUNT);
      const cap = nextPow2(Math.max(16, slots * 2));
      const factsBytes = facts.byteLength;
      hashesOff = BUILD_BASE + factsBytes;
      valsOff = hashesOff + cap * 4;
      repsOff = valsOff + cap * 4;
      slotFeatureOff = repsOff + Math.max(16, slots) * 4;
      retrievalOff = slotFeatureOff + Math.max(16, slots) * 4;
      const total = retrievalOff + Math.max(16, slots) * 4;
      this.ensureBytes(total);
      // Stage facts (respects byteOffset of views).
      this.u8View().set(new Uint8Array(facts.buffer, facts.byteOffset, facts.byteLength), BUILD_BASE);
      const i32 = this.i32View();
      i32.fill(-1, valsOff / 4, valsOff / 4 + cap);
      i32.fill(0, repsOff / 4, repsOff / 4 + slots);
      i32.fill(0, slotFeatureOff / 4, slotFeatureOff / 4 + slots);
      i32[OUT_OFF / 4] = 0;
      i32[OUT_OFF / 4 + 1] = 0;
    } catch (e) {
      // Setup failed before a session exists: never leave the guard locked
      // (the instance may be the cached wasmKernelOrNull() singleton).
      this.buildActive = false;
      throw e;
    }
    const cap = nextPow2(Math.max(16, slots * 2));
    let next = 0;
    const ex = this.ex;
    const chunk = (n: number): number => {
      if (next >= slots) return next;
      const ret = ex.build_chunk(
        BUILD_BASE, slots, EVIDENCE_FACT_COUNT,
        hashesOff, valsOff, cap,
        repsOff, slotFeatureOff, retrievalOff,
        next, Math.max(1, n | 0), OUT_OFF,
      );
      if (ret < 0) {
        const bad = -ret - 2;
        this.buildActive = false;
        throw new Error(
          `invalid fact tuple at slot ${bad}: negative occurrence/equivOcc or order facts not in {0,1} (wasm builder validation)`,
        );
      }
      next = ret;
      return next;
    };
    const finish = () => {
      this.buildActive = false;
      const view = this.i32View();
      const featureCount = view[OUT_OFF / 4] as number;
      const probes = view[OUT_OFF / 4 + 1] as number;
      const slotFeature = Int32Array.from(view.subarray(slotFeatureOff / 4, slotFeatureOff / 4 + slots));
      const reps: number[] = [];
      for (let i = 0; i < featureCount; i++) reps.push(view[repsOff / 4 + i] as number);
      const retrievalHashes = Uint32Array.from(this.u32View().subarray(retrievalOff / 4, retrievalOff / 4 + slots));
      return { slotFeature, reps, featureCount, probes, retrievalHashes };
    };
    return { chunk, finish };
  }

  wordsOrInto(dst: Uint32Array, dstOffWords: number, src: Uint32Array, srcOffWords: number, wordCount: number): void {
    if (this.buildActive) throw new Error("wasm kernel: bitmap op during active build session (shared linear memory)");
    // Stage src in A, dst in B (chunked at 64K words), OR in wasm, copy back.
    let done = 0;
    while (done < wordCount) {
      const n = Math.min(wordCount - done, 65536);
      this.ensureBytes(STAGE_B_OFF + n * 4);
      this.u32View().set(src.subarray(srcOffWords + done, srcOffWords + done + n), STAGE_A_OFF / 4);
      this.u32View().set(dst.subarray(dstOffWords + done, dstOffWords + done + n), STAGE_B_OFF / 4);
      this.ex.words_or_into(STAGE_B_OFF, STAGE_A_OFF, 0, n);
      dst.set(this.u32View().subarray(STAGE_B_OFF / 4, STAGE_B_OFF / 4 + n), dstOffWords + done);
      done += n;
    }
  }

  wordsPopcount(words: Uint32Array, startWord: number, wordCount: number): number {
    if (this.buildActive) throw new Error("wasm kernel: bitmap op during active build session (shared linear memory)");
    let total = 0;
    let done = 0;
    while (done < wordCount) {
      const n = Math.min(wordCount - done, 65536);
      this.ensureBytes(STAGE_A_OFF + n * 4);
      this.u32View().set(words.subarray(startWord + done, startWord + done + n), STAGE_A_OFF / 4);
      total = (total + this.ex.words_popcount(STAGE_A_OFF, 0, n)) >>> 0;
      done += n;
    }
    return total;
  }

  wordsFirstSet(words: Uint32Array, wordCount: number, startBit: number): number {
    if (this.buildActive) throw new Error("wasm kernel: bitmap op during active build session (shared linear memory)");
    // Per-chunk relative start: an absolute startBit inside a later chunk
    // must not let earlier chunks (searched from 0) return early bits.
    let doneWords = 0;
    while (doneWords < wordCount) {
      const n = Math.min(wordCount - doneWords, 65536);
      const relStart = startBit - doneWords * 32;
      if (relStart < n * 32) {
        this.ensureBytes(STAGE_A_OFF + n * 4);
        this.u32View().set(words.subarray(doneWords, doneWords + n), STAGE_A_OFF / 4);
        const rel = this.ex.words_first_set(STAGE_A_OFF, n, Math.max(0, relStart));
        if (rel >= 0) return doneWords * 32 + rel;
      }
      doneWords += n;
    }
    return -1;
  }
}

/**
 * Create a WASM kernel synchronously via the WebAssembly.Module/Instance
 * constructors (sync compilation; instantiateSync was removed in Node 24).
 * Returns null on any failure — callers fall back to TS.
 */
export function createWasmKernel(): GroupKernel | null {
  try {
    const wa = wasmGlobal();
    if (!wa || typeof wa.Module !== "function" || typeof wa.Instance !== "function") return null;
    const bytes = decodeBase64(WASM_KERNEL_BASE64);
    const instance = new wa.Instance(new wa.Module(bytes), {});
    return new WasmKernelImpl(instance.exports);
  } catch {
    return null;
  }
}

let cached: GroupKernel | null | undefined;
export function wasmKernelOrNull(): GroupKernel | null {
  if (cached === undefined) cached = createWasmKernel();
  return cached;
}

export type WasmKernelStatus = {
  abiVersion: typeof WASM_ABI_VERSION;
  built: boolean;
  reason: string;
};

export function wasmKernelStatus(): WasmKernelStatus {
  const k = wasmKernelOrNull();
  return k
    ? { abiVersion: WASM_ABI_VERSION, built: true, reason: "WASM kernel instantiated (kernel/wasm/kernel.rs via rustc wasm32)." }
    : { abiVersion: WASM_ABI_VERSION, built: false, reason: "WASM unavailable (no WebAssembly.Module/Instance constructors) — TS kernel fallback is active." };
}

