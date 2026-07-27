import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { EvaluationReport } from "./types.js";

export function serializeEvaluationReport(report: EvaluationReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export async function writeEvaluationReport(
  report: EvaluationReport,
  outputPath: string,
): Promise<void> {
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, serializeEvaluationReport(report), {
    encoding: "utf8",
    flag: "wx",
  });
}
