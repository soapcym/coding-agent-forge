import { execFileSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const artifactsDirectory = join(root, "artifacts");
const outputApp = join(artifactsDirectory, "studyAI-debug.app");
const expectedElectronVersion = "43.2.0";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error(
    "The studyAI debug package currently requires macOS arm64.",
  );
}
if (resolve(process.cwd()) !== root) {
  throw new Error("Run package:desktop:debug from the repository root.");
}

const commitSha = readGit(["rev-parse", "--verify", "HEAD"]);
assertCleanWorktree("before packaging");

const rootPackage = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);
if (
  typeof rootPackage.version !== "string" ||
  !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(rootPackage.version)
) {
  throw new Error("The root package version is missing or invalid.");
}

runNodeScript("scripts/verify-electron-runtime-lock.mjs");
runNodeScript("gui-prototype/build.mjs");
runNodeScript("scripts/build-electron-foundation.mjs");

const sourceRuntimeApp = join(
  root,
  "electron-runtime",
  "node_modules",
  "electron",
  "dist",
  "Electron.app",
);
try {
  if (!(await stat(sourceRuntimeApp)).isDirectory()) {
    throw new Error("not a directory");
  }
} catch {
  throw new Error(
    "The locked Electron.app runtime is unavailable. Install electron-runtime/package-lock.json without changing the lock, then retry.",
  );
}
const installedElectronVersion = (
  await readFile(
    join(dirname(sourceRuntimeApp), "version"),
    "utf8",
  )
).trim();
if (installedElectronVersion !== expectedElectronVersion) {
  throw new Error(
    `Installed Electron runtime is ${installedElectronVersion || "unknown"}; expected ${expectedElectronVersion}.`,
  );
}

await mkdir(artifactsDirectory, { recursive: true, mode: 0o700 });
const temporaryRoot = await mkdtemp(
  join(tmpdir(), "studyai-desktop-debug-package-"),
);
const temporaryApp = join(temporaryRoot, "studyAI-debug.app");

try {
  await cp(sourceRuntimeApp, temporaryApp, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const packagedApp = join(temporaryApp, "Contents", "Resources", "app");
  await mkdir(join(packagedApp, "gui-prototype"), {
    recursive: true,
    mode: 0o700,
  });

  await cp(join(root, "dist-electron"), join(packagedApp, "dist-electron"), {
    recursive: true,
  });
  await rm(
    join(
      packagedApp,
      "dist-electron",
      "electron",
      "runtime-main.js",
    ),
  );
  await cp(join(root, "electron"), join(packagedApp, "electron"), {
    recursive: true,
  });
  await cp(
    join(root, "gui-prototype", "assets"),
    join(packagedApp, "gui-prototype", "assets"),
    { recursive: true },
  );
  await cp(
    join(root, "gui-prototype", "styles.css"),
    join(packagedApp, "gui-prototype", "styles.css"),
  );

  const packagedManifest = {
    name: "studyai-desktop-debug",
    version: rootPackage.version,
    private: true,
    type: "module",
    main: "dist-electron/electron/runtime-debug-main.js",
  };
  await writeFile(
    join(packagedApp, "package.json"),
    `${JSON.stringify(packagedManifest, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const metadata = {
    schemaVersion: 1,
    commitSha,
    builtAt: new Date().toISOString(),
    version: rootPackage.version,
    electronVersion: expectedElectronVersion,
    channel: "debug",
  };
  await writeFile(
    join(packagedApp, "build-metadata.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );

  setPlistValue(
    temporaryApp,
    "CFBundleIdentifier",
    "com.studyai.desktop.debug",
  );
  setPlistValue(temporaryApp, "CFBundleName", "studyAI Debug");
  setPlistValue(temporaryApp, "CFBundleDisplayName", "studyAI Debug");

  execFileSync(
    "/usr/bin/codesign",
    [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--timestamp=none",
      temporaryApp,
    ],
    { cwd: root, stdio: "inherit" },
  );
  execFileSync(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", "--verbose=2", temporaryApp],
    { cwd: root, stdio: "inherit" },
  );
  runNodeScript("scripts/verify-desktop-debug-package.mjs", {}, [temporaryApp]);

  assertCleanWorktree("after building and signing");
  if (readGit(["rev-parse", "--verify", "HEAD"]) !== commitSha) {
    throw new Error("HEAD changed while the debug package was being built.");
  }

  await rm(outputApp, { recursive: true, force: true });
  await rename(temporaryApp, outputApp);
  assertCleanWorktree("after publishing the fixed artifact");

  process.stdout.write(
    `STUDYAI_DESKTOP_DEBUG_PACKAGE_OK ${JSON.stringify({
      path: outputApp,
      commitSha,
      version: rootPackage.version,
      electronVersion: expectedElectronVersion,
      channel: "debug",
    })}\n`,
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

function runNodeScript(relativePath, extraEnvironment = {}, args = []) {
  execFileSync(process.execPath, [join(root, relativePath), ...args], {
    cwd: root,
    env: { ...process.env, ...extraEnvironment },
    stdio: "inherit",
  });
}

function setPlistValue(appPath, key, value) {
  execFileSync(
    "/usr/libexec/PlistBuddy",
    [
      "-c",
      `Set :${key} ${value}`,
      join(appPath, "Contents", "Info.plist"),
    ],
    { cwd: root, stdio: "inherit" },
  );
}

function assertCleanWorktree(stage) {
  const status = readGit([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (status !== "") {
    throw new Error(
      `Refusing to package a dirty worktree ${stage}:\n${status}`,
    );
  }
}

function readGit(args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
