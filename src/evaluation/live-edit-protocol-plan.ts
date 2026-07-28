import { lstat, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

import { validateLivePlan } from "./live-edit-protocol-config.js";

const args = parseArguments(process.argv.slice(2));
if (!args.authorizeLive) {
  throw new Error(
    "Live experiment planning is fail-closed. Pass --authorize-live only after explicit user authorization.",
  );
}
const configPath = resolve(args.config);
if (basename(configPath) !== "live-edit-protocol.config.json") {
  throw new Error(
    "Live config filename must be exactly live-edit-protocol.config.json; .env and arbitrary files are rejected.",
  );
}
const configStat = await lstat(configPath);
if (!configStat.isFile() || configStat.size > 64 * 1024) {
  throw new Error("Live config must be a regular JSON file no larger than 64 KiB.");
}
const text = await readFile(configPath, "utf8");
const plan = validateLivePlan(JSON.parse(text) as unknown);

process.stdout.write(
  `${JSON.stringify(
    {
      status: "authorized_plan_validated",
      configPath,
      provider: plan.provider,
      model: plan.model,
      repetitions: plan.repetitions,
      budget: plan.budget,
      authorizationConfirmed: true,
      liveModelExecuted: false,
      nextBoundary:
        "No live adapter is wired to this command. A separate reviewed implementation and a fresh explicit run authorization are still required.",
    },
    null,
    2,
  )}\n`,
);

function parseArguments(args: string[]): {
  config: string;
  authorizeLive: boolean;
} {
  let config: string | undefined;
  let authorizeLive = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--config" && args[index + 1]) {
      config = args[index + 1];
      index += 1;
    } else if (argument === "--authorize-live") {
      authorizeLive = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${argument}`);
    }
  }
  if (!config) {
    throw new Error("--config is required.");
  }
  return { config, authorizeLive };
}
