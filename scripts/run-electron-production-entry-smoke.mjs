import { accessSync, constants } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = process.cwd();
const temporaryRoot = await mkdtemp(
  join(tmpdir(), "studyai-electron-production-entry-"),
);
let disposableApp;

try {
  if (process.platform !== "darwin") {
    throw new Error(
      "The production Electron entry smoke currently requires macOS.",
    );
  }
  const isolatedHome = join(temporaryRoot, "home");
  await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
  const sourceRuntimeApp = join(
    root,
    "electron-runtime",
    "node_modules",
    "electron",
    "dist",
    "Electron.app",
  );
  disposableApp = join(
    temporaryRoot,
    "studyAI Production Entry Smoke.app",
  );
  await cp(sourceRuntimeApp, disposableApp, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const packagedApp = join(
    disposableApp,
    "Contents",
    "Resources",
    "app",
  );
  await mkdir(join(packagedApp, "gui-prototype"), {
    recursive: true,
    mode: 0o700,
  });
  await cp(
    join(root, "package.json"),
    join(packagedApp, "package.json"),
  );
  await cp(
    join(root, "dist-electron"),
    join(packagedApp, "dist-electron"),
    { recursive: true },
  );
  await mkdir(join(packagedApp, "node_modules", "@anthropic-ai"), {
    recursive: true,
    mode: 0o700,
  });
  await cp(
    join(root, "node_modules", "@anthropic-ai", "sdk"),
    join(packagedApp, "node_modules", "@anthropic-ai", "sdk"),
    { recursive: true },
  );
  for (const dependency of [
    "json-schema-to-ts",
    "standardwebhooks",
    "fast-sha256",
  ]) {
    await cp(
      join(root, "node_modules", dependency),
      join(packagedApp, "node_modules", dependency),
      { recursive: true },
    );
  }
  await cp(
    join(root, "node_modules", "@stablelib"),
    join(packagedApp, "node_modules", "@stablelib"),
    { recursive: true },
  );
  await cp(
    join(root, "electron"),
    join(packagedApp, "electron"),
    { recursive: true },
  );
  await cp(
    join(root, "gui-prototype", "assets"),
    join(packagedApp, "gui-prototype", "assets"),
    { recursive: true },
  );
  await cp(
    join(root, "gui-prototype", "styles.css"),
    join(packagedApp, "gui-prototype", "styles.css"),
  );
  execFileSync(
    "/usr/libexec/PlistBuddy",
    [
      "-c",
      "Set :CFBundleIdentifier com.studyai.disposable-production-entry-smoke",
      join(disposableApp, "Contents", "Info.plist"),
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "/usr/bin/codesign",
    [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--timestamp=none",
      disposableApp,
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", "--verbose=2", disposableApp],
    { stdio: "pipe" },
  );
  const executable = join(
    disposableApp,
    "Contents",
    "MacOS",
    "Electron",
  );
  accessSync(executable, constants.X_OK);
  const stdoutPath = join(temporaryRoot, "electron-stdout.log");
  const stderrPath = join(temporaryRoot, "electron-stderr.log");
  await writeFile(stdoutPath, "", { mode: 0o600 });
  await writeFile(stderrPath, "", { mode: 0o600 });
  const launcher = spawn(
    "/usr/bin/open",
    [
      "-n",
      "-W",
      "-F",
      "-o",
      stdoutPath,
      "--stderr",
      stderrPath,
      "--env",
      `HOME=${isolatedHome}`,
      "--env",
      `LANG=${process.env.LANG ?? "C.UTF-8"}`,
      "--env",
      `LC_ALL=${process.env.LC_ALL ?? ""}`,
      "--env",
      `PATH=${process.env.PATH ?? ""}`,
      "--env",
      `TMPDIR=${isolatedHome}`,
      disposableApp,
    ],
    {
      cwd: temporaryRoot,
      env: {
        HOME: isolatedHome,
        LANG: process.env.LANG ?? "C.UTF-8",
        LC_ALL: process.env.LC_ALL ?? "",
        PATH: process.env.PATH ?? "",
        TMPDIR: isolatedHome,
      },
      stdio: "ignore",
    },
  );
  let launcherError;
  launcher.once("error", (error) => {
    launcherError = error;
  });

  const deadline = Date.now() + 30_000;
  let mainProcessObserved = false;
  let browserWindowRenderer = false;
  let lastCommands = [];
  while (Date.now() < deadline) {
    if (launcherError !== undefined) throw launcherError;
    const commands = readDisposableProcessCommands();
    lastCommands = commands;
    mainProcessObserved ||= commands.some((command) =>
      command.includes(
        `${disposableApp}/Contents/MacOS/Electron`,
      ),
    );
    browserWindowRenderer = commands.some((command) =>
      command.includes(
        `${disposableApp}/Contents/Frameworks/Electron Helper (Renderer).app/`,
      ),
    );
    if (browserWindowRenderer) {
      break;
    }
    await delay(100);
  }
  if (!browserWindowRenderer) {
    const stderr = (await readFile(stderrPath, "utf8"))
      .trim()
      .slice(-2_000);
    throw new Error(
      `Production Electron entry did not create a Renderer Helper; mainProcessObserved=${mainProcessObserved}; processes=${JSON.stringify(lastCommands)}. ${stderr}`,
    );
  }
  process.stdout.write(
    `STUDYAI_ELECTRON_PRODUCTION_ENTRY_OK ${JSON.stringify({
      mainProcessObserved,
      browserWindowRenderer,
      platform: process.platform,
      arch: process.arch,
    })}\n`,
  );
} finally {
  let processCleanupError;
  try {
    await stopDisposableApp();
  } catch (error) {
    processCleanupError = error;
  }
  try {
    await rm(temporaryRoot, { recursive: true, force: true });
  } catch (error) {
    if (processCleanupError !== undefined) {
      throw new AggregateError(
        [processCleanupError, error],
        "Disposable Electron process and temp-root cleanup failed",
      );
    }
    throw error;
  }
  if (processCleanupError !== undefined) {
    throw processCleanupError;
  }
}

async function stopDisposableApp() {
  const cleanupErrors = [];
  try {
    terminateDisposableApp("SIGTERM");
  } catch (error) {
    cleanupErrors.push(asError(error));
  }
  const exitedAfterSigterm = await waitForDisposableAppExit(1_000);
  if (!exitedAfterSigterm) {
    try {
      terminateDisposableApp("SIGKILL");
    } catch (error) {
      cleanupErrors.push(asError(error));
    }
    if (!(await waitForDisposableAppExit(2_000))) {
      cleanupErrors.push(
        new Error(
          "Disposable Electron processes remained after SIGKILL",
        ),
      );
    }
  }
  if (cleanupErrors.length === 1) {
    throw cleanupErrors[0];
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(
      cleanupErrors,
      "Disposable Electron process cleanup failed",
    );
  }
}

async function waitForDisposableAppExit(timeoutMilliseconds) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (readDisposableProcessCommands().length === 0) {
      return true;
    }
    await delay(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  return readDisposableProcessCommands().length === 0;
}

function readDisposableProcessCommands() {
  if (disposableApp === undefined) {
    return [];
  }
  try {
    const pattern = escapeRegularExpression(disposableApp);
    const pids = execFileSync("/usr/bin/pgrep", ["-f", pattern], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return pids
      .trim()
      .split(/\s+/u)
      .map((value) => Number(value))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1)
      .map((pid) => readDisposableProcessCommand(pid))
      .filter((command) => command.length > 0);
  } catch (error) {
    if (hasExitStatus(error, 1)) {
      return [];
    }
    throw error;
  }
}

function readDisposableProcessCommand(pid) {
  try {
    return execFileSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "pid=,command="],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  } catch (error) {
    if (hasExitStatus(error, 1)) {
      return "";
    }
    throw error;
  }
}

function terminateDisposableApp(signal) {
  if (process.platform !== "darwin" || disposableApp === undefined) {
    return;
  }
  for (const command of readDisposableProcessCommands()) {
    if (!command.includes(disposableApp)) {
      continue;
    }
    const match = command.match(/^\s*(\d+)\s/u);
    if (match === null) {
      continue;
    }
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ESRCH"
        ) {
          continue;
        }
        throw error;
      }
    }
  }
}

function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasExitStatus(error, status) {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === status
  );
}

function asError(error) {
  return error instanceof Error
    ? error
    : new Error("Disposable Electron process cleanup failed");
}
