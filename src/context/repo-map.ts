import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";

export const REPO_MAP_SCHEMA_VERSION = 1 as const;

export const REPO_MAP_LIMITS = {
  maxVisitedEntries: 2_000,
  maxDirectories: 250,
  maxFiles: 500,
  maxDepth: 20,
  maxFileBytes: 256 * 1024,
  maxTotalReadBytes: 4 * 1024 * 1024,
  maxSymbolsPerFile: 24,
  maxDependenciesPerFile: 16,
  maxMapBytes: 256 * 1024,
  maxIgnoreBytes: 32 * 1024,
} as const;

export interface RepoMapLimits {
  maxVisitedEntries: number;
  maxDirectories: number;
  maxFiles: number;
  maxDepth: number;
  maxFileBytes: number;
  maxTotalReadBytes: number;
  maxSymbolsPerFile: number;
  maxDependenciesPerFile: number;
  maxMapBytes: number;
}

export interface RepoMapFileNode {
  type: "file";
  path: string;
  language: string;
  bytes: number;
  digest: string;
  keyFile: boolean;
  symbols: string[];
  dependencies: string[];
  symbolsTruncated: boolean;
  dependenciesTruncated: boolean;
}

export interface RepoMapDirectoryNode {
  type: "directory";
  path: string;
  depth: number;
}

export type RepoMapNode = RepoMapFileNode | RepoMapDirectoryNode;

export interface RepoMap {
  schemaVersion: typeof REPO_MAP_SCHEMA_VERSION;
  workspaceId: string;
  snapshotDigest: string;
  nodes: RepoMapNode[];
}

export interface RepoMapSummary {
  schemaVersion: typeof REPO_MAP_SCHEMA_VERSION;
  status: "ready" | "degraded";
  workspaceId?: string;
  snapshotDigest?: string;
  visitedEntries: number;
  includedDirectories: number;
  includedFiles: number;
  reusedFiles: number;
  totalReadBytes: number;
  skipped: {
    ignored: number;
    protected: number;
    symlink: number;
    nonRegular: number;
    oversized: number;
    binaryOrInvalidUtf8: number;
    filesystemError: number;
  };
  truncated: boolean;
  truncationReasons: string[];
  omittedEntriesAtLeast: number;
  limits: RepoMapLimits;
  fallback: {
    strategy: "use_if_registered";
    tools: readonly ["list_files", "read_file", "search_code"];
    guidance: string;
  };
  errorCode?: "WORKSPACE_UNAVAILABLE" | "REPO_MAP_BUILD_FAILED";
}

export interface RepoMapBuildResult {
  map?: RepoMap;
  summary: RepoMapSummary;
}

export interface BuildRepoMapOptions {
  cwd: string;
  limits?: Partial<RepoMapLimits>;
  previous?: RepoMap;
  invalidatedPaths?: readonly string[];
}

export interface RepoContextSelection {
  schemaVersion: typeof REPO_MAP_SCHEMA_VERSION;
  source: "repo_map";
  workspaceId: string;
  snapshotDigest: string;
  entries: Array<{
    path: string;
    type: RepoMapNode["type"];
    reason: string[];
  }>;
  summary: {
    queryTerms: number;
    candidates: number;
    selected: number;
    omitted: number;
    estimatedBytes: number;
    truncated: boolean;
    budget: {
      maxEntries: number;
      maxBytes: number;
    };
    freshness: "structure_hint_only";
    continuation: readonly [
      "read_file target files before acting",
      "use search_code or list_files for omitted details",
    ];
  };
}

const DEFAULT_CONTEXT_LIMITS = {
  maxEntries: 24,
  maxBytes: 16 * 1024,
} as const;
const MAX_CONTEXT_QUERY_BYTES = 4 * 1024;
const MAX_CONTEXT_TERM_CHARACTERS = 64;

export interface RepoContextLimits {
  maxEntries: number;
  maxBytes: number;
}

