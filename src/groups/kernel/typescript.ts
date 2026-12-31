/**
 * TypeScript reference kernel (Phase 3 production layout).
 *
 * The implementation itself lives in `./kernel.ts` (kept there so Phase 1/2
 * imports `../kernel/kernel.js` keep working unchanged); this module is the
 * named "typescript" implementation the brief layout calls for, and re-exports
 * the exact `GroupKernel` surface a future WASM kernel must match 1:1.
 * `wasm.ts` stays ABI-only until the kernel workstream builds it.
 */
export {
  tsKernel,
  hashFacts,
  hashRetrieval,
  signatureKey128,
  scoreQ6FromFacts,
  compareWithinScore,
  DEFAULT_WEIGHTS_Q6,
  FULL_MILLI,
  TWO_THIRDS_MILLI,
  MODERATE_PREFIX_MILLI,
  TITLE_COVERAGE_BAND_MILLI,
  RETRIEVAL_FLAG_MASK,
  type ScoreWeightsQ6,
  type GroupKernel,
} from "./kernel.js";

import { tsKernel } from "./kernel.js";
import type { GroupKernel } from "./kernel.js";

/** Named TS implementation handle (same object as `tsKernel`). */
export const typescriptKernel: GroupKernel = tsKernel;
