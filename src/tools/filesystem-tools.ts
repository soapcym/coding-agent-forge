import { constants } from "node:fs";
import {
  open,
  opendir,
  realpath,
  stat,
} from "node:fs/promises";
import {
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

import type { Tool } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export const FILE_TOOL_LIMITS = {
  defaultListEntries: 100,
  maxListEntries: 500,
  defaultListVisitedEntries: 1_000,
  maxListVisitedEntries: 5_000,
  defaultReadBytes: 64 * 1024,
  maxReadBytes: 64 * 1024,
  defaultSearchResults: 50,
  maxSearchResults: 200,
  maxSearchFiles: 1_000,
  defaultSearchVisitedEntries: 1_000,
  maxSearchVisitedEntries: 5_000,
  maxSearchFileBytes: 256 * 1024,
  maxSearchQueryCharacters: 256,
  maxSearchLineCharacters: 240,
  maxSearchContextLines: 3,
  maxOutputBytes: 64 * 1024,
} as const;

const IGNORED_SEARCH_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "coverage",
  "dist",
]);
const SENSITIVE_ENV_FILE_PATTERN = /^\.env(?:\.|$)/iu;

interface WorkspacePath {
  workspaceRoot: string;
  absolutePath: string;
  displayPath: string;
}

interface ListFilesInput {
  path: string;
  recursive: boolean;
  maxEntries: number;
  maxVisitedEntries: number;
}

interface ReadFileInput {
  path: string;
  maxBytes: number;
}

interface SearchTextInput {
  path: string;
  query: string;
  caseSensitive: boolean;
  maxResults: number;
  maxVisitedEntries: number;
  contextLines: number;
}

interface ListEntry {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
}

interface SearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
  contextBefore?: string[];
  contextAfter?: string[];
}

