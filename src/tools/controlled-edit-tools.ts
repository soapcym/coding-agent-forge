import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  open,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { Tool } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export const CONTROLLED_EDIT_LIMITS = {
  maxPathBytes: 4096,
  maxSearchBytes: 64 * 1024,
  maxReplacementBytes: 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  maxOutputBytes: 16 * 1024,
  maxExpectedOccurrences: 10_000,
} as const;

const PROTECTED_SEGMENTS = new Set([
  ".aws",
  ".docker",
  ".git",
  ".gnupg",
  ".kube",
  ".npm-cache",
  ".ssh",
  "build",
  "coverage",
  "dist",
  "local-notes",
  "node_modules",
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
const PROTECTED_EXTENSIONS = new Set([".key", ".p12", ".pem", ".pfx"]);

interface EditFilesystem {
  link: typeof link;
  lstat: typeof lstat;
  open: typeof open;
  realpath: typeof realpath;
  rename: typeof rename;
  stat: typeof stat;
  unlink: typeof unlink;
}

interface ExistingTarget {
  kind: "existing";
  targetPath: string;
  displayPath: string;
  originalContent: Buffer;
  mode: number;
  device: number;
  inode: number;
}

interface NewTarget {
  kind: "new";
  targetPath: string;
  displayPath: string;
  parentPath: string;
}

type EditTarget = ExistingTarget | NewTarget;

const defaultFilesystem: EditFilesystem = {
  link,
  lstat,
  open,
  realpath,
  rename,
  stat,
  unlink,
};

export function createSearchReplaceTool(
  filesystem: Partial<EditFilesystem> = {},
  idFactory: () => string = randomUUID,
): Tool {
  const fs = { ...defaultFilesystem, ...filesystem };
  return {
    readOnly: false,
    permission: {
      mode: "ask",
      reason: "workspace_write",
      summarize: (input) => summarizeEditRequest("search/replace", input),
    },
    definition: {
      name: "search_replace",
      description:
        "Replace an exact literal UTF-8 string in one existing workspace file. By default the search must occur exactly once; expectedOccurrences explicitly permits a bounded exact count. Missing, ambiguous, stale, protected, symlink, binary, and oversized targets are rejected before an atomic single-file replacement.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          search: { type: "string", minLength: 1 },
          replace: { type: "string" },
          expectedOccurrences: {
            type: "integer",
            minimum: 1,
            maximum: CONTROLLED_EDIT_LIMITS.maxExpectedOccurrences,
          },
        },
        required: ["path", "search", "replace"],
        additionalProperties: false,
      },
    },
    executionMode: "serial",

    async execute(input, context) {
      const request = parseSearchReplaceInput(input);
      const workspaceRoot = await resolveWorkspaceRoot(fs, context.cwd);
      const target = await resolveExistingTarget(
        fs,
        workspaceRoot,
        request.path,
      );
      const originalText = decodeUtf8(target.originalContent, target.displayPath);
      const occurrences = countOccurrences(originalText, request.search);
      if (occurrences === 0) {
        fail(
          "SEARCH_NOT_FOUND",
          `Search text was not found in ${target.displayPath}. No file was modified.`,
        );
      }
      if (request.expectedOccurrences === undefined && occurrences > 1) {
        fail(
          "SEARCH_AMBIGUOUS",
          `Search text occurs ${occurrences} times in ${target.displayPath}; expected exactly one occurrence. No file was modified.`,
          { actualOccurrences: occurrences, expectedOccurrences: 1 },
        );
      }
      const expected = request.expectedOccurrences ?? 1;
      if (occurrences !== expected) {
        fail(
          "SEARCH_MATCH_COUNT_MISMATCH",
          `Search text occurs ${occurrences} times in ${target.displayPath}; expected ${expected}. No file was modified.`,
          { actualOccurrences: occurrences, expectedOccurrences: expected },
        );
      }
      const result = originalText.split(request.search).join(request.replace);
      const content = encodeUtf8Strict(result, "result");
      assertContentLimit(content);
      const output = boundedOutput({
        path: target.displayPath,
        occurrencesReplaced: occurrences,
        bytesWritten: content.byteLength,
        operation: "search_replace",
      });
      await commitAtomicEdit(
        fs,
        workspaceRoot,
        target,
        content,
        idFactory,
      );
      return {
        ...output,
        workspaceChange: {
          status: "changed" as const,
          paths: [target.displayPath],
        },
      };
    },
  };
}

