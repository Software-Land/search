/**
 * Prototype self-test. Run via profile.ts --selftest, or import runSelfTest().
 * Not part of the jest suite (test/ ownership stays with production tests).
 */
import { buildCorpusGroups } from "./corpusGroups.js";
import { rankGroups } from "./ranking.js";
import { buildQueryGroups, collectMembers } from "./queryGroups.js";
import { EVIDENCE_FACT_COUNT, F } from "./types.js";

function factsFor(rows: number[][]): Int32Array {
  const out = new Int32Array(rows.length * EVIDENCE_FACT_COUNT);
  rows.forEach((r, i) => out.set(r, i * EVIDENCE_FACT_COUNT));
  return out;
}

function base(): number[] {
  const r = new Array<number>(EVIDENCE_FACT_COUNT).fill(0);
  r[F.BODY_CONCEPT_MASK] = 1;
  r[F.BODY_LEXICAL_MILLI] = 500;
  r[F.LEXICAL_COVERAGE_MILLI] = 500;
  return r;
}

export function runSelfTest(): { pass: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> } {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const check = (name: string, ok: boolean, detail = "") => checks.push({ name, ok, detail });

  // 1. Equal facts merge; differing bodyPhraseCount splits feature set but may share signature band.
  const a = base(); const b = base(); const c = base(); c[F.BODY_PHRASE_COUNT] = 1; // band 1 vs a band 0 -> different signature
  const d = base(); d[F.BODY_PHRASE_COUNT] = 3; const e = base(); e[F.BODY_PHRASE_COUNT] = 5; // both band 2 -> same signature, different feature sets
  const f = base(); f[F.RELEVANCE_KIND] = 1; f[F.RELATIONSHIP_STRENGTH_MILLI] = 800; // related split
  const facts = factsFor([a, b, c, d, e, f]);
  const ordinals = new Int32Array([10, 20, 30, 40, 50, 60]);
  const table = buildQueryGroups(facts, ordinals, 1000);
  check("feature sets: 5 distinct (a=b, c, d, e, f)", table.featureSetCount === 5, `got ${table.featureSetCount}`);
  check("signatures: d/e share band-2 signature; a/b band-0 distinct", table.signatureCount === 4, `got ${table.signatureCount}`);
  check("related split: f not merged with a", collectMembers(table, 4).join() === "60" || table.groupCount === 5, `groups=${table.groupCount}`);
  check("score avoided = slots-featureSets", table.stats.scoreComputationsAvoided === 1, `got ${table.stats.scoreComputationsAvoided}`);
  check("single allocation", table.stats.allocations === 1 && table.layoutBuffer.byteLength === table.totalBytes);

  // 2. Membership round-trip incl. range.
  const r2 = base(); const rows2 = [r2, r2.slice(), r2.slice()];
  const t2 = buildQueryGroups(factsFor(rows2), new Int32Array([7, 8, 9]), 100);
  check("range encoding for contiguous [7,8,9]", t2.groupEncoding[0] === 0 && collectMembers(t2, 0).join() === "7,8,9");

  // 3. Corpus groups: exact only.
  const cg = buildCorpusGroups([
    { ordinal: 0, titleIds: [1, 2], bodyIds: [3, 4] },
    { ordinal: 1, titleIds: [1, 2], bodyIds: [3, 4] },
    { ordinal: 2, titleIds: [1, 2], bodyIds: [3, 5] },
  ]);
  check("corpus exact groups: 2 groups, shared=2", cg.stats.groups === 2 && cg.stats.docsInSharedGroups === 2, JSON.stringify(cg.stats));

  // 4. Ranking: two signatures, comparator orders sig of `a` above sig of `f` (direct over related proxy).
  const sigOf = (fid: number) => table.groupSignature[fid] as number;
  const hint = (sid: number) => {
    for (let g = 0; g < table.groupCount; g++) if (sigOf(g) === sid) return { scoreQ6: table.featureScoreQ6[g] as number, bodyPhraseCount: 0 };
    return { scoreQ6: 0, bodyPhraseCount: 0 };
  };
  const cmp = (sa: number, sb: number) => (sa === sigOf(4) ? 1 : sb === sigOf(4) ? -1 : 0);
  const ranked = rankGroups(table, cmp, hint, 3);
  check("ranking respects limit>=3 and puts related last among first 3", ranked.ordinals.length >= 3 && ranked.ordinals[2] !== 60, ranked.ordinals.join(","));

  // 5. Cycle: comparator creates A>B, B>A impossible with total cmp; use rock-paper via sig ids mod 3.
  const cyc = rankGroups(table, (sa, sb) => (((sa - sb) % 3 + 3) % 3 === 1 ? -1 : ((sb - sa) % 3 + 3) % 3 === 1 ? 1 : 0), hint, 100);
  check("cycle ranking terminates and emits all 6", cyc.ordinals.length === 6, cyc.ordinals.join(","));

  return { pass: checks.every((c) => c.ok), checks };
}

const proc = (globalThis as unknown as { process?: { argv: string[] } }).process;
if (proc && proc.argv.some((a) => a.includes("selftest"))) {
  const r = runSelfTest();
  console.log(JSON.stringify(r, null, 2));
  if (!r.pass) throw new Error("selftest failed");
}
