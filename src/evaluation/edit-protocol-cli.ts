import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  runEditProtocolExperiment,
  writeEditProtocolExperiment,
} from "./edit-protocol-experiment.js";

const args = parseArguments(process.argv.slice(2));
const experimentId =
  args.experimentId ??
  `action-8-offline-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}`;
const outputDirectory = resolve(
  args.output ?? `reports/generated/action-8/${experimentId}`,
);
const source = await readGitSource();
const result = await runEditProtocolExperiment({
  experimentId,
  repetitions: args.repetitions,
  sourceRevision: source.revision,
  sourceState: source.state,
});
await writeEditProtocolExperiment(result, outputDirectory);

process.stdout.write(
  `${JSON.stringify(
    {
      experimentId,
      outputDirectory,
      rawReports: result.runs.length,
      applicableRuns: result.aggregate.applicability.applicableRuns,
      notApplicableRuns: result.aggregate.applicability.notApplicableRuns,
      liveModelExecuted: false,
    },
    null,
    2,
  )}\n`,
);

function parseArguments(args: string[]): {
  experimentId?: string;
  output?: string;
  repetitions: number;
} {
  let experimentId: string | undefined;
  let output: string | undefined;
  let repetitions = 2;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (argument === "--experiment-id" && value) {
      experimentId = value;
      index += 1;
    } else if (argument === "--output" && value) {
      output = value;
      index += 1;
    } else if (argument === "--repetitions" && value) {
      repetitions = Number(value);
      index += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${argument}`);
    }
  }
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    throw new Error("--repetitions must be a positive integer.");
  }
  return {
    ...(experimentId === undefined ? {} : { experimentId }),
    ...(output === undefined ? {} : { output }),
    repetitions,
  };
}

async function readGitSource(): Promise<{
  revision: string;
  state: "clean" | "dirty" | "unavailable";
}> {
  const run = promisify(execFile);
  try {
    const revision = await run("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    });
    const status = await run(
      "git",
      ["status", "--porcelain", "--untracked-files=normal"],
      { encoding: "utf8" },
    );
    return {
      revision: revision.stdout.trim(),
      state: status.stdout.trim() === "" ? "clean" : "dirty",
    };
  } catch {
    return { revision: "unavailable", state: "unavailable" };
  }
}
