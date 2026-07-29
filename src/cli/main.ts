#!/usr/bin/env node

import { createOfflineAgentRunner } from "./agent-runner.js";
import { ReadlineTerminal } from "./readline-terminal.js";
import { runInteractiveCli } from "./repl.js";

const terminal = new ReadlineTerminal({
  input: process.stdin,
  output: process.stdout,
});

await runInteractiveCli({
  runner: createOfflineAgentRunner(),
  terminal,
});