export const listFilesTool: Tool = {
  readOnly: true,
  executionMode: "parallel",
  permission: {
    mode: "allow",
    reason: "bounded_read_only_workspace_tool",
  },
  definition: {
    name: "list_files",
    description:
      "List files and directories inside the workspace with explicit entry limits. Accepts relative or in-workspace absolute paths; symlinks are listed but never traversed.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Workspace-relative path, or an absolute directory path inside the workspace. Defaults to '.'.",
        },
        recursive: { type: "boolean", default: false },
        maxEntries: {
          type: "integer",
          minimum: 1,
          maximum: FILE_TOOL_LIMITS.maxListEntries,
          default: FILE_TOOL_LIMITS.defaultListEntries,
        },
        maxVisitedEntries: {
          type: "integer",
          minimum: 1,
          maximum: FILE_TOOL_LIMITS.maxListVisitedEntries,
          default: FILE_TOOL_LIMITS.defaultListVisitedEntries,
          description:
            "Maximum directory entries inspected, independent of the returned-entry limit.",
        },
      },
      additionalProperties: false,
    },
  },

  async execute(input, context) {
    const parsed = parseListFilesInput(input);
    assertNotSensitiveEnvironmentPath(parsed.path);
    const target = await resolveWorkspacePath(context.cwd, parsed.path);
    const targetStat = await safeWorkspaceStat(
      target.workspaceRoot,
      target.absolutePath,
      parsed.path,
    );
    if (!targetStat.isDirectory()) {
      throw new ToolExecutionError(
        "PATH_NOT_DIRECTORY",
        `Path is not a directory: ${parsed.path}`,
      );
    }

    const entries: ListEntry[] = [];
    let truncated = false;
    let visitedEntries = 0;
    const directories = [target.absolutePath];

    while (directories.length > 0 && !truncated) {
      const directory = directories.shift();
      if (!directory) {
        break;
      }

      const handle = await safeOpenWorkspaceDirectory(
        target.workspaceRoot,
        directory,
      );
      try {
        for await (const entry of handle) {
          if (
            entries.length >= parsed.maxEntries ||
            visitedEntries >= parsed.maxVisitedEntries
          ) {
            truncated = true;
            break;
          }

          visitedEntries += 1;
          const absoluteEntry = resolve(directory, entry.name);
          if (isSensitiveEnvironmentName(entry.name)) {
            continue;
          }
          entries.push({
            path: toWorkspacePath(target.workspaceRoot, absoluteEntry),
            type: entry.isFile()
              ? "file"
              : entry.isDirectory()
                ? "directory"
                : entry.isSymbolicLink()
                  ? "symlink"
                  : "other",
          });

          if (parsed.recursive && entry.isDirectory()) {
            directories.push(absoluteEntry);
          }
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    }

    entries.sort((left, right) => left.path.localeCompare(right.path));
    return {
      output: serializeBounded(
        {
          path: target.displayPath,
          recursive: parsed.recursive,
          entries,
          truncated,
          limit: parsed.maxEntries,
          visitedEntries,
          visitedLimit: parsed.maxVisitedEntries,
        },
        "entries",
      ),
    };
  },
};

export const readFileTool: Tool = {
  readOnly: true,
  executionMode: "parallel",
  permission: {
    mode: "allow",
    reason: "bounded_read_only_workspace_tool",
  },
  definition: {
    name: "read_file",
    description:
      "Read a UTF-8 text file by relative or in-workspace absolute path. Rejects directories, binary files, and files over the explicit byte limit.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Workspace-relative path, or an absolute file path inside the workspace.",
        },
        maxBytes: {
          type: "integer",
          minimum: 1,
          maximum: FILE_TOOL_LIMITS.maxReadBytes,
          default: FILE_TOOL_LIMITS.defaultReadBytes,
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },

  async execute(input, context) {
    const parsed = parseReadFileInput(input);
    assertNotSensitiveEnvironmentPath(parsed.path);
    const target = await resolveWorkspacePath(context.cwd, parsed.path);
    assertNotSensitiveEnvironmentPath(target.displayPath);
    const targetStat = await safeWorkspaceStat(
      target.workspaceRoot,
      target.absolutePath,
      parsed.path,
    );
    if (targetStat.isDirectory()) {
      throw new ToolExecutionError(
        "PATH_IS_DIRECTORY",
        `Path is a directory, not a file: ${parsed.path}`,
      );
    }
    if (!targetStat.isFile()) {
      throw new ToolExecutionError(
        "FILESYSTEM_ERROR",
        `Path is not a regular file: ${parsed.path}`,
      );
    }
    if (targetStat.size > parsed.maxBytes) {
      throw new ToolExecutionError(
        "FILE_TOO_LARGE",
        `File is ${targetStat.size} bytes; limit is ${parsed.maxBytes} bytes: ${parsed.path}`,
      );
    }

    const readResult = await readWorkspaceFileBounded(
      target.workspaceRoot,
      target.absolutePath,
      parsed.maxBytes,
    );
    if (readResult.tooLarge) {
      throw new ToolExecutionError(
        "FILE_TOO_LARGE",
        `File exceeds the ${parsed.maxBytes}-byte read/output limit: ${parsed.path}`,
      );
    }
    const content = readResult.content;
    if (content.includes(0)) {
      throw new ToolExecutionError(
        "BINARY_FILE",
        `File appears to be binary: ${parsed.path}`,
      );
    }

    return {
      output: decodeUtf8(content, parsed.path, "reject"),
    };
  },
};

export const searchCodeTool: Tool = {
  readOnly: true,
  executionMode: "parallel",
  permission: {
    mode: "allow",
    reason: "bounded_read_only_workspace_tool",
  },
  definition: {
    name: "search_code",
    description:
      "Search literal text in a workspace file or directory using a relative or in-workspace absolute path. The search is bounded by result, file, file-size, visited-entry, line-preview, and output limits.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: FILE_TOOL_LIMITS.maxSearchQueryCharacters,
        },
        path: {
          type: "string",
          description:
            "Workspace-relative path, or an absolute file/directory path inside the workspace. Defaults to '.'.",
        },
        caseSensitive: { type: "boolean", default: true },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: FILE_TOOL_LIMITS.maxSearchResults,
          default: FILE_TOOL_LIMITS.defaultSearchResults,
        },
        maxVisitedEntries: {
          type: "integer",
          minimum: 1,
          maximum: FILE_TOOL_LIMITS.maxSearchVisitedEntries,
          default: FILE_TOOL_LIMITS.defaultSearchVisitedEntries,
          description:
            "Maximum directory entries inspected before returning a truncated result.",
        },
        contextLines: {
          type: "integer",
          minimum: 0,
          maximum: FILE_TOOL_LIMITS.maxSearchContextLines,
          default: 0,
          description:
            "Number of bounded source lines to include before and after each match.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },

  async execute(input, context) {
    const parsed = parseSearchTextInput(input);
    assertNotSensitiveEnvironmentPath(parsed.path);
    const target = await resolveWorkspacePath(context.cwd, parsed.path);
    assertNotSensitiveEnvironmentPath(target.displayPath);
    const targetStat = await safeWorkspaceStat(
      target.workspaceRoot,
      target.absolutePath,
      parsed.path,
    );
    const matches: SearchMatch[] = [];
    const files =
      targetStat.isDirectory()
        ? await collectSearchFiles(target, parsed.maxVisitedEntries)
        : targetStat.isFile()
          ? { files: [target.absolutePath], truncated: false, visitedEntries: 1 }
          : {
              files: [],
              truncated: false,
              visitedEntries: 1,
            };

    if (!targetStat.isDirectory() && !targetStat.isFile()) {
      throw new ToolExecutionError(
        "FILESYSTEM_ERROR",
        `Path is not a regular file or directory: ${parsed.path}`,
      );
    }

    let skippedLargeFiles = 0;
    let skippedBinaryFiles = 0;
    let filesScanned = 0;
    let truncated = files.truncated;

    for (const filePath of files.files) {
      if (matches.length >= parsed.maxResults) {
        truncated = true;
        break;
      }

      filesScanned += 1;
      const fileStat = await safeWorkspaceStat(
        target.workspaceRoot,
        filePath,
        toWorkspacePath(target.workspaceRoot, filePath),
      );
      if (fileStat.size > FILE_TOOL_LIMITS.maxSearchFileBytes) {
        skippedLargeFiles += 1;
        continue;
      }

      const readResult = await readWorkspaceFileBounded(
        target.workspaceRoot,
        filePath,
        FILE_TOOL_LIMITS.maxSearchFileBytes,
      );
      if (readResult.tooLarge) {
        skippedLargeFiles += 1;
        continue;
      }
      const content = readResult.content;
      if (content.includes(0)) {
        skippedBinaryFiles += 1;
        continue;
      }

      const text = decodeUtf8(
        content,
        toWorkspacePath(target.workspaceRoot, filePath),
        "skip",
      );
      if (text === undefined) {
        skippedBinaryFiles += 1;
        continue;
      }
      const needle = parsed.caseSensitive
        ? parsed.query
        : parsed.query.toLocaleLowerCase();
      const lines = text.split(/\r?\n/u);

      for (const [lineIndex, line] of lines.entries()) {
        const haystack = parsed.caseSensitive
          ? line
          : line.toLocaleLowerCase();
        let fromIndex = 0;

        while (fromIndex <= haystack.length) {
          const columnIndex = haystack.indexOf(needle, fromIndex);
          if (columnIndex === -1) {
            break;
          }
          if (matches.length >= parsed.maxResults) {
            truncated = true;
            break;
          }

          matches.push({
            path: toWorkspacePath(target.workspaceRoot, filePath),
            line: lineIndex + 1,
            column: columnIndex + 1,
            preview: truncateLine(line),
            ...(parsed.contextLines > 0
              ? {
                  contextBefore: lines
                    .slice(Math.max(0, lineIndex - parsed.contextLines), lineIndex)
                    .map(truncateLine),
                  contextAfter: lines
                    .slice(lineIndex + 1, lineIndex + 1 + parsed.contextLines)
                    .map(truncateLine),
                }
              : {}),
          });
          fromIndex = columnIndex + Math.max(needle.length, 1);
        }

        if (matches.length >= parsed.maxResults) {
          truncated = true;
          break;
        }
      }
    }

    return {
      output: serializeBounded(
        {
          path: target.displayPath,
          query: parsed.query,
          caseSensitive: parsed.caseSensitive,
          contextLines: parsed.contextLines,
          matches,
          matchCount: matches.length,
          filesScanned,
          visitedEntries: files.visitedEntries,
          skippedLargeFiles,
          skippedBinaryFiles,
          truncated,
          limits: {
            maxResults: parsed.maxResults,
            maxFiles: FILE_TOOL_LIMITS.maxSearchFiles,
            maxVisitedEntries: parsed.maxVisitedEntries,
            maxFileBytes: FILE_TOOL_LIMITS.maxSearchFileBytes,
            maxOutputBytes: FILE_TOOL_LIMITS.maxOutputBytes,
          },
        },
        "matches",
      ),
    };
  },
};

export const readOnlyFilesystemTools: Tool[] = [
  listFilesTool,
  readFileTool,
  searchCodeTool,
];

/** Read-only project-understanding surface used by interactive TUI/GUI hosts. */
export const projectReadOnlyTools: Tool[] = [
  ...readOnlyFilesystemTools,
];

async function resolveWorkspacePath(
  cwd: string,
  requestedPath: string,
): Promise<WorkspacePath> {
  const lexicalWorkspaceRoot = resolve(cwd);
  const workspaceRoot = await safeRealpath(cwd, cwd, "FILESYSTEM_ERROR");
  const workspaceStat = await safeStat(workspaceRoot, cwd);
  if (!workspaceStat.isDirectory()) {
    throw new ToolExecutionError(
      "FILESYSTEM_ERROR",
      `ToolContext.cwd is not a directory: ${cwd}`,
    );
  }
  const candidate = isAbsolute(requestedPath)
    ? resolve(requestedPath)
    : resolve(lexicalWorkspaceRoot, requestedPath);
  if (
    !isInsideWorkspace(lexicalWorkspaceRoot, candidate) &&
    !isInsideWorkspace(workspaceRoot, candidate)
  ) {
    throw new ToolExecutionError(
      "PATH_OUTSIDE_WORKSPACE",
      `Path escapes workspace: ${requestedPath}`,
    );
  }
  const absolutePath = await safeRealpath(
    candidate,
    requestedPath,
    "PATH_NOT_FOUND",
  );
  assertInsideWorkspace(workspaceRoot, absolutePath, requestedPath);

  return {
    workspaceRoot,
    absolutePath,
    displayPath: toWorkspacePath(workspaceRoot, absolutePath),
  };
}

function assertInsideWorkspace(
  workspaceRoot: string,
  target: string,
  requestedPath: string,
): void {
  if (!isInsideWorkspace(workspaceRoot, target)) {
    throw new ToolExecutionError(
      "PATH_OUTSIDE_WORKSPACE",
      `Path escapes workspace: ${requestedPath}`,
    );
  }
}

function isInsideWorkspace(
  workspaceRoot: string,
  target: string,
): boolean {
  const relativePath = relative(workspaceRoot, target);
  return !(
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  );
}

async function collectSearchFiles(
  target: WorkspacePath,
  maxVisitedEntries: number,
): Promise<{
  files: string[];
  truncated: boolean;
  visitedEntries: number;
}> {
  const files: string[] = [];
  const directories = [target.absolutePath];
  let truncated = false;
  let visitedEntries = 0;

  while (directories.length > 0 && !truncated) {
    const directory = directories.shift();
    if (!directory) {
      break;
    }

    const handle = await safeOpenWorkspaceDirectory(
      target.workspaceRoot,
      directory,
    );
    try {
      for await (const entry of handle) {
        if (visitedEntries >= maxVisitedEntries) {
          truncated = true;
          break;
        }
        visitedEntries += 1;

        const absoluteEntry = resolve(directory, entry.name);
        if (isSensitiveEnvironmentName(entry.name)) {
          continue;
        }
        if (
          entry.isDirectory() &&
          !IGNORED_SEARCH_DIRECTORIES.has(entry.name)
        ) {
          directories.push(absoluteEntry);
        } else if (entry.isFile()) {
          files.push(absoluteEntry);
          if (files.length >= FILE_TOOL_LIMITS.maxSearchFiles) {
            truncated = true;
            break;
          }
        }

      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  files.sort((left, right) => left.localeCompare(right));
  return { files, truncated, visitedEntries };
}

function isSensitiveEnvironmentName(name: string): boolean {
  return SENSITIVE_ENV_FILE_PATTERN.test(name);
}

function assertNotSensitiveEnvironmentPath(displayPath: string): void {
  if (displayPath.split(/[\\/]/u).some(isSensitiveEnvironmentName)) {
    throw new ToolExecutionError(
      "PROTECTED_PATH",
      "Environment configuration files are protected from workspace tools.",
    );
  }
}

function parseListFilesInput(input: unknown): ListFilesInput {
  const record = parseObject(input, "list_files");
  assertKnownKeys(
    record,
    ["path", "recursive", "maxEntries", "maxVisitedEntries"],
    "list_files",
  );
  return {
    path: optionalPath(record.path, "."),
    recursive: optionalBoolean(record.recursive, false, "recursive"),
    maxEntries: optionalBoundedInteger(
      record.maxEntries,
      FILE_TOOL_LIMITS.defaultListEntries,
      FILE_TOOL_LIMITS.maxListEntries,
      "maxEntries",
    ),
    maxVisitedEntries: optionalBoundedInteger(
      record.maxVisitedEntries,
      FILE_TOOL_LIMITS.defaultListVisitedEntries,
      FILE_TOOL_LIMITS.maxListVisitedEntries,
      "maxVisitedEntries",
    ),
  };
}

function parseReadFileInput(input: unknown): ReadFileInput {
  const record = parseObject(input, "read_file");
  assertKnownKeys(record, ["path", "maxBytes"], "read_file");
  return {
    path: requiredPath(record.path),
    maxBytes: optionalBoundedInteger(
      record.maxBytes,
      FILE_TOOL_LIMITS.defaultReadBytes,
      FILE_TOOL_LIMITS.maxReadBytes,
      "maxBytes",
    ),
  };
}

function parseSearchTextInput(input: unknown): SearchTextInput {
  const record = parseObject(input, "search_code");
  assertKnownKeys(
    record,
    [
      "query",
      "path",
      "caseSensitive",
      "maxResults",
      "maxVisitedEntries",
      "contextLines",
    ],
    "search_code",
  );
  if (
    typeof record.query !== "string" ||
    record.query.length === 0 ||
    record.query.length > FILE_TOOL_LIMITS.maxSearchQueryCharacters
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `query must be a non-empty string of at most ${FILE_TOOL_LIMITS.maxSearchQueryCharacters} characters.`,
    );
  }

  return {
    query: record.query,
    path: optionalPath(record.path, "."),
    caseSensitive: optionalBoolean(
      record.caseSensitive,
      true,
      "caseSensitive",
    ),
    maxResults: optionalBoundedInteger(
      record.maxResults,
      FILE_TOOL_LIMITS.defaultSearchResults,
      FILE_TOOL_LIMITS.maxSearchResults,
      "maxResults",
    ),
    maxVisitedEntries: optionalBoundedInteger(
      record.maxVisitedEntries,
      FILE_TOOL_LIMITS.defaultSearchVisitedEntries,
      FILE_TOOL_LIMITS.maxSearchVisitedEntries,
      "maxVisitedEntries",
    ),
    contextLines: optionalNonNegativeBoundedInteger(
      record.contextLines,
      0,
      FILE_TOOL_LIMITS.maxSearchContextLines,
      "contextLines",
    ),
  };
}

function parseObject(
  input: unknown,
  toolName: string,
): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${toolName} input must be an object.`,
    );
  }
  return input as Record<string, unknown>;
}

function assertKnownKeys(
  record: Record<string, unknown>,
  keys: string[],
  toolName: string,
): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(record).find((key) => !allowed.has(key));
  if (unknown) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${toolName} input contains unknown field: ${unknown}`,
    );
  }
}