export function createWriteFileTool(
  filesystem: Partial<EditFilesystem> = {},
  idFactory: () => string = randomUUID,
): Tool {
  const fs = { ...defaultFilesystem, ...filesystem };
  return {
    readOnly: false,
    permission: {
      mode: "ask",
      reason: "workspace_write",
      summarize: (input) => summarizeEditRequest("whole-file write", input),
    },
    definition: {
      name: "write_file",
      description:
        "Atomically write complete UTF-8 text to one workspace file. mode must be explicit: overwrite requires an existing regular file and preserves ordinary rwx bits; create requires a missing target under an existing real directory and creates it with mode 0600. Protected paths and symlinks are rejected.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          content: { type: "string" },
          mode: { type: "string", enum: ["create", "overwrite"] },
        },
        required: ["path", "content", "mode"],
        additionalProperties: false,
      },
    },
    executionMode: "serial",

    async execute(input, context) {
      const request = parseWriteFileInput(input);
      const workspaceRoot = await resolveWorkspaceRoot(fs, context.cwd);
      const content = encodeUtf8Strict(request.content, "content");
      assertContentLimit(content);
      const target =
        request.mode === "overwrite"
          ? await resolveExistingTarget(fs, workspaceRoot, request.path)
          : await resolveNewTarget(fs, workspaceRoot, request.path);
      const output = boundedOutput({
        path: target.displayPath,
        mode: request.mode,
        bytesWritten: content.byteLength,
        operation: "write_file",
      });
      await commitAtomicEdit(
        fs,
        workspaceRoot,
        target,
        content,
        idFactory,
      );
      return {
        ...output,
        workspaceChange: {
          status: "changed" as const,
          paths: [target.displayPath],
        },
      };
    },
  };
}

export const searchReplaceTool = createSearchReplaceTool();
export const writeFileTool = createWriteFileTool();
export const controlledEditTools = [searchReplaceTool, writeFileTool];

function summarizeEditRequest(operation: string, input: unknown): string {
  if (typeof input !== "object" || input === null) {
    return `Request a ${operation} with invalid input.`;
  }
  const record = input as Record<string, unknown>;
  const path = typeof record.path === "string" ? record.path : "(invalid path)";
  const mode = typeof record.mode === "string" ? ` in ${record.mode} mode` : "";
  return `Request a ${operation}${mode} for ${path}.`;
}

function parseSearchReplaceInput(input: unknown): {
  path: string;
  search: string;
  replace: string;
  expectedOccurrences?: number;
} {
  const record = parseObject(
    input,
    "search_replace",
    new Set(["path", "search", "replace", "expectedOccurrences"]),
  );
  const path = parsePath(record.path);
  if (typeof record.search !== "string" || record.search.length === 0) {
    fail("INVALID_INPUT", "search must be a non-empty string.");
  }
  if (typeof record.replace !== "string") {
    fail("INVALID_INPUT", "replace must be a string.");
  }
  const search = validateTextInput(
    record.search,
    "search",
    CONTROLLED_EDIT_LIMITS.maxSearchBytes,
  );
  const replace = validateTextInput(
    record.replace,
    "replace",
    CONTROLLED_EDIT_LIMITS.maxReplacementBytes,
  );
  const expectedOccurrences = record.expectedOccurrences;
  if (
    expectedOccurrences !== undefined &&
    (!Number.isSafeInteger(expectedOccurrences) ||
      (expectedOccurrences as number) < 1 ||
      (expectedOccurrences as number) >
        CONTROLLED_EDIT_LIMITS.maxExpectedOccurrences)
  ) {
    fail(
      "INVALID_INPUT",
      `expectedOccurrences must be an integer from 1 to ${CONTROLLED_EDIT_LIMITS.maxExpectedOccurrences}.`,
    );
  }
  return {
    path,
    search,
    replace,
    ...(expectedOccurrences !== undefined
      ? { expectedOccurrences: expectedOccurrences as number }
      : {}),
  };
}

