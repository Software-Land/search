/**
 * Group session (Phase 3; fail-closed + AbortSignal Phase 4-A, review
 * §5b/5c): reusable execution context for the sparse-path core, mirroring
 * production pool discipline (acquire → run → release; `active === 0`
 * between queries; re-entry throws).
 *
 * FAIL-CLOSED (corrected): the plan is evaluated FIRST; a fail-closed plan
 * or an unsound P1 proof (when the proof is enabled) THROWS and the run is
 * not counted — the session never returns a grouped result carrying an
 * unsound proof as if it were valid. `runs` increments only on success;
 * `active` resets in `finally` on every path (throw, abort, success).
 *
 * Cancellation: `plan.signal` is checked at entry and between phases
 * (build → proof → rank), and threaded into the builder/proof/ranking
 * checkpoints (cooperative; prototype form of the production
 * checkpoint/cooperation machinery in src/execution/cooperate.ts).
 *
 * A session owns no corpus state — the GroupIndex is passed per run (or
 * bound once via `bindIndex`). Per-query state is built fresh per run and
 * dropped at release; `retainedBytes` reports the last table's packed
 * size. SearchEngine wiring is workstream K.
 */
import { throwIfAborted } from "../cancel.js";
import { buildQueryGroups, type GroupTable } from "./queryGroups.js";
import { tsKernel, type GroupKernel } from "./kernel/kernel.js";
import { computeRetainProof, type RetainProof } from "./groupPruning.js";
import { rankGrouped, type GroupRankingResult } from "./groupRanking.js";
import { planGroupQuery, type GroupPlanInput } from "./groupPlan.js";
import type { GroupIndex } from "./groupIndex.js";
import type { SignatureComparator } from "./ranking.js";

export type GroupSessionRun = {
  table: GroupTable;
  /** P1 proof, or null when the plan did not enable it (default OFF until
   * the differential evidence flipped the gate — see groupPlan). */
  proof: RetainProof | null;
  ranking: GroupRankingResult;
};

export class GroupSessionError extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(`group session fail-closed: ${reasons.join("; ")}`);
    this.name = "GroupSessionError";
    this.reasons = reasons;
  }
}

export class GroupSession {
  private activeCount = 0;
  private boundIndex: GroupIndex | null = null;
  private lastTableBytes = 0;
  runs = 0;

  bindIndex(index: GroupIndex): void {
    this.boundIndex = index;
  }

  get active(): number {
    return this.activeCount;
  }

  /** Packed bytes of the most recent group table (0 before first run). */
  get retainedBytes(): number {
    return this.lastTableBytes;
  }

  run(
    facts: Int32Array,
    ordinals: Int32Array,
    docCount: number,
    compareSignatures: SignatureComparator,
    plan: GroupPlanInput,
    kernel: GroupKernel = tsKernel,
  ): GroupSessionRun {
    if (this.activeCount > 0) throw new Error("GroupSession re-entry: a run is already active");
    throwIfAborted(plan.signal);
    const planned = planGroupQuery(plan);
    if (planned.mode === "fail-closed") throw new GroupSessionError(planned.reasons);
    this.activeCount = 1;
    try {
      throwIfAborted(plan.signal);
      const table = buildQueryGroups(facts, ordinals, docCount, kernel, plan.signal);
      this.lastTableBytes = table.totalBytes;
      throwIfAborted(plan.signal);
      let proof: RetainProof | null = null;
      if (planned.retainProofEnabled) {
        proof = computeRetainProof(table, {
          limit: planned.limit,
          relatedLimit: planned.relatedLimit,
          strategy: planned.strategy,
          signal: plan.signal,
        });
        if (!proof.sound) {
          throw new GroupSessionError([`retain-proof-unsound:${proof.failReason ?? "unknown"}`]);
        }
      }
      throwIfAborted(plan.signal);
      const ranking = rankGrouped(table, compareSignatures, plan);
      if (ranking.mode === "fail-closed") throw new GroupSessionError(ranking.reasons);
      throwIfAborted(plan.signal);
      this.runs++;
      return { table, proof, ranking };
    } finally {
      this.activeCount = 0;
    }
  }

  get index(): GroupIndex | null {
    return this.boundIndex;
  }
}
