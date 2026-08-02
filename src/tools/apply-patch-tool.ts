import { constants } from "node:fs";
import {
  link,
  lstat,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  basename,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

import type { Tool } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export const APPLY_PATCH_LIMITS = {
  maxPatchBytes: 256 * 1024,
  maxFiles: 16,
  maxHunks: 128,
  maxFileBytes: 1024 * 1024,
  maxTotalWriteBytes: 2 * 1024 * 1024,
} as const;

const PROTECTED_SEGMENTS = new Set([
  ".aws",
  ".docker",
  ".git",
  ".gnupg",
  ".kube",
  ".npm-cache",
  ".ssh",
  "local-notes",
  "node_modules",
  "coverage",
  "dist",
  "build",
  "out",
  ".next",
  "trajectories",
]);
const PROTECTED_BASENAMES = new Set([
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
]);
const PROTECTED_EXTENSIONS = new Set([".key", ".pem", ".p12", ".pfx"]);

interface PatchFilesystem {
  link: typeof link;
  lstat: typeof lstat;
  open: typeof open;
  readFile: typeof readFile;
  realpath: typeof realpath;
  rename: typeof rename;
  rm: typeof rm;
  stat: typeof stat;
  unlink: typeof unlink;
}

interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

interface ParsedFilePatch {
  oldPath: string;
  newPath: string;
  hunks: ParsedHunk[];
}

interface PreparedFile {
  displayPath: string;
  targetPath: string;
  content: Buffer;
  originalContent: Buffer;
  mode: number;
  addedLines: number;
  deletedLines: number;
  tempPath: string;
  backupPath: string;
}

const defaultFilesystem: PatchFilesystem = {
  link,
  lstat,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
};

export function createApplyPatchTool(
  filesystem: Partial<PatchFilesystem> = {},
  idFactory: () => string = randomUUID,
): Tool {
  const fs = { ...defaultFilesystem, ...filesystem };

  return {
    readOnly: false,
    permission: {
      mode: "ask",
      reason: "workspace_write",
      summarize: () => "Apply a bounded patch to existing workspace files.",
    },
    definition: {
      name: "apply_patch",
      description:
        "Apply a bounded unified diff to existing UTF-8 files inside the workspace. The operation is validated in full before writing and is rolled back if a multi-file commit fails. File creation, deletion, rename, mode changes, symlinks, protected paths, search/replace, and whole-file writes are not supported.",
      inputSchema: {
        type: "object",
        properties: {
          patch: {
            type: "string",
            minLength: 1,
            description:
              "A unified diff containing ---/+++ file headers and one or more @@ hunks.",
          },
        },
        required: ["patch"],
        additionalProperties: false,
      },
    },
    executionMode: "serial",

    async execute(input, context) {
      const patch = parseInput(input);
      const parsedFiles = parsePatch(patch);
      const workspaceRoot = await resolveWorkspaceRoot(fs, context.cwd);
      const transactionId = idFactory().replaceAll(/[^a-zA-Z0-9_-]/gu, "");
      const prepared: PreparedFile[] = [];
      const targets = new Set<string>();
      let totalWriteBytes = 0;

      try {
        for (const filePatch of parsedFiles) {
          const target = await resolvePatchTarget(
            fs,
            workspaceRoot,
            filePatch,
          );
          if (targets.has(target.targetPath)) {
            fail(
              "INVALID_PATCH",
              `Patch contains the target more than once: ${target.displayPath}`,
            );
          }
          targets.add(target.targetPath);

          const originalContent = await readBoundedFile(
            fs,
            target.targetPath,
            target.displayPath,
          );
          const originalText = decodeUtf8(originalContent, target.displayPath);
          const applied = applyHunks(
            originalText,
            filePatch.hunks,
            target.displayPath,
          );
          const content = Buffer.from(applied.text, "utf8");
          if (content.byteLength > APPLY_PATCH_LIMITS.maxFileBytes) {
            fail(
              "PATCH_LIMIT_EXCEEDED",
              `Result exceeds the per-file limit for ${target.displayPath}.`,
            );
          }
          totalWriteBytes += content.byteLength;
          if (totalWriteBytes > APPLY_PATCH_LIMITS.maxTotalWriteBytes) {
            fail(
              "PATCH_LIMIT_EXCEEDED",
              "Patch exceeds the total write-size limit.",
            );
          }

          prepared.push({
            displayPath: target.displayPath,
            targetPath: target.targetPath,
            content,
            originalContent,
            mode: target.mode,
            addedLines: applied.addedLines,
            deletedLines: applied.deletedLines,
            tempPath: `${target.targetPath}.apply-patch-${transactionId}.tmp`,
            backupPath: `${target.targetPath}.apply-patch-${transactionId}.bak`,
          });
        }

        const warnings = await stageAndCommit(
          fs,
          workspaceRoot,
          prepared,
        );
        return {
          output: JSON.stringify({
            files: prepared.map((file) => ({
              path: file.displayPath,
              addedLines: file.addedLines,
              deletedLines: file.deletedLines,
            })),
            fileCount: prepared.length,
            addedLines: prepared.reduce(
              (sum, file) => sum + file.addedLines,
              0,
            ),
            deletedLines: prepared.reduce(
              (sum, file) => sum + file.deletedLines,
              0,
            ),
            warnings,
          }),
          workspaceChange: {
            status: "changed" as const,
            paths: prepared.map((file) => file.displayPath),
          },
        };
      } catch (error) {
        await cleanupArtifacts(
          fs,
          prepared,
          error instanceof ToolExecutionError &&
            error.code === "PATCH_RECOVERY_FAILED",
        );
        throw error;
      }
    },
  };
}

export const applyPatchTool = createApplyPatchTool();

function parseInput(input: unknown): string {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    fail("INVALID_INPUT", "apply_patch input must be an object.");
  }
  const record = input as Record<string, unknown>;
  const unknown = Object.keys(record).find((key) => key !== "patch");
  if (unknown) {
    fail("INVALID_INPUT", `apply_patch input contains unknown field: ${unknown}`);
  }
  if (typeof record.patch !== "string" || record.patch.length === 0) {
    fail("INVALID_INPUT", "patch must be a non-empty string.");
  }
  if (Buffer.byteLength(record.patch, "utf8") > APPLY_PATCH_LIMITS.maxPatchBytes) {
    fail("PATCH_LIMIT_EXCEEDED", "Patch exceeds the patch-size limit.");
  }
  if (record.patch.includes("\0")) {
    fail("INVALID_PATCH", "Patch must not contain NUL bytes.");
  }
  return record.patch;
}