function parseWriteFileInput(input: unknown): {
  path: string;
  content: string;
  mode: "create" | "overwrite";
} {
  const record = parseObject(
    input,
    "write_file",
    new Set(["path", "content", "mode"]),
  );
  const path = parsePath(record.path);
  if (typeof record.content !== "string") {
    fail("INVALID_INPUT", "content must be a string.");
  }
  if (record.mode !== "create" && record.mode !== "overwrite") {
    fail("INVALID_INPUT", 'mode must be exactly "create" or "overwrite".');
  }
  validateTextInput(
    record.content,
    "content",
    CONTROLLED_EDIT_LIMITS.maxFileBytes,
  );
  return { path, content: record.content, mode: record.mode };
}

function parseObject(
  input: unknown,
  toolName: string,
  allowed: Set<string>,
): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    fail("INVALID_INPUT", `${toolName} input must be an object.`);
  }
  const record = input as Record<string, unknown>;
  const unknown = Object.keys(record).find((key) => !allowed.has(key));
  if (unknown) {
    fail("INVALID_INPUT", `${toolName} input contains unknown field: ${unknown}`);
  }
  return record;
}

function parsePath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    fail("INVALID_INPUT", "path must be a non-empty string without NUL bytes.");
  }
  const encoded = encodeUtf8Strict(value, "path");
  if (encoded.byteLength > CONTROLLED_EDIT_LIMITS.maxPathBytes) {
    fail("EDIT_LIMIT_EXCEEDED", "Path exceeds the path-size limit.");
  }
  return value;
}

function validateTextInput(value: string, field: string, limit: number): string {
  if (value.includes("\0")) {
    fail("BINARY_FILE", `${field} must not contain NUL characters.`);
  }
  const content = encodeUtf8Strict(value, field);
  if (content.byteLength > limit) {
    fail("EDIT_LIMIT_EXCEEDED", `${field} exceeds its UTF-8 byte limit.`);
  }
  return value;
}

async function resolveWorkspaceRoot(
  fs: EditFilesystem,
  cwd: string,
): Promise<string> {
  try {
    const root = await fs.realpath(resolve(cwd));
    if (!(await fs.stat(root)).isDirectory()) {
      fail("FILESYSTEM_ERROR", "ToolContext.cwd is not a directory.");
    }
    return root;
  } catch (error) {
    rethrowOrFail(error, "FILESYSTEM_ERROR", "Cannot resolve workspace");
  }
}

