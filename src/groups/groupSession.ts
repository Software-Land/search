/**
 * Group session (Phase 3): reusable execution context for the sparse-path
 * core, mirroring the production ranking-evidence pool discipline
 * (acquire → run → release; `active === 0` between queries; re-entry throws).
 *
 * A session owns no corpus state — the GroupIndex is passed per run (or bound
 * once via `bindIndex`). Per-query state (group table) is built fresh per run
 * and dropped at release; `retainedBytes` reports the last table's packed
 * size so leaks are visible in tests/profiles. SearchEngine wiring is
 * workstream K; sessions here are exercised directly by selftest/profile.
 */
import { buildQueryGroups, type GroupTable } from "./queryGroups.js";
import { tsKernel, type GroupKernel } from "./kernel/kernel.js";
import { computeRetainProof, type RetainProof } from "./groupPruning.js";
import { rankGrouped, type GroupRankingResult } from "./groupRanking.js";
import type { GroupPlanInput } from "./groupPlan.js";
import type { GroupIndex } from "./groupIndex.js";
import type { SignatureComparator } from "./ranking.js";

export type GroupSessionRun = {
  table: GroupTable;
  proof: RetainProof;
  ranking: GroupRankingResult;
};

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
    this.activeCount = 1;
    try {
      const table = buildQueryGroups(facts, ordinals, docCount, kernel);
      this.lastTableBytes = table.totalBytes;
      const proof = computeRetainProof(table, {
        limit: plan.limit,
        relatedLimit: plan.relatedLimit,
        strategy: plan.strategy,
        withinOrder: plan.withinOrder as "bp-always" | "bp-conditional",
        weakPackEligible: plan.weakPackEligible,
      });
      const ranking = rankGrouped(table, compareSignatures, plan);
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