function parsePatch(patch: string): ParsedFilePatch[] {
  const lines = patch.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const files: ParsedFilePatch[] = [];
  let index = 0;
  let hunkCount = 0;

  while (index < lines.length) {
    if (lines[index]?.startsWith("diff --git ")) {
      fail("INVALID_PATCH", "Git metadata lines are not supported.");
    }
    const oldHeader = lines[index];
    const newHeader = lines[index + 1];
    if (!oldHeader?.startsWith("--- ") || !newHeader?.startsWith("+++ ")) {
      fail("INVALID_PATCH", `Expected ---/+++ headers at patch line ${index + 1}.`);
    }
    const filePatch: ParsedFilePatch = {
      oldPath: parseHeaderPath(oldHeader.slice(4), index + 1),
      newPath: parseHeaderPath(newHeader.slice(4), index + 2),
      hunks: [],
    };
    index += 2;

    while (index < lines.length && lines[index]?.startsWith("@@ ")) {
      const header = lines[index] ?? "";
      const match =
        /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/u.exec(header);
      if (!match) {
        fail("INVALID_PATCH", `Invalid hunk header at patch line ${index + 1}.`);
      }
      const hunk: ParsedHunk = {
        oldStart: Number(match[1]),
        oldCount: Number(match[2] ?? "1"),
        newStart: Number(match[3]),
        newCount: Number(match[4] ?? "1"),
        lines: [],
      };
      index += 1;
      let seenOldLines = 0;
      let seenNewLines = 0;
      while (
        index < lines.length &&
        (seenOldLines < hunk.oldCount || seenNewLines < hunk.newCount)
      ) {
        const line = lines[index] ?? "";
        if (line.startsWith("\\ No newline at end of file")) {
          fail("INVALID_PATCH", "No-newline patch markers are not supported.");
        }
        if (![" ", "+", "-"].includes(line[0] ?? "")) {
          fail("INVALID_PATCH", `Invalid hunk line at patch line ${index + 1}.`);
        }
        hunk.lines.push(line);
        if (line[0] !== "+") {
          seenOldLines += 1;
        }
        if (line[0] !== "-") {
          seenNewLines += 1;
        }
        if (
          seenOldLines > hunk.oldCount ||
          seenNewLines > hunk.newCount
        ) {
          fail("INVALID_PATCH", "Hunk body exceeds its declared line counts.");
        }
        index += 1;
      }
      validateHunkCounts(hunk);
      filePatch.hunks.push(hunk);
      hunkCount += 1;
      if (hunkCount > APPLY_PATCH_LIMITS.maxHunks) {
        fail("PATCH_LIMIT_EXCEEDED", "Patch exceeds the hunk-count limit.");
      }
    }
    if (filePatch.hunks.length === 0) {
      fail("INVALID_PATCH", `File patch has no hunks: ${filePatch.newPath}`);
    }
    if (
      !filePatch.hunks.some((hunk) =>
        hunk.lines.some((line) => line[0] === "+" || line[0] === "-"),
      )
    ) {
      fail("INVALID_PATCH", `File patch has no changes: ${filePatch.newPath}`);
    }
    files.push(filePatch);
    if (files.length > APPLY_PATCH_LIMITS.maxFiles) {
      fail("PATCH_LIMIT_EXCEEDED", "Patch exceeds the file-count limit.");
    }
  }

  if (files.length === 0) {
    fail("INVALID_PATCH", "Patch does not contain a file change.");
  }
  return files;
}

