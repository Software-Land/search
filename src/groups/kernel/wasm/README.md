# Group Search WASM kernel (Phase 5, workstream J start)

`kernel.rs` is a `#![no_std]`, dependency-free Rust mirror of the TS
reference kernel (`../kernel.ts`): FNV fact/retrieval hashing, banded
128-bit signature key, fx10000 Q6 score, the chunked open-addressing
feature-dedup builder loop, and bitmap word ops (OR / popcount /
first-set-bit) for discovery scaffolding. All integer math; every
export is a pure function of i32 tuples in linear memory.

**Toolchain choice:** Rust `rustc` → `wasm32-unknown-unknown`. wat2wasm
and clang's wasm-ld are not available in the reference VM; rustc 1.83
with the wasm32 target is. Single-file build, zero crates, zero npm
deps — reproducible from this directory alone.

## Rebuild

    rustup target add wasm32-unknown-unknown   # once
    sh build.sh                                # -> kernel.wasm + wasmBytes.ts

`wasmBytes.ts` (committed, generated) holds the bytes base64-embedded so
runtime loading is `WebAssembly.instantiate(Uint8Array)` — no file
fetch, no instantiateStreaming (CSP-friendly). `kernel.wasm` itself is
a build artifact and is not committed.

## Contract

- Shared layout is managed by the TS wrapper (`../wasm.ts`): scratch
  region at offset 0, then facts / hash table / reps / outputs carved
  8-byte-aligned inside the exported linear memory.
- Builder calls are chunked (default 8192 slots/call) so the TS caller
  can check AbortSignal between chunks; the kernel never blocks
  unboundedly.
- When WASM instantiation fails for any reason (no WebAssembly,
  CSP-blocked, corrupt bytes), the wrapper falls back to the TS kernel
  transparently. Semantics must match the TS kernel bit-for-bit;
  self-test block 13 is the differential evidence.
