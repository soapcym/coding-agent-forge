import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";

import {
  serializeTuiReleaseReport,
} from "./tui-release-gate.js";
import {
  createPackageSmokeResult,
  runTuiReleaseSuite,
} from "./tui-release-suite.js";

const PINNED_NODE_VERSION = "20.19.5";
const MAX_COMMAND_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_COMMAND_DURATION_MS = 30_000;
const root = process.cwd();
const outputRoot = resolve(
  root,
  readArgument("--out-dir") ??
    "reports/generated/action-16/release",
);

if (process.versions.node !== PINNED_NODE_VERSION) {
  throw new Error(
    `Action 16 release packaging requires Node ${PINNED_NODE_VERSION}; received ${process.versions.node}.`,
  );
}

const temporaryRoot = await mkdtemp(
  join(tmpdir(), "coding-agent-tui-release-"),
);
try {
  const stage = join(temporaryRoot, "package");
  const artifactStage = join(temporaryRoot, "artifacts");
  await mkdir(stage, { recursive: true });
  await mkdir(artifactStage, { recursive: true });
  for (const directory of [
    "agent",
    "approval",
    "cli",
    "context",
    "core",
    "runtime",
    "session",
    "tools",
    "trajectory",
  ]) {
    await cp(
      join(root, "dist", directory),
      join(stage, "dist", directory),
      { recursive: true },
    );
  }
  for (const file of [
    "demo.js",
    "replay-cli.js",
    "models/fake-model.js",
    "models/model.js",
    "evaluation/agent-loop-adapter.js",
    "evaluation/edit-protocol-aggregate.js",
    "evaluation/edit-protocol-experiment.js",
    "evaluation/edit-protocol-matrix.js",
    "evaluation/edit-protocol-types.js",
    "evaluation/grader.js",
    "evaluation/offline-edit-protocol-agent.js",
    "evaluation/runner.js",
    "evaluation/tasks.js",
    "evaluation/tui-release-cli.js",
    "evaluation/tui-release-gate.js",
    "evaluation/tui-release-suite.js",
    "evaluation/tui-release-types.js",
    "evaluation/types.js",
    "evaluation/workspace.js",
  ]) {
    const destination = join(stage, "dist", file);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(root, "dist", file), destination);
  }
  await cp(join(root, "evaluation"), join(stage, "evaluation"), {
    recursive: true,
  });
  await rm(
    join(stage, "evaluation", "live-edit-protocol.config.example.json"),
    { force: true },
  );
  await cp(join(root, "README.md"), join(stage, "README.md"));
  await cp(
    join(root, "TUI_ROADMAP.md"),
    join(stage, "TUI_ROADMAP.md"),
  );

  const sourcePackage = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ) as { version?: string };
  await writeFile(
    join(stage, "package.json"),
    `${JSON.stringify(
      {
        name: "coding-agent-tui-release-candidate",
        version: sourcePackage.version ?? "0.0.0",
        private: true,
        type: "module",
        license: "UNLICENSED",
        engines: { node: `=${PINNED_NODE_VERSION}` },
        bin: {
          "coding-agent-tui": "dist/cli/main.js",
          "coding-agent-tui-gate":
            "dist/evaluation/tui-release-cli.js",
          "coding-agent-replay": "dist/replay-cli.js",
        },
        files: ["dist", "evaluation", "README.md", "TUI_ROADMAP.md"],
      },
      null,
      2,
    )}\n`,
  );

  await mkdir(dirname(outputRoot), { recursive: true });
  if (await pathExists(outputRoot)) {
    throw new Error(
      `Release output already exists and will not be overwritten: ${outputRoot}`,
    );
  }
  const pack = await runCommand(
    "npm",
    [
      "pack",
      stage,
      "--json",
      "--pack-destination",
      artifactStage,
    ],
    root,
  );
  const packResult = JSON.parse(pack.stdout) as Array<{
    filename: string;
  }>;
  const filename = packResult[0]?.filename;
  if (!filename) {
    throw new Error("npm pack did not return an artifact filename.");
  }
  const stagedTarballPath = join(artifactStage, filename);
  const checksumSha256 = createHash("sha256")
    .update(await readFile(stagedTarballPath))
    .digest("hex");

  const installRoot = join(temporaryRoot, "install");
  await mkdir(installRoot, { recursive: true });
  await writeFile(
    join(installRoot, "package.json"),
    '{"name":"action-16-install-smoke","private":true}\n',
  );
  await runCommand(
    "npm",
    ["install", "--ignore-scripts", "--offline", stagedTarballPath],
    installRoot,
  );
  const binRoot = join(installRoot, "node_modules", ".bin");
  const tui = await runCommand(
    process.execPath,
    [join(binRoot, "coding-agent-tui")],
    installRoot,
    "help\nexit\n",
  );
  if (
    !tui.stdout.includes("Commands:") ||
    !tui.stdout.includes("Goodbye.")
  ) {
    throw new Error("Installed TUI help/exit smoke did not pass.");
  }
  if (process.platform !== "darwin") {
    throw new Error(
      "This Action 16 release candidate currently verifies only macOS PTY packaging.",
    );
  }
  const pty = await runCommand(
    "/usr/bin/expect",
    [
      "-c",
      [
        "set timeout 5",
        "spawn $env(ACTION16_NODE_PATH) $env(ACTION16_TUI_PATH)",
        'expect "agent> "',
        'send "help\\r"',
        'expect "Commands:"',
        'expect "agent> "',
        'send "exit\\r"',
        'expect "Goodbye."',
        "expect eof",
      ].join("\n"),
    ],
    installRoot,
    undefined,
    {
      ACTION16_NODE_PATH: process.execPath,
      ACTION16_TUI_PATH: join(binRoot, "coding-agent-tui"),
    },
  );
  if (
    !pty.stdout.includes("Commands:") ||
    !pty.stdout.includes("Goodbye.")
  ) {
    throw new Error("Installed macOS PTY smoke did not pass.");
  }

  await runCommand(
    process.execPath,
    [
      join(
        installRoot,
        "node_modules",
        "coding-agent-tui-release-candidate",
        "dist",
        "demo.js",
      ),
    ],
    installRoot,
  );
  const replay = await runCommand(
    process.execPath,
    [
      join(binRoot, "coding-agent-replay"),
      join(installRoot, "trajectories", "demo.jsonl"),
    ],
    installRoot,
  );
  const replayJson = JSON.parse(replay.stdout) as {
    complete?: boolean;
  };
  if (replayJson.complete !== true) {
    throw new Error("Installed read-only replay smoke did not pass.");
  }

  const gate = await runCommand(
    process.execPath,
    [join(binRoot, "coding-agent-tui-gate")],
    installRoot,
  );
  const installedReport = JSON.parse(gate.stdout) as {
    passed?: boolean;
    releaseAttestation?: string;
    realModel?: { status?: string };
  };
  if (
    installedReport.passed !== true ||
    installedReport.releaseAttestation !== "builder_only" ||
    installedReport.realModel?.status !== "not_run"
  ) {
    throw new Error("Installed full offline TUI gate did not pass.");
  }

  const report = await runTuiReleaseSuite({
    evaluationId: "action-16-release-candidate",
    packageSmoke: createPackageSmokeResult(checksumSha256),
  });
  if (!report.passed) {
    throw new Error("Action 16 release report did not pass.");
  }
  await writeFile(
    join(artifactStage, "tui-release-report.json"),
    serializeTuiReleaseReport(report),
    {
    flag: "wx",
    },
  );
  const manifest = {
    schemaVersion: "1.0",
    package: {
      filename,
      checksum: {
        algorithm: "sha256",
        value: checksumSha256,
      },
      nodeVersion: PINNED_NODE_VERSION,
      license: "UNLICENSED",
      liveProviderModules: "excluded",
      supportedPlatform: "darwin-arm64",
      entryCommands: [
        "coding-agent-tui",
        "coding-agent-tui-gate",
        "coding-agent-replay",
      ],
      files: await listFiles(stage),
    },
    verification: {
      cleanInstall: "passed",
      pty: "passed",
      help: "passed",
      fakeModelDemo: "passed",
      replay: "passed",
      offlineGate: "passed",
    },
    realModel: {
      provider: "MiniMax",
      authorization: "not_authorized",
      status: "not_run",
    },
    limits: [
      "Private local release candidate; no npm publish, Git tag, or remote release.",
      "FakeModel evidence validates the harness and interaction contracts, not live-model quality.",
      "Process-local recovery does not persist across CLI restarts.",
      `Every packaging/install/smoke subprocess has a ${MAX_COMMAND_DURATION_MS}ms hard timeout and a ${MAX_COMMAND_OUTPUT_BYTES}-byte combined output limit.`,
      "UNLICENSED until the project owner selects a distribution license.",
    ],
    rollback:
      "Remove the locally installed candidate or return to the previous local tarball; no global install or remote state is changed.",
  };
  await writeFile(
    join(artifactStage, "release-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { flag: "wx" },
  );
  await rename(artifactStage, outputRoot);
  const tarballPath = join(outputRoot, filename);
  const reportPath = join(outputRoot, "tui-release-report.json");
  const manifestPath = join(outputRoot, "release-manifest.json");
  process.stdout.write(
    `${JSON.stringify(
      {
        packagePath: tarballPath,
        checksumSha256,
        reportPath,
        manifestPath,
      },
      null,
      2,
    )}\n`,
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

function readArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = process.argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`${name} requires a value.`);
  }
  return value;
}

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  input?: string,
  extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        npm_config_cache: join(temporaryRoot, "npm-cache"),
        NO_PROXY: "*",
        no_proxy: "*",
        ...extraEnv,
      },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      fail(
        new Error(
          `${basename(command)} exceeded ${MAX_COMMAND_DURATION_MS}ms.`,
        ),
      );
    }, MAX_COMMAND_DURATION_MS);
    timer.unref?.();
    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      rejectCommand(error);
    };
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_COMMAND_OUTPUT_BYTES) {
        fail(new Error("Release smoke output exceeded its limit."));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", fail);
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const result = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code === 0) {
        resolveCommand(result);
      } else {
        rejectCommand(
          new Error(
            `${basename(command)} exited with ${code}: ${result.stderr}`,
          ),
        );
      }
    });
    child.stdin.end(input);
  });
}

async function listFiles(rootPath: string): Promise<string[]> {
  const output: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(join(directory, entry.name), relative);
      } else if (entry.isFile()) {
        output.push(relative);
      }
    }
  };
  await walk(rootPath, "");
  return output;
}
