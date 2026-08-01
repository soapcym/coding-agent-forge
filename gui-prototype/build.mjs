import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import { tmpdir } from "node:os";

const root = process.cwd();
const assetDirectory = join(root, "gui-prototype", "assets");
const browserReplaySourceFiles = [
  "replay-browser-state.ts",
  "replay-browser-view.ts",
  "replay-contract.ts",
  "replay-transport.ts",
].map((name) => join(root, "src", "gui-replay", name));
const buildDirectory = mkdtempSync(join(tmpdir(), "studyai-gui-build-"));
try {
  execFileSync(
    process.execPath,
    [
      join(root, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      "tsconfig.gui.json",
      "--outDir",
      buildDirectory,
    ],
    { cwd: root, stdio: "inherit" },
  );

  const outputNames = new Set();
  for (const directory of [
    join(buildDirectory, "gui-prototype"),
    join(buildDirectory, "gui-approval"),
    join(buildDirectory, "gui-preferences"),
    join(buildDirectory, "gui-context"),
    join(buildDirectory, "gui-export"),
    join(buildDirectory, "gui-replay"),
    join(buildDirectory, "gui-thread"),
    join(buildDirectory, "approval"),
  ]) {
    for (const name of readdirSync(directory).filter((entry) =>
      entry.endsWith(".js")
    )) {
      const outputName = basename(name);
      if (outputNames.has(outputName)) {
        throw new Error(`Duplicate flattened GUI output: ${outputName}`);
      }
      outputNames.add(outputName);
      const compiled = readFileSync(join(directory, name), "utf8")
        .replaceAll("../gui-approval/", "./")
        .replaceAll("../gui-prototype/", "./")
        .replaceAll("../gui-preferences/", "./")
        .replaceAll("../gui-context/", "./")
        .replaceAll("../gui-export/", "./")
        .replaceAll("../gui-replay/", "./")
        .replaceAll("../gui-thread/", "./")
        .replaceAll("../approval/", "./");
      writeFileSync(join(assetDirectory, outputName), compiled, "utf8");
    }
  }
  for (const name of readdirSync(assetDirectory)) {
    if (name.endsWith(".js") && !outputNames.has(name)) {
      unlinkSync(join(assetDirectory, name));
    }
  }
} finally {
  rmSync(buildDirectory, { recursive: true, force: true });
}

const sourceFiles = [
  ...sourcePaths(join(root, "src", "gui-prototype")),
  ...sourcePaths(join(root, "src", "gui-approval")),
  ...sourcePaths(join(root, "src", "gui-preferences")),
  ...sourcePaths(join(root, "src", "gui-context")),
  ...sourcePaths(join(root, "src", "gui-export")),
  ...sourcePaths(join(root, "src", "gui-thread")),
  ...browserReplaySourceFiles,
  join(root, "src", "approval", "approval-contract.ts"),
];
const hashes = Object.fromEntries(
  sourceFiles
    .sort()
    .map((path) => [
      relative(join(root, "src"), path),
      createHash("sha256")
        .update(readFileSync(path))
        .digest("hex"),
    ]),
);
const outputHashes = Object.fromEntries(
  readdirSync(assetDirectory)
    .filter((name) => name.endsWith(".js"))
    .sort()
    .map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(assetDirectory, name)))
        .digest("hex"),
    ]),
);
writeFileSync(
  join(assetDirectory, "source-manifest.json"),
  `${JSON.stringify(
    { schemaVersion: 1, sources: hashes, outputs: outputHashes },
    null,
    2,
  )}\n`,
  "utf8",
);

function sourcePaths(directory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(directory, name));
}