function requiredPath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "path must be a non-empty workspace-relative string or an absolute path inside the workspace.",
    );
  }
  return value;
}

function optionalPath(value: unknown, fallback: string): string {
  return value === undefined ? fallback : requiredPath(value);
}

function optionalBoolean(
  value: unknown,
  fallback: boolean,
  field: string,
): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${field} must be a boolean.`,
    );
  }
  return value;
}

function optionalBoundedInteger(
  value: unknown,
  fallback: number,
  maximum: number,
  field: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || typeof value !== "number") {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${field} must be an integer.`,
    );
  }
  if (value < 1 || value > maximum) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${field} must be between 1 and ${maximum}.`,
    );
  }
  return value;
}

function optionalNonNegativeBoundedInteger(
  value: unknown,
  fallback: number,
  maximum: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || typeof value !== "number") {
    throw new ToolExecutionError("INVALID_INPUT", `${field} must be an integer.`);
  }
  if (value < 0 || value > maximum) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${field} must be between 0 and ${maximum}.`,
    );
  }
  return value;
}

async function safeRealpath(
  path: string,
  displayPath: string,
  notFoundCode: "PATH_NOT_FOUND" | "FILESYSTEM_ERROR",
): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    throw mapFilesystemError(error, displayPath, notFoundCode);
  }
}

