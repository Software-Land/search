/**
 * Standalone runner for the correctness-oracle harness.
 *
 * jest.config.cjs testMatch includes tests/differential, so plain jest
 * discovers this harness directly (npx jest tests/differential).
 * This runner scopes jest to the harness suites:
 *
 *   npm run build && npm run build:oracles
 *   node tests/differential/run.mjs              # all suites, smoke sizes
 *   node tests/differential/run.mjs search       # one suite by substring
 *   node tests/differential/run.mjs --volume     # RUN_RANKING_EVIDENCE_VOLUME=1
 *
 * Exit code mirrors jest. A missing dist/ fails fast with instructions
 * instead of a wall of import errors.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

if (!existsSync(path.join(root, "dist", "index.js"))) {
  console.error("oracle harness: dist/index.js missing. Run: npm run build && npm run build:oracles");
  process.exit(2);
}

const args = process.argv.slice(2);
const volume = args.includes("--volume");
const pattern = args.find((a) => !a.startsWith("--"));

const jestBin = path.join(root, "node_modules", "jest", "bin", "jest.js");
const jestArgs = ["--experimental-vm-modules", jestBin];
jestArgs.push(
  "--testPathPattern",
  pattern ? `tests/differential/${pattern === "search" ? "search-equivalence" : pattern}` : "tests/differential",
);

try {
  execFileSync(process.execPath, jestArgs, {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      ...(volume ? { RUN_RANKING_EVIDENCE_VOLUME: "1" } : {}),
    },
  });
} catch (err) {
  process.exit(typeof err.status === "number" ? err.status : 1);
}
