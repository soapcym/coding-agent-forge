#!/usr/bin/env node

import { readSessionReplay } from "./trajectory/replay.js";

const [, , filePath, runId] = process.argv;

if (!filePath) {
  console.error(
    "Usage: npm run replay -- <trajectory.jsonl> [runId]",
  );
  process.exitCode = 1;
} else {
  const replay = await readSessionReplay(filePath, { runId });
  console.log(JSON.stringify(replay, null, 2));
  if (!replay.runId || !replay.complete) {
    process.exitCode = 1;
  }
}