function parseHeaderPath(value: string, line: number): string {
  if (value === "/dev/null") {
    fail("INVALID_PATCH", "File creation and deletion are not supported.");
  }
  if (value.length === 0 || value.includes("\t") || value.includes("\r")) {
    fail("INVALID_PATCH", `Invalid file header at patch line ${line}.`);
  }
  return value;
}

function validateHunkCounts(hunk: ParsedHunk): void {
  const oldCount = hunk.lines.filter((line) => line[0] !== "+").length;
  const newCount = hunk.lines.filter((line) => line[0] !== "-").length;
  if (
    oldCount !== hunk.oldCount ||
    newCount !== hunk.newCount ||
    hunk.oldStart < (hunk.oldCount === 0 ? 0 : 1) ||
    hunk.newStart < (hunk.newCount === 0 ? 0 : 1)
  ) {
    fail("INVALID_PATCH", "Hunk header counts do not match its body.");
  }
}

async function resolveWorkspaceRoot(
  fs: PatchFilesystem,
  cwd: string,
): Promise<string> {
  try {
    const root = await fs.realpath(resolve(cwd));
    const rootStat = await fs.stat(root);
    if (!rootStat.isDirectory()) {
      fail("FILESYSTEM_ERROR", "ToolContext.cwd is not a directory.");
    }
    return root;
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    fail("FILESYSTEM_ERROR", `Cannot resolve workspace: ${messageOf(error)}`);
  }
}