async function safeStat(path: string, displayPath: string) {
  try {
    return await stat(path);
  } catch (error) {
    throw mapFilesystemError(error, displayPath, "PATH_NOT_FOUND");
  }
}

async function revalidateWorkspacePath(
  workspaceRoot: string,
  path: string,
  displayPath: string,
): Promise<string> {
  const verifiedPath = await safeRealpath(
    path,
    displayPath,
    "PATH_NOT_FOUND",
  );
  assertInsideWorkspace(workspaceRoot, verifiedPath, displayPath);
  return verifiedPath;
}

async function safeWorkspaceStat(
  workspaceRoot: string,
  path: string,
  displayPath: string,
) {
  const verifiedPath = await revalidateWorkspacePath(
    workspaceRoot,
    path,
    displayPath,
  );
  return safeStat(verifiedPath, displayPath);
}

async function readWorkspaceFileBounded(
  workspaceRoot: string,
  path: string,
  maxBytes: number,
): Promise<{ content: Buffer; tooLarge: boolean }> {
  const displayPath = toWorkspacePath(workspaceRoot, path);
  const verifiedPath = await revalidateWorkspacePath(
    workspaceRoot,
    path,
    displayPath,
  );
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      verifiedPath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    throw mapFilesystemError(error, displayPath, "PATH_NOT_FOUND");
  }

  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (result.bytesRead === 0) {
        break;
      }
      bytesRead += result.bytesRead;
    }
    return {
      content: buffer.subarray(0, Math.min(bytesRead, maxBytes)),
      tooLarge: bytesRead > maxBytes,
    };
  } catch (error) {
    throw mapFilesystemError(error, displayPath, "PATH_NOT_FOUND");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function safeOpenWorkspaceDirectory(
  workspaceRoot: string,
  path: string,
) {
  const displayPath = toWorkspacePath(workspaceRoot, path);
  const verifiedPath = await revalidateWorkspacePath(
    workspaceRoot,
    path,
    displayPath,
  );
  try {
    return await opendir(verifiedPath);
  } catch (error) {
    throw mapFilesystemError(error, displayPath, "PATH_NOT_FOUND");
  }
}

function decodeUtf8(
  content: Buffer,
  path: string,
  mode: "reject",
): string;
function decodeUtf8(
  content: Buffer,
  path: string,
  mode: "skip",
): string | undefined;
function decodeUtf8(
  content: Buffer,
  path: string,
  mode: "reject" | "skip",
): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch (error) {
    if (mode === "skip") {
      return undefined;
    }
    throw new ToolExecutionError(
      "INVALID_TEXT_ENCODING",
      `File is not valid UTF-8 text: ${path}`,
      { cause: error },
    );
  }
}

