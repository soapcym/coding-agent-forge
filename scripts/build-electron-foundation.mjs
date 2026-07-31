import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const outputDirectory = join(root, "dist-electron");
rmSync(outputDirectory, { recursive: true, force: true });

execFileSync(
  process.execPath,
  [
    join(root, "node_modules", "typescript", "bin", "tsc"),
    "-p",
    "tsconfig.electron.json",
  ],
  {
    cwd: root,
    stdio: "inherit",
  },
);
execFileSync(
  process.execPath,
  [join(root, "scripts", "verify-electron-foundation.mjs")],
  {
    cwd: root,
    stdio: "inherit",
  },
);
