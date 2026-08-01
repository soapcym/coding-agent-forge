import { execFileSync } from "node:child_process";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const appPath = resolve(
  process.argv[2] ?? join(root, "artifacts", "studyAI-debug.app"),
);
const packageRoot = join(appPath, "Contents", "Resources", "app");
const expectedElectronVersion = "43.2.0";

if (process.platform !== "darwin") {
  throw new Error("Desktop debug package verification requires macOS.");
}
if (!(await stat(appPath)).isDirectory() || !appPath.endsWith(".app")) {
  throw new Error(`Debug application bundle is unavailable: ${appPath}`);
}
await realpath(appPath);

const topLevelPayload = (await readdir(packageRoot)).sort();
assertDeepEqual(topLevelPayload, [
  "build-metadata.json",
  "dist-electron",
  "electron",
  "gui-prototype",
  "package.json",
]);
assertDeepEqual((await readdir(join(packageRoot, "electron"))).sort(), [
  "preload.cjs",
  "renderer.html",
]);
assertDeepEqual(
  (await readdir(join(packageRoot, "gui-prototype"))).sort(),
  ["assets", "styles.css"],
);

const packagedManifest = JSON.parse(
  await readFile(join(packageRoot, "package.json"), "utf8"),
);
const rootManifest = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
assertExactKeys(packagedManifest, [
  "main",
  "name",
  "private",
  "type",
  "version",
]);
assert(
  packagedManifest.main ===
    "dist-electron/electron/runtime-debug-main.js",
  "The debug package must enter through runtime-debug-main.",
);
assert(packagedManifest.private === true);
assert(packagedManifest.type === "module");
assert(
  packagedManifest.version === rootManifest.version,
  "The debug package version does not match the committed source.",
);

const metadata = JSON.parse(
  await readFile(join(packageRoot, "build-metadata.json"), "utf8"),
);
assertExactKeys(metadata, [
  "builtAt",
  "channel",
  "commitSha",
  "electronVersion",
  "schemaVersion",
  "version",
]);
assert(metadata.schemaVersion === 1);
assert(metadata.channel === "debug");
assert(metadata.electronVersion === expectedElectronVersion);
assert(metadata.version === packagedManifest.version);
assert(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(metadata.commitSha));
assert(
  new Date(metadata.builtAt).toISOString() === metadata.builtAt,
  "Build metadata time must be a canonical UTC ISO timestamp.",
);

const currentCommit = execFileSync(
  "git",
  ["rev-parse", "--verify", "HEAD"],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
).trim();
assert(
  metadata.commitSha === currentCommit,
  "Build metadata does not match the current committed source.",
);

const runtimeVersion = execFileSync(
  "/usr/libexec/PlistBuddy",
  [
    "-c",
    "Print :CFBundleShortVersionString",
    join(appPath, "Contents", "Info.plist"),
  ],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
).trim();
assert(
  runtimeVersion === expectedElectronVersion,
  `Packaged Electron runtime is ${runtimeVersion || "unknown"}.`,
);

const credentialPaths = [];
await scanForCredentialFiles(appPath, "");
assert(
  credentialPaths.length === 0,
  `Credential-shaped files are forbidden in the debug package: ${credentialPaths.join(", ")}`,
);

const debugEntry = await readFile(
  join(packageRoot, "dist-electron", "electron", "runtime-debug-main.js"),
  "utf8",
);
assert(debugEntry.includes('mode: "offline_fake"'));
assert(!debugEntry.includes("live.env"));
assert(!debugEntry.includes("deepseek_live"));
try {
  await stat(
    join(packageRoot, "dist-electron", "electron", "runtime-main.js"),
  );
  throw new Error(
    "The production live entry must not be present in the debug package.",
  );
} catch (error) {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error) ||
    error.code !== "ENOENT"
  ) {
    throw error;
  }
}

execFileSync(
  "/usr/bin/codesign",
  ["--verify", "--deep", "--strict", "--verbose=2", appPath],
  { cwd: root, stdio: "inherit" },
);

process.stdout.write(
  `studyAI debug package verified: ${appPath}; Electron ${expectedElectronVersion}; offline FakeModel entry; no credential files.\n`,
);

async function scanForCredentialFiles(directory, relativeDirectory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relativePath = join(relativeDirectory, entry.name);
    if (isCredentialFileName(entry.name)) {
      credentialPaths.push(relativePath);
    }
    if (entry.isDirectory()) {
      await scanForCredentialFiles(join(directory, entry.name), relativePath);
    }
  }
}

function isCredentialFileName(name) {
  const lower = name.toLowerCase();
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.endsWith(".env")
  );
}

function assertExactKeys(value, keys) {
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "Expected a JSON object.",
  );
  assertDeepEqual(Object.keys(value).sort(), [...keys].sort());
}

function assertDeepEqual(actual, expected) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `Unexpected package structure: ${JSON.stringify(actual)}; expected ${JSON.stringify(expected)}.`,
  );
}

function assert(condition, message = "Desktop debug package verification failed.") {
  if (!condition) throw new Error(message);
}