async function resolvePatchTarget(
  fs: PatchFilesystem,
  workspaceRoot: string,
  patch: ParsedFilePatch,
): Promise<{ targetPath: string; displayPath: string; mode: number }> {
  const hasGitPrefixes =
    !isAbsolute(patch.oldPath) &&
    !isAbsolute(patch.newPath) &&
    patch.oldPath.startsWith("a/") &&
    patch.newPath.startsWith("b/");
  const oldRequested = hasGitPrefixes
    ? patch.oldPath.slice(2)
    : patch.oldPath;
  const newRequested = hasGitPrefixes
    ? patch.newPath.slice(2)
    : patch.newPath;
  const oldCandidate = resolveCandidate(workspaceRoot, oldRequested);
  const newCandidate = resolveCandidate(workspaceRoot, newRequested);
  if (oldCandidate !== newCandidate) {
    fail("INVALID_PATCH", "Rename patches are not supported.");
  }
  if (!isAbsolute(oldRequested)) {
    assertInsideWorkspace(workspaceRoot, oldCandidate, oldRequested);
    assertUnprotected(relative(workspaceRoot, oldCandidate));
    await assertNoSymlinkComponents(
      fs,
      workspaceRoot,
      oldCandidate,
      oldRequested,
    );
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await fs.realpath(oldCandidate);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      fail("PATH_NOT_FOUND", `Patch target does not exist: ${oldRequested}`);
    }
    fail("FILESYSTEM_ERROR", `Cannot resolve ${oldRequested}: ${messageOf(error)}`);
  }
  assertInsideWorkspace(workspaceRoot, resolvedTarget, oldRequested);
  const displayPath = relative(workspaceRoot, resolvedTarget) || ".";
  assertUnprotected(displayPath);
  if (
    isAbsolute(oldRequested) &&
    resolve(oldRequested) === resolvedTarget
  ) {
    await assertNoSymlinkComponents(
      fs,
      workspaceRoot,
      resolvedTarget,
      oldRequested,
    );
  } else if (isAbsolute(oldRequested)) {
    fail(
      "SYMLINK_NOT_ALLOWED",
      `Absolute patch path resolves through a symlink: ${oldRequested}`,
    );
  }

  try {
    const linkStat = await fs.lstat(oldCandidate);
    if (linkStat.isSymbolicLink()) {
      fail("SYMLINK_NOT_ALLOWED", `Patch target is a symlink: ${oldRequested}`);
    }
    const targetStat = await fs.stat(resolvedTarget);
    if (targetStat.isDirectory()) {
      fail("PATH_IS_DIRECTORY", `Patch target is a directory: ${oldRequested}`);
    }
    if (!targetStat.isFile()) {
      fail("FILESYSTEM_ERROR", `Patch target is not a regular file: ${oldRequested}`);
    }
    if ((targetStat.mode & 0o7000) !== 0) {
      fail(
        "UNSUPPORTED_FILE_MODE",
        `Patch target has special POSIX mode bits that cannot be preserved safely: ${oldRequested}`,
      );
    }
    return {
      targetPath: resolvedTarget,
      displayPath,
      mode: targetStat.mode,
    };
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    fail("FILESYSTEM_ERROR", `Cannot inspect ${oldRequested}: ${messageOf(error)}`);
  }
}

async function assertNoSymlinkComponents(
  fs: PatchFilesystem,
  workspaceRoot: string,
  candidate: string,
  requested: string,
): Promise<void> {
  const relativePath = relative(workspaceRoot, candidate);
  let current = workspaceRoot;
  for (const segment of relativePath.split(sep)) {
    current = resolve(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        fail(
          "SYMLINK_NOT_ALLOWED",
          `Patch path contains a symlink: ${requested}`,
        );
      }
    } catch (error) {
      if (error instanceof ToolExecutionError) {
        throw error;
      }
      if (isNodeError(error, "ENOENT")) {
        fail("PATH_NOT_FOUND", `Patch target does not exist: ${requested}`);
      }
      fail("FILESYSTEM_ERROR", `Cannot inspect ${requested}: ${messageOf(error)}`);
    }
  }
}

function resolveCandidate(workspaceRoot: string, requested: string): string {
  return isAbsolute(requested)
    ? resolve(requested)
    : resolve(workspaceRoot, requested);
}

function assertInsideWorkspace(
  workspaceRoot: string,
  target: string,
  requested: string,
): void {
  const relativePath = relative(workspaceRoot, target);
  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    fail("PATH_OUTSIDE_WORKSPACE", `Path escapes workspace: ${requested}`);
  }
}

function assertUnprotected(displayPath: string): void {
  const segments = displayPath
    .split(sep)
    .map((segment) => segment.toLowerCase());
  const lowerBase = basename(displayPath).toLowerCase();
  const extension = lowerBase.slice(lowerBase.lastIndexOf("."));
  if (
    segments.some((segment) => PROTECTED_SEGMENTS.has(segment)) ||
    segments.some(
      (segment, index) =>
        segment === "generated" && segments[index - 1] === "reports",
    ) ||
    lowerBase === ".env" ||
    lowerBase.startsWith(".env.") ||
    PROTECTED_BASENAMES.has(lowerBase) ||
    lowerBase === "credentials" ||
    lowerBase.startsWith("credentials.") ||
    lowerBase === "secrets" ||
    lowerBase.startsWith("secrets.") ||
    PROTECTED_EXTENSIONS.has(extension)
  ) {
    fail("PROTECTED_PATH", `Patch target is protected: ${displayPath}`);
  }
}

