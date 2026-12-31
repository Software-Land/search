/**
 * WASM kernel boundary — CONTRACT ONLY (no wasm built in this prototype).
 *
 * ABI proposal (all little-endian, all inside the one packed allocation):
 *   hash_facts(ptr f32? no: i32 facts, i32 slot) -> u32
 *   signature_key(ptr facts, i32 slot, ptr out4) -> void
 *   score_q6(ptr facts, i32 slot, ptr weights) -> i32
 *   compare_within(...) -> i32
 *   build_groups(ptr postings, ptr layoutOffs) -> i32 groups (future slice)
 *
 * Rules:
 * - No allocations inside the kernel; caller preallocates via layout.ts.
 * - No JS objects/strings across the boundary; ids are ordinals.
 * - Deterministic: integer ops only, no float nondeterminism, no NaN.
 * - The TS reference in kernel.ts is the conformance oracle: a WASM build
 *   must match it bit-for-bit on the shared test vectors (profile/selftest).
 * - Cancellation: kernel runs are bounded by caller chunking (posting
 *   ranges), never one unbounded call over a common-term list.
 */
export const WASM_ABI_VERSION = 1 as const;

export type WasmKernelStatus = {
  abiVersion: typeof WASM_ABI_VERSION;
  built: false;
  reason: string;
};

export function wasmKernelStatus(): WasmKernelStatus {
  return {
    abiVersion: WASM_ABI_VERSION,
    built: false,
    reason: "Prototype: TS reference kernel only. No wasm toolchain/wasm binary shipped; boundary is defined so a WASM impl can be dropped in behind GroupKernel.",
  };
}
