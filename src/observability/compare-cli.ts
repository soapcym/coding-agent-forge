import { readFile } from "node:fs/promises";

import {
  compareHarnessBenchReports,
  decodeHarnessBenchComparableReport,
} from "./comparison.js";

const [baselinePath, candidatePath] = process.argv.slice(2);
if (!baselinePath || !candidatePath) {
  throw new Error("Usage: bench:harness:compare <baseline.json> <candidate.json>");
}
const [baselineRaw, candidateRaw] = await Promise.all([
  readFile(baselinePath, "utf8"),
  readFile(candidatePath, "utf8"),
]);
const comparison = compareHarnessBenchReports(
  decodeHarnessBenchComparableReport(JSON.parse(baselineRaw)),
  decodeHarnessBenchComparableReport(JSON.parse(candidateRaw)),
);
process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
if (comparison.decision === "reject_safety") process.exitCode = 2;