async function readBoundedFile(
  fs: PatchFilesystem,
  path: string,
  displayPath: string,
): Promise<Buffer> {
  try {
    const handle = await fs.open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const fileStat = await handle.stat();
      if (fileStat.size > APPLY_PATCH_LIMITS.maxFileBytes) {
        fail("FILE_TOO_LARGE", `Patch target is too large: ${displayPath}`);
      }
      const content = await handle.readFile();
      if (content.byteLength > APPLY_PATCH_LIMITS.maxFileBytes) {
        fail("FILE_TOO_LARGE", `Patch target is too large: ${displayPath}`);
      }
      if (content.includes(0)) {
        fail("BINARY_FILE", `Patch target appears to be binary: ${displayPath}`);
      }
      return content;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    fail("FILESYSTEM_ERROR", `Cannot read ${displayPath}: ${messageOf(error)}`);
  }
}

function decodeUtf8(content: Buffer, displayPath: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    fail("INVALID_TEXT_ENCODING", `File is not valid UTF-8: ${displayPath}`);
  }
}

function applyHunks(
  original: string,
  hunks: ParsedHunk[],
  displayPath: string,
): {
  text: string;
  addedLines: number;
  deletedLines: number;
} {
  const hadFinalNewline = original.endsWith("\n");
  const source =
    original.length === 0
      ? []
      : original
          .split("\n")
          .slice(0, hadFinalNewline ? -1 : undefined);
  const output: string[] = [];
  let sourceIndex = 0;
  let addedLines = 0;
  let deletedLines = 0;

  for (const hunk of hunks) {
    const hunkIndex =
      hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (hunkIndex < sourceIndex || hunkIndex > source.length) {
      fail("PATCH_CONFLICT", `Hunks overlap or are out of range: ${displayPath}`);
    }
    output.push(...source.slice(sourceIndex, hunkIndex));
    sourceIndex = hunkIndex;
    const newHunkIndex =
      hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    if (newHunkIndex !== output.length) {
      fail(
        "PATCH_CONFLICT",
        `Hunk new-file offset does not match: ${displayPath}`,
      );
    }

    for (const patchLine of hunk.lines) {
      const operation = patchLine[0];
      const text = patchLine.slice(1);
      if (operation === " ") {
        if (source[sourceIndex] !== text) {
          fail("PATCH_CONFLICT", `Hunk context does not match: ${displayPath}`);
        }
        output.push(text);
        sourceIndex += 1;
      } else if (operation === "-") {
        if (source[sourceIndex] !== text) {
          fail("PATCH_CONFLICT", `Hunk removal does not match: ${displayPath}`);
        }
        sourceIndex += 1;
        deletedLines += 1;
      } else {
        output.push(text);
        addedLines += 1;
      }
    }
  }
  output.push(...source.slice(sourceIndex));
  const joined = output.join("\n");
  return {
    text: output.length > 0 && hadFinalNewline ? `${joined}\n` : joined,
    addedLines,
    deletedLines,
  };
}