const IGNORED_SEGMENTS = new Set([
  ".git",
  ".next",
  ".npm-cache",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "trajectories",
]);
const PROTECTED_SEGMENTS = new Set([
  ".aws",
  ".docker",
  ".gnupg",
  ".kube",
  ".ssh",
  "local-notes",
]);
const PROTECTED_BASENAMES = new Set([
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
]);
const PROTECTED_EXTENSIONS = new Set([".key", ".p12", ".pem", ".pfx"]);
const KEY_FILES = new Set([
  "agents.md",
  "claude.md",
  "feature_list.json",
  "package.json",
  "readme.md",
  "session-handoff.md",
  "tsconfig.json",
]);

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

interface IgnoreRule {
  pattern: RegExp;
}

export async function buildRepoMap(
  options: BuildRepoMapOptions,
): Promise<RepoMapBuildResult> {
  const limits = normalizeLimits(options.limits);
  const summary = emptySummary(limits);
  let workspaceRoot: string;
  try {
    workspaceRoot = await realpath(options.cwd);
    const rootStat = await stat(workspaceRoot);
    if (!rootStat.isDirectory()) {
      return degraded(summary, "WORKSPACE_UNAVAILABLE");
    }
  } catch {
    return degraded(summary, "WORKSPACE_UNAVAILABLE");
  }

  const workspaceId = sha256(workspaceRoot);
  summary.workspaceId = workspaceId;
  const invalidated = normalizeInvalidatedPaths(options.invalidatedPaths);
  const previousFiles = new Map(
    options.previous?.schemaVersion === REPO_MAP_SCHEMA_VERSION &&
    options.previous.workspaceId === workspaceId &&
    Array.isArray(options.previous.nodes)
      ? options.previous.nodes
          .filter(isRepoMapFileNode)
          .map((node) => [node.path, node])
      : [],
  );

  try {
    const nodes: RepoMapNode[] = [{ type: "directory", path: ".", depth: 0 }];
    summary.includedDirectories = 1;
    const directories: Array<{
      absolute: string;
      path: string;
      depth: number;
      ignoreRules: IgnoreRule[];
    }> = [{
      absolute: workspaceRoot,
      path: ".",
      depth: 0,
      ignoreRules: [],
    }];

    while (directories.length > 0) {
      const directory = directories.shift();
      if (!directory) break;
      if (summary.visitedEntries >= limits.maxVisitedEntries) {
        markTruncated(summary, "max_visited_entries", directories.length + 1);
        break;
      }

      const ignoreRules = [
        ...directory.ignoreRules,
        ...(await readIgnoreRules(
          directory.absolute,
          directory.path,
        )),
      ];
      const remainingVisitBudget =
        limits.maxVisitedEntries - summary.visitedEntries;
      const directoryRead = await readDirectoryBoundedSorted(
        workspaceRoot,
        directory.absolute,
        remainingVisitBudget,
      );
      if (directoryRead.truncated) {
        summary.visitedEntries += remainingVisitBudget;
        markTruncated(summary, "max_visited_entries", 1);
        break;
      }
      const entries = directoryRead.entries;
      for (const entry of entries) {
        summary.visitedEntries += 1;
        const displayPath =
          directory.path === "."
            ? entry.name
            : `${directory.path}/${entry.name}`;

        if (isIgnored(displayPath, entry.name, ignoreRules)) {
          summary.skipped.ignored += 1;
          continue;
        }
        if (isProtected(displayPath)) {
          summary.skipped.protected += 1;
          continue;
        }
        if (entry.isSymbolicLink()) {
          summary.skipped.symlink += 1;
          continue;
        }

        const absolutePath = resolve(directory.absolute, entry.name);
        const pathState = await inspectContainedPath(
          workspaceRoot,
          absolutePath,
        );
        if (pathState === "symlink") {
          summary.skipped.symlink += 1;
          continue;
        }
        if (pathState === "outside") {
          summary.skipped.filesystemError += 1;
          continue;
        }

        if (entry.isDirectory()) {
          const depth = directory.depth + 1;
          if (depth > limits.maxDepth) {
            markTruncated(summary, "max_depth", 1);
            continue;
          }
          if (summary.includedDirectories >= limits.maxDirectories) {
            markTruncated(summary, "max_directories", 1);
            continue;
          }
          nodes.push({ type: "directory", path: displayPath, depth });
          summary.includedDirectories += 1;
          directories.push({
            absolute: absolutePath,
            path: displayPath,
            depth,
            ignoreRules,
          });
          directories.sort((left, right) => compareText(left.path, right.path));
          continue;
        }

        if (!entry.isFile()) {
          summary.skipped.nonRegular += 1;
          continue;
        }
        if (summary.includedFiles >= limits.maxFiles) {
          markTruncated(summary, "max_files", 1);
          continue;
        }

        const read = await readRepoFile(
          workspaceRoot,
          absolutePath,
          displayPath,
          limits,
          summary.totalReadBytes,
        );
        if (read.status !== "ok") {
          summary.skipped[read.status] += 1;
          if (read.status === "oversized" && read.aggregateLimit) {
            markTruncated(summary, "max_total_read_bytes", 1);
          }
          continue;
        }
        summary.totalReadBytes += read.bytes;

        const prior = previousFiles.get(displayPath);
        const canReuse =
          prior !== undefined &&
          prior.digest === read.digest &&
          !isInvalidated(displayPath, invalidated) &&
          (!prior.symbolsTruncated ||
            limits.maxSymbolsPerFile <= prior.symbols.length) &&
          (!prior.dependenciesTruncated ||
            limits.maxDependenciesPerFile <= prior.dependencies.length);
        const parsed = canReuse
          ? {
              language: prior.language,
              symbols: prior.symbols.slice(0, limits.maxSymbolsPerFile),
              dependencies: prior.dependencies.slice(
                0,
                limits.maxDependenciesPerFile,
              ),
              symbolsTruncated:
                prior.symbolsTruncated ||
                prior.symbols.length > limits.maxSymbolsPerFile,
              dependenciesTruncated:
                prior.dependenciesTruncated ||
                prior.dependencies.length > limits.maxDependenciesPerFile,
            }
          : extractStructure(read.text, displayPath, limits);
        if (canReuse) summary.reusedFiles += 1;

        nodes.push({
          type: "file",
          path: displayPath,
          bytes: read.bytes,
          digest: read.digest,
          keyFile: KEY_FILES.has(basename(displayPath).toLowerCase()),
          ...parsed,
        });
        summary.includedFiles += 1;
      }
    }

    nodes.sort(compareNodes);
    const map = enforceMapByteLimit(
      nodes,
      summary,
      limits.maxMapBytes,
      workspaceId,
    );
    if (!map) {
      return degraded(summary, "REPO_MAP_BUILD_FAILED");
    }
    const { snapshotDigest } = map;
    summary.snapshotDigest = snapshotDigest;
    summary.includedDirectories = nodes.filter(
      (node) => node.type === "directory",
    ).length;
    summary.includedFiles = nodes.filter((node) => node.type === "file").length;
    return { map, summary };
  } catch {
    return degraded(summary, "REPO_MAP_BUILD_FAILED");
  }
}

