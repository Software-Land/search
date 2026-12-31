/**
 * Complete analyzed-query equality against goldens captured from the
 * pre-index implementation at baseline 0768688cb88eb4fc2a5b1f830ec1cc0d3da3a392.
 * Covers: spelling provenance (edit-distance / repeat-collapse / leet /
 * compound / salvage), morphology (heuristic lemma-only vs canonical table),
 * final-token prefix completion (unique, ambiguous, >48 overflow),
 * configured spans/intent, engine _prepareQuery typo companions.
 */
import { readFileSync } from "node:fs";
import { CASES, canonicalStringify } from "./cases.mjs";

const golden = JSON.parse(
  readFileSync(new URL("./fixtures/golden.json", import.meta.url), "utf8")
);

describe("indexed query analysis — golden differential (baseline 0768688)", () => {
  test("case battery and golden fixture agree on case ids", () => {
    expect(new Set(CASES.map((c) => c.id))).toEqual(new Set(Object.keys(golden)));
    expect(CASES.length).toBeGreaterThanOrEqual(100);
  });

  for (const testCase of CASES) {
    test(testCase.id, () => {
      expect(canonicalStringify(testCase.run() ?? null)).toBe(golden[testCase.id]);
    });
  }
});
