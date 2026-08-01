#!/usr/bin/env node

import { runDeepSeekLiveTuiHost } from "./deepseek-live-host.js";
import { ReadlineTerminal } from "./readline-terminal.js";

const result = await runDeepSeekLiveTuiHost({
  terminal: new ReadlineTerminal({
    input: process.stdin,
    output: process.stdout,
  }),
});

process.exitCode = result.exitCode;
