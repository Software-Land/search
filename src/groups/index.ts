/**
 * Group Search prototype — isolated experimental module.
 * NOT imported by SearchEngine or any production path. See
 * internal/group-feasibility.md for design, measurements, and contracts.
 */
export * from "./types.js";
export * from "./layout.js";
export * from "./hashTable.js";
export * from "./kernel/kernel.js";
export * from "./kernel/wasm.js";
export * from "./queryGroups.js";
export * from "./corpusGroups.js";
export * from "./ranking.js";
export * from "./evidenceRuns.js";
