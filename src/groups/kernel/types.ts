/**
 * Kernel contract types (Phase 3 production layout).
 *
 * This module is the stable import surface for the group kernel: fact indices
 * and shared type shapes live in `../types.ts`; kernel function signatures and
 * the reference implementation live in `./kernel.ts` (TypeScript) and, when
 * the kernel workstream lands it, `./wasm.ts` (ABI-only until then). Modules
 * under `src/groups/` should import kernel types from here so the TS/WASM
 * swap is a one-line change.
 */
export {
  EVIDENCE_FACT_COUNT,
  F,
  FLAG,
  DIRECT_CLASS_SHIFT,
  DIRECT_CLASS_NONE,
  DIRECT_CLASS_WEAK,
  DIRECT_CLASS_MODERATE,
  DIRECT_CLASS_STRONG,
  OCCURRENCE_UNCOMPUTED,
  type EvidenceArrays,
  type MembershipEncoding,
  type GroupMembership,
  type FeatureSetGroup,
  type GroupBuildStats,
  type PackedLayoutSection,
} from "../types.js";

export {
  DEFAULT_WEIGHTS_Q6,
  FULL_MILLI,
  TWO_THIRDS_MILLI,
  MODERATE_PREFIX_MILLI,
  TITLE_COVERAGE_BAND_MILLI,
  RETRIEVAL_FLAG_MASK,
  type ScoreWeightsQ6,
  type GroupKernel,
} from "./kernel.js";
export type { SignatureComparator as KernelSignatureComparator } from "../ranking.js";