function mapFilesystemError(
  error: unknown,
  path: string,
  notFoundCode: "PATH_NOT_FOUND" | "FILESYSTEM_ERROR",
): ToolExecutionError {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : undefined;

  if (code === "ENOENT" || code === "ENOTDIR") {
    return new ToolExecutionError(
      notFoundCode,
      `Path not found: ${path}`,
      { cause: error },
    );
  }
  if (code === "ELOOP") {
    return new ToolExecutionError(
      "PATH_OUTSIDE_WORKSPACE",
      `Symlink path was rejected during access: ${path}`,
      { cause: error },
    );
  }
  return new ToolExecutionError(
    "FILESYSTEM_ERROR",
    `Unable to access path: ${path}${code ? ` (${code})` : ""}`,
    { cause: error },
  );
}

function toWorkspacePath(workspaceRoot: string, absolutePath: string): string {
  const result = relative(workspaceRoot, absolutePath);
  return result === "" ? "." : result.split(sep).join("/");
}

function truncateLine(line: string): string {
  const redacted = redactSearchPreview(line);
  if (redacted.length <= FILE_TOOL_LIMITS.maxSearchLineCharacters) {
    return redacted;
  }
  return `${redacted.slice(0, FILE_TOOL_LIMITS.maxSearchLineCharacters - 1)}…`;
}