export function selectRepoContext(
  map: RepoMap,
  query: string,
  limits: Partial<RepoContextLimits> = {},
): RepoContextSelection {
  if (Buffer.byteLength(query, "utf8") > MAX_CONTEXT_QUERY_BYTES) {
    throw new Error(
      `query must not exceed ${MAX_CONTEXT_QUERY_BYTES} UTF-8 bytes.`,
    );
  }
  const maxEntries = positiveBounded(
    limits.maxEntries,
    DEFAULT_CONTEXT_LIMITS.maxEntries,
    128,
    "maxEntries",
  );
  const maxBytes = positiveBounded(
    limits.maxBytes,
    DEFAULT_CONTEXT_LIMITS.maxBytes,
    64 * 1024,
    "maxBytes",
  );
  const terms = tokenize(query);
  const ranked = map.nodes
    .map((node) => scoreNode(node, terms))
    .filter((candidate) => candidate.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        compareText(left.node.path, right.node.path),
    );
  const fallback = ranked.length === 0
    ? map.nodes
        .filter(
          (node): node is RepoMapFileNode =>
            node.type === "file" && node.keyFile,
        )
        .map((node) => ({
          node,
          score: 1,
          reasons: ["key repository metadata"],
        }))
    : ranked;

  const entries: RepoContextSelection["entries"] = [];
  for (const candidate of fallback) {
    if (entries.length >= maxEntries) break;
    const entry = {
      path: candidate.node.path,
      type: candidate.node.type,
      reason: candidate.reasons,
    };
    entries.push(entry);
  }
  const selection: RepoContextSelection = {
    schemaVersion: REPO_MAP_SCHEMA_VERSION,
    source: "repo_map",
    workspaceId: map.workspaceId,
    snapshotDigest: map.snapshotDigest,
    entries,
    summary: {
      queryTerms: terms.length,
      candidates: fallback.length,
      selected: entries.length,
      omitted: Math.max(0, fallback.length - entries.length),
      estimatedBytes: 0,
      truncated: fallback.length > entries.length,
      budget: { maxEntries, maxBytes },
      freshness: "structure_hint_only",
      continuation: [
        "read_file target files before acting",
        "use search_code or list_files for omitted details",
      ],
    },
  };
  while (
    selection.entries.length > 0 &&
    Buffer.byteLength(stableStringify(selection), "utf8") > maxBytes
  ) {
    selection.entries.pop();
    selection.summary.selected = selection.entries.length;
    selection.summary.omitted = fallback.length - selection.entries.length;
    selection.summary.truncated = selection.summary.omitted > 0;
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const measured = Buffer.byteLength(stableStringify(selection), "utf8");
    if (selection.summary.estimatedBytes === measured) break;
    selection.summary.estimatedBytes = measured;
  }
  if (selection.summary.estimatedBytes > maxBytes) {
    throw new Error(
      "maxBytes is too small for the fixed context selection metadata.",
    );
  }
  return selection;
}

