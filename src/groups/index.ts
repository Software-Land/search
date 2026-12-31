/**
 * Group Search sparse-path core — isolated experimental module.
 * NOT imported by SearchEngine or any production path (wiring is workstream
 * K). See internal/group-feasibility.md (§11 for the Phase 3 layout).
 */
export * from "./types.js";
export * from "./layout.js";
export * from "./hashTable.js";
export * from "./kernel/kernel.js";
export * from "./kernel/types.js";
export * from "./kernel/typescript.js";
export * from "./kernel/wasm.js";
export * from "./queryGroups.js";
export * from "./corpusGroups.js";
export * from "./ranking.js";
export * from "./evidenceRuns.js";
export * from "./groupEvidence.js";
export * from "./groupRelationships.js";
export * from "./groupPruning.js";
export * from "./groupPlan.js";
export * from "./groupRanking.js";
export * from "./groupIndex.js";
export * from "./groupSession.js";
export * from "./groupSearch.js";
export * from "./retrievalDiscovery.js";
