import { writeFile } from "node:fs/promises";

import { runHarnessBench } from "./bench.js";

const report = await runHarnessBench();
const serialized = `${JSON.stringify(report, null, 2)}\n`;
const outputIndex = process.argv.indexOf("--output");
if (outputIndex >= 0) {
  const outputPath = process.argv[outputIndex + 1];
  if (!outputPath) throw new Error("--output requires one explicit path.");
  await writeFile(outputPath, serialized, { encoding: "utf8", flag: "wx" });
} else {
  process.stdout.write(serialized);
}
if (report.summary.failed > 0) process.exitCode = 1;