/**
 * Process-local cache only. It never persists data or mutates the workspace.
 * Successful write tools may call invalidate() with their committed paths.
 */
export class RepoMapCache {
  private current?: RepoMap;
  private readonly invalidated = new Set<string>();

  get snapshot(): RepoMap | undefined {
    return this.current === undefined ? undefined : structuredClone(this.current);
  }

  invalidate(paths: readonly string[]): void {
    for (const path of normalizeInvalidatedPaths(paths)) {
      this.invalidated.add(path);
    }
  }

  clear(): void {
    this.current = undefined;
    this.invalidated.clear();
  }

  async rebuild(
    options: Omit<BuildRepoMapOptions, "previous" | "invalidatedPaths">,
  ): Promise<RepoMapBuildResult> {
    const result = await buildRepoMap({
      ...options,
      previous: this.current,
      invalidatedPaths: [...this.invalidated],
    });
    if (result.map) {
      this.current = structuredClone(result.map);
      this.invalidated.clear();
    }
    return structuredClone(result);
  }
}

type SkipStatus =
  | "oversized"
  | "binaryOrInvalidUtf8"
  | "filesystemError";

async function readRepoFile(
  workspaceRoot: string,
  absolutePath: string,
  displayPath: string,
  limits: RepoMapLimits,
  totalReadBytes: number,
): Promise<
  | { status: "ok"; text: string; bytes: number; digest: string }
  | { status: SkipStatus; aggregateLimit?: boolean }