async function resolveExistingTarget(
  fs: EditFilesystem,
  workspaceRoot: string,
  requested: string,
): Promise<ExistingTarget> {
  const candidate = resolveCandidate(workspaceRoot, requested);
  assertInsideWorkspace(workspaceRoot, candidate, requested);
  const lexicalDisplay = relative(workspaceRoot, candidate) || ".";
  assertUnprotected(lexicalDisplay);
  await assertNoSymlinkComponents(fs, workspaceRoot, candidate, requested, false);
  let resolvedTarget: string;
  try {
    resolvedTarget = await fs.realpath(candidate);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      fail("PATH_NOT_FOUND", `Target does not exist: ${requested}`);
    }
    rethrowOrFail(error, "FILESYSTEM_ERROR", `Cannot resolve ${requested}`);
  }
  assertInsideWorkspace(workspaceRoot, resolvedTarget, requested);
  const displayPath = relative(workspaceRoot, resolvedTarget) || ".";
  assertUnprotected(displayPath);
  try {
    const linkStat = await fs.lstat(candidate);
    if (linkStat.isSymbolicLink()) {
      fail("SYMLINK_NOT_ALLOWED", `Target is a symlink: ${requested}`);
    }
    const targetStat = await fs.stat(resolvedTarget);
    if (targetStat.isDirectory()) {
      fail("PATH_IS_DIRECTORY", `Target is a directory: ${requested}`);
    }
    if (!targetStat.isFile()) {
      fail("FILESYSTEM_ERROR", `Target is not a regular file: ${requested}`);
    }
    if ((targetStat.mode & 0o7000) !== 0) {
      fail(
        "UNSUPPORTED_FILE_MODE",
        `Target has special POSIX mode bits: ${requested}`,
      );
    }
    const original = await readBoundedFile(
      fs,
      resolvedTarget,
      displayPath,
    );
    if ((original.mode & 0o7000) !== 0) {
      fail(
        "UNSUPPORTED_FILE_MODE",
        `Target has special POSIX mode bits: ${requested}`,
      );
    }
    decodeUtf8(original.content, displayPath);
    return {
      kind: "existing",
      targetPath: resolvedTarget,
      displayPath,
      originalContent: original.content,
      mode: original.mode,
      device: original.device,
      inode: original.inode,
    };
  } catch (error) {
    rethrowOrFail(error, "FILESYSTEM_ERROR", `Cannot inspect ${requested}`);
  }
}

async function resolveNewTarget(
  fs: EditFilesystem,
  workspaceRoot: string,
  requested: string,
): Promise<NewTarget> {
  const candidate = resolveCandidate(workspaceRoot, requested);
  assertInsideWorkspace(workspaceRoot, candidate, requested);
  const displayPath = relative(workspaceRoot, candidate) || ".";
  if (displayPath === ".") {
    fail("PATH_IS_DIRECTORY", "Workspace root cannot be a file target.");
  }
  assertUnprotected(displayPath);
  const parentCandidate = dirname(candidate);
  await assertNoSymlinkComponents(
    fs,
    workspaceRoot,
    parentCandidate,
    requested,
    false,
  );
  let parentPath = "";
  try {
    parentPath = await fs.realpath(parentCandidate);
    assertInsideWorkspace(workspaceRoot, parentPath, requested);
    if (!(await fs.stat(parentPath)).isDirectory()) {
      fail("PATH_NOT_DIRECTORY", `Parent is not a directory: ${requested}`);
    }
    await fs.lstat(candidate);
    fail("EDIT_CONFLICT", `Create target already exists: ${displayPath}`);
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    if (!isNodeError(error, "ENOENT")) {
      rethrowOrFail(error, "FILESYSTEM_ERROR", `Cannot inspect ${requested}`);
    }
  }
  return { kind: "new", targetPath: candidate, displayPath, parentPath };
}

async function assertNoSymlinkComponents(
  fs: EditFilesystem,
  workspaceRoot: string,
  candidate: string,
  requested: string,
  allowMissingFinal: boolean,
): Promise<void> {
  const relativePath = relative(workspaceRoot, candidate);
  let current = workspaceRoot;
  const segments = relativePath === "" ? [] : relativePath.split(sep);
  for (const [index, segment] of segments.entries()) {
    current = resolve(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        fail("SYMLINK_NOT_ALLOWED", `Path contains a symlink: ${requested}`);
      }
    } catch (error) {
      if (
        allowMissingFinal &&
        index === segments.length - 1 &&
        isNodeError(error, "ENOENT")
      ) {
        return;
      }
      if (isNodeError(error, "ENOENT")) {
        fail("PATH_NOT_FOUND", `Path does not exist: ${requested}`);
      }
      rethrowOrFail(error, "FILESYSTEM_ERROR", `Cannot inspect ${requested}`);
    }
  }
}

