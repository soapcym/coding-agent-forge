#!/usr/bin/env node

import { runLiveTuiHost } from "./live-host.js";
import { ReadlineTerminal } from "./readline-terminal.js";

const result = await runLiveTuiHost({
  terminal: new ReadlineTerminal({
    input: process.stdin,
    output: process.stdout,
  }),
});

process.exitCode = result.exitCode;