async function stageAndCommit(
  fs: PatchFilesystem,
  workspaceRoot: string,
  files: PreparedFile[],
): Promise<string[]> {
  const backups: PreparedFile[] = [];
  const committed: PreparedFile[] = [];

  try {
    for (const file of files) {
      await revalidateTarget(fs, workspaceRoot, file);
      await stageTempFile(fs, file);
    }
    for (const file of files) {
      await revalidateTarget(fs, workspaceRoot, file);
      await fs.link(file.targetPath, file.backupPath);
      backups.push(file);
    }
    for (const file of files) {
      await fs.rename(file.tempPath, file.targetPath);
      committed.push(file);
    }
  } catch (error) {
    if (committed.length === 0 && error instanceof ToolExecutionError) {
      throw error;
    }
    const recoveryFailures: Array<{
      file: PreparedFile;
      error: string;
    }> = [];
    const recovered = new Set<PreparedFile>();
    for (const file of [...committed].reverse()) {
      try {
        await fs.rename(file.backupPath, file.targetPath);
        recovered.add(file);
      } catch (recoveryError) {
        recoveryFailures.push({
          file,
          error: messageOf(recoveryError),
        });
      }
    }
    if (recoveryFailures.length > 0) {
      const retainedBackups = await findRetainedBackups(fs, backups);
      throw new ToolExecutionError(
        "PATCH_RECOVERY_FAILED",
        `Patch commit failed and automatic recovery was incomplete (${recoveryFailures.map(({ file, error: recoveryError }) => `${file.displayPath}: ${recoveryError}`).join("; ")}). Manual recovery may be required.`,
        { cause: error },
        {
          affectedPaths: committed.map((file) => file.displayPath),
          unrecoveredPaths: recoveryFailures.map(
            ({ file }) => file.displayPath,
          ),
          recoveredPaths: committed
            .filter((file) => recovered.has(file))
            .map((file) => file.displayPath),
          unchangedPaths: backups
            .filter((file) => !committed.includes(file))
            .map((file) => file.displayPath),
          backupPathsPreserved: retainedBackups.map((file) =>
            relative(workspaceRoot, file.backupPath),
          ),
        },
      );
    }
    throw new ToolExecutionError(
      "PATCH_WRITE_FAILED",
      `Patch commit failed and was rolled back. No files were modified. Cause: ${messageOf(error)}`,
      { cause: error },
    );
  }

  const cleanupResults = await Promise.allSettled(
    backups.map((file) => fs.unlink(file.backupPath)),
  );
  return cleanupResults.flatMap((result, index) =>
    result.status === "rejected"
      ? [
          `Committed successfully but could not remove backup for ${backups[index]?.displayPath ?? "unknown path"}.`,
        ]
      : [],
  );
}

async function stageTempFile(
  fs: PatchFilesystem,
  file: PreparedFile,
): Promise<void> {
  const handle = await fs.open(
    file.tempPath,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    file.mode & 0o777,
  );
  try {
    await handle.writeFile(file.content);
    await handle.chmod(file.mode & 0o777);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function findRetainedBackups(
  fs: PatchFilesystem,
  files: PreparedFile[],
): Promise<PreparedFile[]> {
  const results = await Promise.all(
    files.map(async (file) => {
      try {
        await fs.lstat(file.backupPath);
        return file;
      } catch {
        return undefined;
      }
    }),
  );
  return results.filter((file): file is PreparedFile => file !== undefined);
}

async function revalidateTarget(
  fs: PatchFilesystem,
  workspaceRoot: string,
  file: PreparedFile,
): Promise<void> {
  try {
    const resolved = await fs.realpath(file.targetPath);
    assertInsideWorkspace(workspaceRoot, resolved, file.displayPath);
    const targetStat = await fs.lstat(file.targetPath);
    if (targetStat.isSymbolicLink() || resolved !== file.targetPath) {
      fail("SYMLINK_NOT_ALLOWED", `Patch target changed: ${file.displayPath}`);
    }
    const current = await readBoundedFile(
      fs,
      file.targetPath,
      file.displayPath,
    );
    if (!current.equals(file.originalContent)) {
      fail("PATCH_CONFLICT", `Patch target changed during validation: ${file.displayPath}`);
    }
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    fail("FILESYSTEM_ERROR", `Cannot revalidate ${file.displayPath}: ${messageOf(error)}`);
  }
}

async function cleanupArtifacts(
  fs: PatchFilesystem,
  files: PreparedFile[],
  preserveBackups = false,
): Promise<void> {
  await Promise.all(
    files.flatMap((file) => {
      const removals = [
        fs.rm(file.tempPath, { force: true }).catch(() => undefined),
      ];
      if (!preserveBackups) {
        removals.push(
          fs.rm(file.backupPath, { force: true }).catch(() => undefined),
        );
      }
      return removals;
    }),
  );
}

function fail(
  code: ConstructorParameters<typeof ToolExecutionError>[0],
  message: string,
): never {
  throw new ToolExecutionError(
    code,
    `${message} No files were modified.`,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