async function readBoundedFile(
  fs: EditFilesystem,
  path: string,
  displayPath: string,
): Promise<{
  content: Buffer;
  mode: number;
  device: number;
  inode: number;
}> {
  try {
    const handle = await fs.open(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const fileStat = await handle.stat();
      if (!fileStat.isFile()) {
        fail("FILESYSTEM_ERROR", `Target is not a regular file: ${displayPath}`);
      }
      if (fileStat.size > CONTROLLED_EDIT_LIMITS.maxFileBytes) {
        fail("FILE_TOO_LARGE", `Target is too large: ${displayPath}`);
      }
      const content = await handle.readFile();
      if (content.byteLength > CONTROLLED_EDIT_LIMITS.maxFileBytes) {
        fail("FILE_TOO_LARGE", `Target is too large: ${displayPath}`);
      }
      if (content.includes(0)) {
        fail("BINARY_FILE", `Target appears to be binary: ${displayPath}`);
      }
      return {
        content,
        mode: fileStat.mode,
        device: fileStat.dev,
        inode: fileStat.ino,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    rethrowOrFail(error, "FILESYSTEM_ERROR", `Cannot read ${displayPath}`);
  }
}

async function commitAtomicEdit(
  fs: EditFilesystem,
  workspaceRoot: string,
  target: EditTarget,
  content: Buffer,
  idFactory: () => string,
): Promise<void> {
  const transactionId =
    idFactory().replaceAll(/[^a-zA-Z0-9_-]/gu, "") || "transaction";
  const tempPath = `${target.targetPath}.controlled-edit-${transactionId}.tmp`;
  let staged = false;
  try {
    await revalidateTarget(fs, workspaceRoot, target);
    const handle = await fs.open(
      tempPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    staged = true;
    try {
      await handle.writeFile(content);
      await handle.chmod(target.kind === "existing" ? target.mode & 0o777 : 0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await revalidateTarget(fs, workspaceRoot, target);
    if (target.kind === "existing") {
      await fs.rename(tempPath, target.targetPath);
      staged = false;
    } else {
      await fs.link(tempPath, target.targetPath);
      try {
        await fs.unlink(tempPath);
        staged = false;
      } catch (cleanupError) {
        throw new ToolExecutionError(
          "EDIT_RECOVERY_FAILED",
          `File was created atomically but its temporary hard link could not be removed: ${target.displayPath}.`,
          { cause: cleanupError },
          { committed: true, temporaryPath: relative(workspaceRoot, tempPath) },
        );
      }
    }
  } catch (error) {
    if (error instanceof ToolExecutionError && error.code === "EDIT_RECOVERY_FAILED") {
      throw error;
    }
    if (staged) {
      try {
        await fs.unlink(tempPath);
        staged = false;
      } catch (cleanupError) {
        throw new ToolExecutionError(
          "EDIT_RECOVERY_FAILED",
          `Edit failed before commit and the target was not modified, but temporary cleanup failed: ${target.displayPath}.`,
          { cause: error },
          {
            committed: false,
            temporaryPath: relative(workspaceRoot, tempPath),
            cleanupError: messageOf(cleanupError),
          },
        );
      }
    }
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    throw new ToolExecutionError(
      "EDIT_WRITE_FAILED",
      `Atomic edit failed; this tool did not commit or clobber a target: ${target.displayPath}. Concurrent external changes may still be visible. Cause: ${messageOf(error)}`,
      { cause: error },
      { committed: false },
    );
  }
}

async function revalidateTarget(
  fs: EditFilesystem,
  workspaceRoot: string,
  target: EditTarget,
): Promise<void> {
  if (target.kind === "new") {
    try {
      const currentParent = await fs.realpath(dirname(target.targetPath));
      if (currentParent !== target.parentPath) {
        fail("EDIT_CONFLICT", `Parent changed before create: ${target.displayPath}`);
      }
      assertInsideWorkspace(workspaceRoot, currentParent, target.displayPath);
      await fs.lstat(target.targetPath);
      fail("EDIT_CONFLICT", `Create target appeared before commit: ${target.displayPath}`);
    } catch (error) {
      if (error instanceof ToolExecutionError) {
        throw error;
      }
      if (isNodeError(error, "ENOENT")) {
        return;
      }
      rethrowOrFail(
        error,
        "FILESYSTEM_ERROR",
        `Cannot revalidate ${target.displayPath}`,
      );
    }
  }
  await assertNoSymlinkComponents(
    fs,
    workspaceRoot,
    target.targetPath,
    target.displayPath,
    false,
  );
  let resolved: string;
  try {
    resolved = await fs.realpath(target.targetPath);
  } catch (error) {
    rethrowOrFail(
      error,
      "EDIT_CONFLICT",
      `Target changed before commit: ${target.displayPath}`,
    );
  }
  if (resolved !== target.targetPath) {
    fail("EDIT_CONFLICT", `Target changed before commit: ${target.displayPath}`);
  }
  const current = await readBoundedFile(fs, resolved, target.displayPath);
  if (
    current.device !== target.device ||
    current.inode !== target.inode ||
    current.mode !== target.mode ||
    !current.content.equals(target.originalContent)
  ) {
    fail("EDIT_CONFLICT", `Target changed before commit: ${target.displayPath}`);
  }
}

function countOccurrences(text: string, search: string): number {
  let count = 0;
  let fromIndex = 0;
  while (true) {
    const index = text.indexOf(search, fromIndex);
    if (index === -1) {
      return count;
    }
    count += 1;
    fromIndex = index + search.length;
  }
}

function resolveCandidate(workspaceRoot: string, requested: string): string {
  return isAbsolute(requested) ? resolve(requested) : resolve(workspaceRoot, requested);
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
  const segments = displayPath.split(sep).map((segment) => segment.toLowerCase());
  const lowerBase = basename(displayPath).toLowerCase();
  const dot = lowerBase.lastIndexOf(".");
  const extension = dot === -1 ? "" : lowerBase.slice(dot);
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
    fail("PROTECTED_PATH", `Edit target is protected: ${displayPath}`);
  }
}

function decodeUtf8(content: Buffer, displayPath: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    fail("INVALID_TEXT_ENCODING", `File is not valid UTF-8: ${displayPath}`);
  }
}

function encodeUtf8Strict(value: string, field: string): Buffer {
  const encoded = Buffer.from(value, "utf8");
  if (new TextDecoder("utf-8", { fatal: true }).decode(encoded) !== value) {
    fail("INVALID_TEXT_ENCODING", `${field} is not valid Unicode text.`);
  }
  return encoded;
}

function assertContentLimit(content: Buffer): void {
  if (content.byteLength > CONTROLLED_EDIT_LIMITS.maxFileBytes) {
    fail("EDIT_LIMIT_EXCEEDED", "Result exceeds the per-file byte limit.");
  }
}

function boundedOutput(value: Record<string, unknown>): { output: string } {
  const output = JSON.stringify(value);
  if (Buffer.byteLength(output, "utf8") > CONTROLLED_EDIT_LIMITS.maxOutputBytes) {
    fail("EDIT_LIMIT_EXCEEDED", "Tool output exceeds the output byte limit.");
  }
  return { output };
}

function fail(
  code: ConstructorParameters<typeof ToolExecutionError>[0],
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new ToolExecutionError(code, message, undefined, details);
}

function rethrowOrFail(
  error: unknown,
  code: ConstructorParameters<typeof ToolExecutionError>[0],
  context: string,
): never {
  if (error instanceof ToolExecutionError) {
    throw error;
  }
  fail(code, `${context}: ${messageOf(error)}`);
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
