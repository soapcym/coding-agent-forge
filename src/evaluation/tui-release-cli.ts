#!/usr/bin/env node

import { runTuiReleaseSuite } from "./tui-release-suite.js";

if (process.argv.length > 2) {
  throw new Error("The installed offline gate does not accept arguments.");
}
const report = await runTuiReleaseSuite();
const coreChecks = report.grader.checks.filter(
  (check) => check.id !== "release:package_contract",
);
const corePassed = coreChecks.every((check) => check.passed);
process.stdout.write(
  `${JSON.stringify(
    {
      schemaVersion: "1.0",
      mode: "installed_offline_core_gate",
      ui: report.ui,
      budget: report.budget,
      ablation: report.ablation,
      realModel: report.realModel,
      grader: {
        rulesExposed: false,
        checks: coreChecks,
      },
      releaseAttestation: "builder_only",
      passed: corePassed,
    },
    null,
    2,
  )}\n`,
);
if (!corePassed) {
  process.exitCode = 1;
}
