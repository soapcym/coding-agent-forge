import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const manifest = readJson(
  join(root, "electron-runtime", "package.json"),
);
const lock = readJson(
  join(root, "electron-runtime", "package-lock.json"),
);
const expectedVersion = "43.2.0";
const expectedIntegrity =
  "sha512-80zvrgG7ZRXD+tD0IyLvrnN9n+veSxadMRsMaC9wKKP3iUbtC7rGM8+dVuCmOb0Rrwwv8ESW4awnUZh9Hbp1fA==";

assert(manifest.private === true, "Runtime package must stay private.");
assert(
  manifest.devDependencies?.electron === expectedVersion,
  "Electron must be exactly pinned.",
);
assert(lock.lockfileVersion === 3, "Unexpected runtime lock version.");
assert(lock.packages?.[""]?.devDependencies?.electron === expectedVersion);
const electron = lock.packages?.["node_modules/electron"];
assert(electron?.version === expectedVersion);
assert(electron?.integrity === expectedIntegrity);

let packageCount = 0;
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (path === "") {
    continue;
  }
  packageCount += 1;
  assert(
    typeof entry.resolved === "string" &&
      entry.resolved.startsWith("https://registry.npmjs.org/"),
    `Non-official registry artifact in runtime lock: ${path}.`,
  );
  assert(
    typeof entry.integrity === "string" &&
      entry.integrity.startsWith("sha512-"),
    `Missing SHA-512 integrity in runtime lock: ${path}.`,
  );
}
assert(packageCount === 13, "Unexpected runtime dependency count.");

process.stdout.write(
  `Electron runtime lock verified: ${expectedVersion}, ${packageCount} official-registry packages.\n`,
);

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function assert(condition, message = "Electron runtime lock mismatch.") {
  if (!condition) {
    throw new Error(message);
  }
}