function redactSearchPreview(line: string): string {
  return line
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "[REDACTED]")
    .replace(
      /\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*["']?[^"'\s,;]+["']?/giu,
      (_match, label: string) => `${label}=[REDACTED]`,
    );
}

function serializeBounded(
  payload: Record<string, unknown>,
  arrayField: "entries" | "matches",
): string {
  const mutable = structuredClone(payload);
  const items = mutable[arrayField];
  if (!Array.isArray(items)) {
    throw new ToolExecutionError(
      "TOOL_EXECUTION_ERROR",
      `Internal output field is not an array: ${arrayField}`,
    );
  }

  let output = JSON.stringify(mutable);
  while (
    Buffer.byteLength(output, "utf8") > FILE_TOOL_LIMITS.maxOutputBytes &&
    items.length > 0
  ) {
    items.pop();
    mutable.truncated = true;
    if (arrayField === "matches") {
      mutable.matchCount = items.length;
    }
    output = JSON.stringify(mutable);
  }

  if (Buffer.byteLength(output, "utf8") > FILE_TOOL_LIMITS.maxOutputBytes) {
    throw new ToolExecutionError(
      "TOOL_EXECUTION_ERROR",
      `Tool metadata exceeds the ${FILE_TOOL_LIMITS.maxOutputBytes}-byte output limit.`,
    );
  }
  return output;
}
