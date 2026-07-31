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

const root = process.cwd();
const temporaryRoot = await mkdtemp(
  join(tmpdir(), "studyai-electron-disposable-"),
);
let disposableApp;
try {
const isolatedHome = join(temporaryRoot, "home");
await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
const smokeApp = join(root, "scripts", "electron-runtime-smoke-app.mjs");
const resultPath = join(isolatedHome, "electron-smoke-result.json");
let executable;
let args;

if (process.platform === "darwin") {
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
    "studyAI Electron Smoke.app",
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
  await mkdir(join(packagedApp, "scripts"), {
    recursive: true,
    mode: 0o700,
  });
  await mkdir(join(packagedApp, "gui-prototype"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    join(packagedApp, "package.json"),
    `${JSON.stringify({
      name: "studyai-electron-disposable-smoke",
      version: "0.0.0",
      private: true,
      type: "module",
      main: "scripts/electron-runtime-smoke-app.mjs",
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await cp(
    smokeApp,
    join(packagedApp, "scripts", "electron-runtime-smoke-app.mjs"),
  );
  await cp(
    join(root, "dist-electron"),
    join(packagedApp, "dist-electron"),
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
      "Set :CFBundleIdentifier com.studyai.disposable-smoke",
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
  executable = join(
    disposableApp,
    "Contents",
    "MacOS",
    "Electron",
  );
  args = [];
} else {
  executable = join(
    root,
    "electron-runtime",
    "node_modules",
    ".bin",
    process.platform === "win32" ? "electron.cmd" : "electron",
  );
  args = [smokeApp];
}
accessSync(executable, constants.X_OK);
const stdoutPath = join(temporaryRoot, "electron-stdout.log");
const stderrPath = join(temporaryRoot, "electron-stderr.log");
let launchCommand = executable;
let launchArgs = args;
if (process.platform === "darwin") {
  await writeFile(stdoutPath, "", { mode: 0o600 });
  await writeFile(stderrPath, "", { mode: 0o600 });
  launchCommand = "/usr/bin/open";
  launchArgs = [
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
    "--env",
    `STUDYAI_ELECTRON_SMOKE_RESULT=${resultPath}`,
    disposableApp,
  ];
}

const child = spawn(
  launchCommand,
  launchArgs,
  {
    cwd: temporaryRoot,
    env: {
      HOME: isolatedHome,
      LANG: process.env.LANG ?? "C.UTF-8",
      LC_ALL: process.env.LC_ALL ?? "",
      PATH: process.env.PATH ?? "",
      TMPDIR: isolatedHome,
      STUDYAI_ELECTRON_SMOKE_RESULT: resultPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);

let stdout = "";
let stderr = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout?.on("data", (chunk) => {
  stdout += chunk;
});
child.stderr?.on("data", (chunk) => {
  stderr += chunk;
  if (chunk.startsWith("STUDYAI_ELECTRON_SMOKE_STEP ")) {
    process.stderr.write(chunk);
  }
});

const timeout = setTimeout(() => {
  terminateDisposableApp("SIGTERM");
  child.kill("SIGTERM");
  setTimeout(() => {
    terminateDisposableApp("SIGKILL");
    child.kill("SIGKILL");
  }, 2_000).unref();
}, 60_000);
let exitCode;
try {
  exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve(signal === null ? (code ?? 1) : 1);
    });
  });
} finally {
  clearTimeout(timeout);
}
if (process.platform === "darwin") {
  stdout = await readFile(stdoutPath, "utf8");
  stderr = await readFile(stderrPath, "utf8");
}

let resultText = "";
try {
  resultText = (await readFile(resultPath, "utf8")).trim();
  JSON.parse(resultText);
} catch {
  resultText = "";
}
if (exitCode !== 0 || resultText.length === 0) {
  const detail = stderr.trim().slice(-5_000);
  throw new Error(
    `Electron runtime smoke failed with exit ${exitCode}. ${detail}`,
  );
}
process.stdout.write(
  `STUDYAI_ELECTRON_SMOKE_OK ${resultText} mode=${process.platform === "darwin" ? "disposable-adhoc-signed-app" : "runtime-script"}\n`,
);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

function terminateDisposableApp(signal) {
  if (process.platform !== "darwin" || disposableApp === undefined) {
    return;
  }
  try {
    const pattern = disposableApp.replace(
      /[.*+?^${}()|[\]\\]/gu,
      "\\$&",
    );
    const pids = execFileSync("/usr/bin/pgrep", ["-f", pattern], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const value of pids.trim().split(/\s+/u)) {
      const pid = Number(value);
      if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
        process.kill(pid, signal);
      }
    }
  } catch {
    // No disposable app process is alive.
  }
}