> {
  let handle;
  try {
    const before = await lstat(absolutePath);
    if (before.isSymbolicLink() || !before.isFile()) {
      return { status: "filesystemError" };
    }
    const remainingAggregateBytes =
      limits.maxTotalReadBytes - totalReadBytes;
    const allowedBytes = Math.min(
      limits.maxFileBytes,
      remainingAggregateBytes,
    );
    if (before.size > allowedBytes) {
      return {
        status: "oversized",
        aggregateLimit: before.size > remainingAggregateBytes,
      };
    }
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      return { status: "filesystemError" };
    }
    if (opened.size > allowedBytes) {
      return {
        status: "oversized",
        aggregateLimit: opened.size > remainingAggregateBytes,
      };
    }
    const bounded = await readHandleBounded(handle, allowedBytes);
    if (bounded.tooLarge) {
      return {
        status: "oversized",
        aggregateLimit: allowedBytes === remainingAggregateBytes,
      };
    }
    const content = bounded.content;
    const after = await handle.stat();
    if (
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ino !== opened.ino
    ) {
      return { status: "filesystemError" };
    }
    if (content.includes(0)) {
      return { status: "binaryOrInvalidUtf8" };
    }
    let text: string;
    try {
      text = UTF8_DECODER.decode(content);
    } catch {
      return { status: "binaryOrInvalidUtf8" };
    }
    return {
      status: "ok",
      text,
      bytes: content.byteLength,
      digest: sha256(content),
    };
  } catch {
    return { status: "filesystemError" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readDirectoryBoundedSorted(
  workspaceRoot: string,
  absolutePath: string,
  maxEntries: number,
) {
  const canonical = await realpath(absolutePath);
  assertInside(workspaceRoot, canonical);
  const handle = await opendir(canonical);
  try {
    const entries = [];
    for await (const entry of handle) {
      if (entries.length >= maxEntries) {
        return { entries: [], truncated: true };
      }
      entries.push(entry);
    }
    return {
      entries: entries.sort(
        (left, right) => compareText(left.name, right.name),
      ),
      truncated: false,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readHandleBounded(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<
  | { tooLarge: true; content?: never }
  | { tooLarge: false; content: Buffer }
> {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, maxBytes + 1);
  while (total <= maxBytes) {
    const buffer = Buffer.allocUnsafe(chunkSize);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(chunkSize, maxBytes + 1 - total),
      total,
    );
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  if (total > maxBytes) return { tooLarge: true };
  return { tooLarge: false, content: Buffer.concat(chunks, total) };
}

async function inspectContainedPath(
  workspaceRoot: string,
  absolutePath: string,
): Promise<"ok" | "symlink" | "outside"> {
  try {
    const state = await lstat(absolutePath);
    if (state.isSymbolicLink()) return "symlink";
    const canonical = await realpath(absolutePath);
    return isInside(workspaceRoot, canonical) ? "ok" : "outside";
  } catch {
    return "outside";
  }
}

async function readIgnoreRules(
  directoryPath: string,
  displayDirectory: string,
): Promise<IgnoreRule[]> {
  const ignorePath = resolve(directoryPath, ".gitignore");
  let state;
  try {
    state = await lstat(ignorePath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
  if (
    !state.isFile() ||
    state.isSymbolicLink() ||
    state.size > REPO_MAP_LIMITS.maxIgnoreBytes
  ) {
    throw new Error(".gitignore is not a bounded regular file.");
  }
  try {
    const handle = await open(
      ignorePath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const bounded = await readHandleBounded(
        handle,
        REPO_MAP_LIMITS.maxIgnoreBytes,
      );
      if (bounded.tooLarge) {
        throw new Error(".gitignore grew beyond its byte limit.");
      }
      const text = UTF8_DECODER.decode(bounded.content);
      const patterns = text
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(
          (line) =>
            line.length > 0 &&
            !line.startsWith("#") &&
            !line.startsWith("!"),
        );
      if (patterns.length > 256) {
        throw new Error(".gitignore exceeds the supported pattern count.");
      }
      return patterns.map((pattern) => {
          if (pattern.includes("**") || /[[\]\\]/u.test(pattern)) {
            throw new Error(
              `Unsupported .gitignore syntax below ${displayDirectory}.`,
            );
          }
          return {
            pattern: ignorePatternToRegExp(pattern, displayDirectory),
          };
        });
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new Error(".gitignore could not be read safely.", {
      cause: error,
    });
  }
}

function ignorePatternToRegExp(
  pattern: string,
  displayDirectory: string,
): RegExp {
  const directoryOnly = pattern.endsWith("/");
  const anchored = pattern.startsWith("/");
  const normalized = pattern.replace(/^\/|\/$/gu, "");
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*\*/gu, "\u0000")
    .replace(/\*/gu, "[^/]*")
    .replace(/\?/gu, "[^/]")
    .replace(/\u0000/gu, ".*");
  const escapedDirectory =
    displayDirectory === "."
      ? ""
      : `${displayDirectory.replace(/[.+^${}()|[\]\\]/gu, "\\$&")}/`;
  const prefix = anchored
    ? `^${escapedDirectory}`
    : `^${escapedDirectory}(?:.*/)?`;
  const suffix = directoryOnly ? "(?:/|$)" : "(?:$|/)";
  return new RegExp(`${prefix}${escaped}${suffix}`, "u");
}

function isIgnored(
  displayPath: string,
  name: string,
  rules: readonly IgnoreRule[],
): boolean {
  return (
    IGNORED_SEGMENTS.has(name.toLowerCase()) ||
    rules.some((rule) => rule.pattern.test(displayPath))
  );
}

function isProtected(displayPath: string): boolean {
  const segments = displayPath
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  const base = segments.at(-1) ?? "";
  return (
    segments.some((segment) => PROTECTED_SEGMENTS.has(segment)) ||
    segments.some(
      (segment, index) =>
        segment === "generated" && segments[index - 1] === "reports",
    ) ||
    PROTECTED_BASENAMES.has(base) ||
    base === ".env" ||
    base.startsWith(".env.") ||
    base === "credentials" ||
    base.startsWith("credentials.") ||
    base === "secrets" ||
    base.startsWith("secrets.") ||
    PROTECTED_EXTENSIONS.has(extname(base))
  );
}

function extractStructure(
  text: string,
  displayPath: string,
  limits: RepoMapLimits,
) {
  const language = detectLanguage(displayPath);
  const rawSymbols: string[] = [];
  const rawDependencies: string[] = [];
  const lines = text.split(/\r?\n/u);

  for (const line of lines) {
    let match;
    if (["typescript", "javascript"].includes(language)) {
      match = line.match(
        /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:class|function|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/u,
      );
      if (match?.[1]) rawSymbols.push(match[1]);
      match = line.match(
        /^\s*(?:import .*? from |export .*? from |import\s*)["']([^"']+)["']/u,
      );
      if (match?.[1]) rawDependencies.push(match[1]);
    } else if (language === "python") {
      match = line.match(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/u);
      if (match?.[1]) rawSymbols.push(match[1]);
      match = line.match(/^\s*(?:from|import)\s+([A-Za-z_][\w.]*)/u);
      if (match?.[1]) rawDependencies.push(match[1]);
    } else if (["c", "cpp"].includes(language)) {
      match = line.match(/^\s*#include\s*[<"]([^>"]+)[>"]/u);
      if (match?.[1]) rawDependencies.push(match[1]);
      match = line.match(
        /^\s*(?:class|struct|enum(?:\s+class)?)\s+([A-Za-z_]\w*)/u,
      );
      if (match?.[1]) rawSymbols.push(match[1]);
    }
  }

  const symbols = uniqueSorted(rawSymbols);
  const dependencies = uniqueSorted(rawDependencies);
  return {
    language,
    symbols: symbols.slice(0, limits.maxSymbolsPerFile),
    dependencies: dependencies.slice(0, limits.maxDependenciesPerFile),
    symbolsTruncated: symbols.length > limits.maxSymbolsPerFile,
    dependenciesTruncated:
      dependencies.length > limits.maxDependenciesPerFile,
  };
}

function detectLanguage(path: string): string {
  const extension = extname(path).toLowerCase();
  const languages: Record<string, string> = {
    ".c": "c",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".cxx": "cpp",
    ".h": "c",
    ".hpp": "cpp",
    ".js": "javascript",
    ".jsx": "javascript",
    ".json": "json",
    ".md": "markdown",
    ".mjs": "javascript",
    ".py": "python",
    ".ts": "typescript",
    ".tsx": "typescript",
    ".yaml": "yaml",
    ".yml": "yaml",
  };
  return languages[extension] ?? "text";
}

function scoreNode(node: RepoMapNode, terms: readonly string[]) {
  const path = node.path.toLowerCase();
  const reasons: string[] = [];
  let score = 0;
  for (const term of terms) {
    if (path.includes(term)) {
      score += path === term ? 12 : 6;
      reasons.push(`path matches "${term}"`);
    }
    if (node.type === "file") {
      if (node.symbols.some((symbol) => symbol.toLowerCase().includes(term))) {
        score += 10;
        reasons.push(`symbol matches "${term}"`);
      }
      if (node.dependencies.some((dependency) => dependency.toLowerCase().includes(term))) {
        score += 4;
        reasons.push(`dependency matches "${term}"`);
      }
      if (node.language === term) {
        score += 3;
        reasons.push(`language matches "${term}"`);
      }
    }
  }
  if (node.type === "file" && node.keyFile) {
    score += 1;
    reasons.push("key repository metadata");
  }
  return { node, score, reasons: uniqueSorted(reasons) };
}

function tokenize(query: string): string[] {
  return uniqueSorted(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}_.-]+/u)
      .filter(
        (term) =>
          term.length >= 2 &&
          term.length <= MAX_CONTEXT_TERM_CHARACTERS,
      )
      .slice(0, 64),
  );
}

function normalizeLimits(input: Partial<RepoMapLimits> = {}): RepoMapLimits {
  return {
    maxVisitedEntries: positiveBounded(input.maxVisitedEntries, REPO_MAP_LIMITS.maxVisitedEntries, REPO_MAP_LIMITS.maxVisitedEntries, "maxVisitedEntries"),
    maxDirectories: positiveBounded(input.maxDirectories, REPO_MAP_LIMITS.maxDirectories, REPO_MAP_LIMITS.maxDirectories, "maxDirectories"),
    maxFiles: positiveBounded(input.maxFiles, REPO_MAP_LIMITS.maxFiles, REPO_MAP_LIMITS.maxFiles, "maxFiles"),
    maxDepth: positiveBounded(input.maxDepth, REPO_MAP_LIMITS.maxDepth, REPO_MAP_LIMITS.maxDepth, "maxDepth"),
    maxFileBytes: positiveBounded(input.maxFileBytes, REPO_MAP_LIMITS.maxFileBytes, REPO_MAP_LIMITS.maxFileBytes, "maxFileBytes"),
    maxTotalReadBytes: positiveBounded(input.maxTotalReadBytes, REPO_MAP_LIMITS.maxTotalReadBytes, REPO_MAP_LIMITS.maxTotalReadBytes, "maxTotalReadBytes"),
    maxSymbolsPerFile: positiveBounded(input.maxSymbolsPerFile, REPO_MAP_LIMITS.maxSymbolsPerFile, REPO_MAP_LIMITS.maxSymbolsPerFile, "maxSymbolsPerFile"),
    maxDependenciesPerFile: positiveBounded(input.maxDependenciesPerFile, REPO_MAP_LIMITS.maxDependenciesPerFile, REPO_MAP_LIMITS.maxDependenciesPerFile, "maxDependenciesPerFile"),
    maxMapBytes: positiveBounded(input.maxMapBytes, REPO_MAP_LIMITS.maxMapBytes, REPO_MAP_LIMITS.maxMapBytes, "maxMapBytes"),
  };
}

function positiveBounded(
  value: number | undefined,
  fallback: number,
  maximum: number,
  name: string,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1 || selected > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return selected;
}

function emptySummary(limits: RepoMapLimits): RepoMapSummary {
  return {
    schemaVersion: REPO_MAP_SCHEMA_VERSION,
    status: "ready",
    visitedEntries: 0,
    includedDirectories: 0,
    includedFiles: 0,
    reusedFiles: 0,
    totalReadBytes: 0,
    skipped: {
      ignored: 0,
      protected: 0,
      symlink: 0,
      nonRegular: 0,
      oversized: 0,
      binaryOrInvalidUtf8: 0,
      filesystemError: 0,
    },
    truncated: false,
    truncationReasons: [],
    omittedEntriesAtLeast: 0,
    limits,
    fallback: {
      strategy: "use_if_registered",
      tools: ["list_files", "read_file", "search_code"],
      guidance:
        "Repo Map is a bounded structure hint; a host with the existing read-only tools should use them for current source.",
    },
  };
}

function degraded(
  summary: RepoMapSummary,
  errorCode: NonNullable<RepoMapSummary["errorCode"]>,
): RepoMapBuildResult {
  return {
    summary: {
      ...summary,
      status: "degraded",
      errorCode,
    },
  };
}

function markTruncated(
  summary: RepoMapSummary,
  reason: string,
  omittedAtLeast: number,
): void {
  summary.truncated = true;
  if (!summary.truncationReasons.includes(reason)) {
    summary.truncationReasons.push(reason);
    summary.truncationReasons.sort(compareText);
  }
  summary.omittedEntriesAtLeast += omittedAtLeast;
}

function enforceMapByteLimit(
  nodes: RepoMapNode[],
  summary: RepoMapSummary,
  maxBytes: number,
  workspaceId: string,
): RepoMap | undefined {
  let snapshotDigest = sha256(stableStringify(nodes));
  let map: RepoMap = {
    schemaVersion: REPO_MAP_SCHEMA_VERSION,
    workspaceId,
    snapshotDigest,
    nodes,
  };
  while (nodes.length > 0 && Buffer.byteLength(stableStringify(map), "utf8") > maxBytes) {
    nodes.pop();
    markTruncated(summary, "max_map_bytes", 1);
    snapshotDigest = sha256(stableStringify(nodes));
    map = {
      schemaVersion: REPO_MAP_SCHEMA_VERSION,
      workspaceId,
      snapshotDigest,
      nodes,
    };
  }
  return Buffer.byteLength(stableStringify(map), "utf8") <= maxBytes
    ? map
    : undefined;
}

function normalizeInvalidatedPaths(paths: readonly string[] = []): string[] {
  return uniqueSorted(
    paths
      .filter((path) => typeof path === "string" && path.length > 0)
      .map((path) => path.replaceAll("\\", "/").replace(/^\.\/+/u, "").replace(/\/+$/u, ""))
      .filter(
        (path) =>
          path !== ".." &&
          !path.startsWith("../") &&
          !isAbsolute(path),
      ),
  );
}

function isInvalidated(path: string, invalidated: readonly string[]): boolean {
  return invalidated.some(
    (target) =>
      target === "." ||
      path === target ||
      path.startsWith(`${target}/`),
  );
}

function assertInside(workspaceRoot: string, target: string): void {
  if (!isInside(workspaceRoot, target)) {
    throw new Error("Path escapes workspace.");
  }
}

function isInside(workspaceRoot: string, target: string): boolean {
  const path = relative(workspaceRoot, target);
  return !(
    path === ".." ||
    path.startsWith(`..${sep}`) ||
    isAbsolute(path)
  );
}

function compareNodes(left: RepoMapNode, right: RepoMapNode): number {
  return compareText(left.path, right.path) || compareText(left.type, right.type);
}

function isRepoMapFileNode(node: unknown): node is RepoMapFileNode {
  if (typeof node !== "object" || node === null) return false;
  const candidate = node as Partial<RepoMapFileNode>;
  return (
    candidate.type === "file" &&
    typeof candidate.path === "string" &&
    typeof candidate.language === "string" &&
    typeof candidate.bytes === "number" &&
    typeof candidate.digest === "string" &&
    typeof candidate.keyFile === "boolean" &&
    Array.isArray(candidate.symbols) &&
    candidate.symbols.every((value) => typeof value === "string") &&
    Array.isArray(candidate.dependencies) &&
    candidate.dependencies.every((value) => typeof value === "string") &&
    typeof candidate.symbolsTruncated === "boolean" &&
    typeof candidate.dependenciesTruncated === "boolean"
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value);
}
