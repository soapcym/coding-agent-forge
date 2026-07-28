import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const root = process.cwd();
execFileSync(
  process.execPath,
  [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.gui.json"],
  { cwd: root, stdio: "inherit" },
);

const sourceDirectory = join(root, "src", "gui-prototype");
const assetDirectory = join(root, "gui-prototype", "assets");
const hashes = Object.fromEntries(
  readdirSync(sourceDirectory)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(sourceDirectory, name)))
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
