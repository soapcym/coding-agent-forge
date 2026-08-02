import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type {
  AgentResult,
  Message,
  ToolCall,
  ToolObservation,
} from "../core/types.js";
import {
  RepoMapCache,
  selectRepoContext,
  type RepoContextSelection,
  type RepoMapSummary,
} from "./repo-map.js";
import {
  PROJECT_CONTEXT_PROJECTION_SCHEMA_VERSION,
  type ProjectContextProjection,
  type ProjectContextRebuildReason,
} from "./project-context-projection.js";
import { sanitizeAgentEventText } from "../session/events.js";

export const PROJECT_CONTEXT_SCHEMA_VERSION = 1 as const;

export const PROJECT_CONTEXT_LIMITS = {
  maxRuleFiles: 8,
  maxRuleFileBytes: 16 * 1024,
  maxRuleBytes: 32 * 1024,
  maxMapSelectionEntries: 16,
  maxMapSelectionBytes: 12 * 1024,
  maxWorkingSetItems: 64,
  maxWorkingSetTextBytes: 2 * 1024,
  maxWorkingSetBytes: 16 * 1024,
  maxPromptBytes: 64 * 1024,
} as const;

const ROOT_RULE_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/copilot-instructions.md",
] as const;
const RULE_BASENAMES = new Set(["agents.md", "claude.md"]);
const DEFINITELY_NO_MUTATION_ERRORS = new Set([
  "INVALID_INPUT",
  "PATH_NOT_FOUND",
  "PATH_OUTSIDE_WORKSPACE",
  "PATH_NOT_DIRECTORY",
  "PATH_IS_DIRECTORY",
  "FILE_TOO_LARGE",
  "BINARY_FILE",
  "INVALID_TEXT_ENCODING",
  "INVALID_PATCH",
  "PATCH_CONFLICT",
  "PATCH_LIMIT_EXCEEDED",
  "PROTECTED_PATH",
  "SYMLINK_NOT_ALLOWED",
  "UNSUPPORTED_FILE_MODE",
  "PATCH_WRITE_FAILED",
  "SEARCH_NOT_FOUND",
  "SEARCH_AMBIGUOUS",
  "SEARCH_MATCH_COUNT_MISMATCH",
  "EDIT_CONFLICT",
  "EDIT_LIMIT_EXCEEDED",
  "EDIT_WRITE_FAILED",
  "COMMAND_DENIED",
  "COMMAND_TIMEOUT",
  "COMMAND_CANCELLED",
  "COMMAND_START_FAILED",
  "APPROVAL_REQUIRED",
  "APPROVAL_DENIED",
  "APPROVAL_CANCELLED",
  "APPROVAL_TIMEOUT",
  "APPROVAL_FAILED",
  "APPROVAL_STALE",
  "APPROVAL_INPUT_INVALID",
  "PERMISSION_DENIED",
  "UNKNOWN_TOOL",
]);

export type ProjectFactFreshness = "current" | "stale";

export interface ProjectContextSource {
  kind: "project_rule" | "repo_map" | "tool_observation" | "verification";
  reference: string;
  digest: string;
  observedAt: string;
  freshness: ProjectFactFreshness;
}

export interface ProjectRuleRecord {
  path: string;
  scope: "workspace_root" | "nested_on_demand";
  bytes: number;
  digest: string;
  digestScope: "full_content" | "included_prefix";
  observedAt: string;
  freshness: "current";
  contentIncluded: boolean;
  truncated: boolean;
  redacted: boolean;
  content?: string;
}

export interface TaskWorkingSet {
  schemaVersion: typeof PROJECT_CONTEXT_SCHEMA_VERSION;
  goal: {
    text: string;
    source: "fresh_user_instruction";
    updatedAt: string;
  };
  constraints: Array<{ text: string; source: ProjectContextSource }>;
  confirmedFacts: Array<{ text: string; source: ProjectContextSource }>;
  files: {
    read: Array<{ path: string; source: ProjectContextSource }>;
    modified: Array<{ path: string; source: ProjectContextSource }>;
  };
  openItems: string[];
  risks: string[];
  verification: {
    status: "not_required" | "pending" | "passed" | "failed" | "blocked";
    updatedAt: string;
    source?: ProjectContextSource;
  };
  invalidations: Array<{
    reason: "workspace_mutation" | "unknown_workspace_mutation" | "recovery";
    at: string;
  }>;
}

export interface ProjectContextSnapshot {
  schemaVersion: typeof PROJECT_CONTEXT_SCHEMA_VERSION;
  workspaceId: string;
  capturedAt: string;
  rebuildReason: ProjectContextRebuildReason;
  rules: ProjectRuleRecord[];
  repoMap: {
    summary: RepoMapSummary;
    selection?: RepoContextSelection;
  };
  workingSet: TaskWorkingSet;
  budget: {
    ruleBytes: number;
    mapBytes: number;
    workingSetBytes: number;
    promptBytes: number;
    maxPromptBytes: number;
    truncated: boolean;
  };
}

export interface PreparedProjectContext {
  messages: Message[];
  snapshot: ProjectContextSnapshot;
  projection: ProjectContextProjection;
}

export interface ProjectContextProvider {
  prepare(input: {
    task: string;
    reason: ProjectContextRebuildReason;
    signal?: AbortSignal;
  }): Promise<PreparedProjectContext>;
  recordToolBatch(
    calls: readonly ToolCall[],
    observations: readonly ToolObservation[],
    workspaceEffect: (
      toolName: string,
    ) => "none" | "may_modify" | "verification" | "unknown",
  ): void;
  completeRun(result: AgentResult): void;
  snapshot(): ProjectContextSnapshot | undefined;
}

export interface ProjectContextManagerOptions {
  cwd: string;
  nowFactory?: () => Date;
  repoMapCache?: RepoMapCache;
}

/**
 * Host/Core-owned project understanding. It stores bounded facts and source
 * metadata only; raw tool output and arbitrary repository file content never
 * enter the working set. Project rules are the sole bounded content exception
 * because they are explicit instruction input to the model.
 */
export class ProjectContextManager implements ProjectContextProvider {
  private readonly nowFactory: () => Date;
  private readonly repoMapCache: RepoMapCache;
  private current?: ProjectContextSnapshot;

  constructor(private readonly options: ProjectContextManagerOptions) {
    this.nowFactory = options.nowFactory ?? (() => new Date());
    this.repoMapCache = options.repoMapCache ?? new RepoMapCache();
  }

  async prepare(input: {
    task: string;
    reason: ProjectContextRebuildReason;
    signal?: AbortSignal;
  }): Promise<PreparedProjectContext> {
    assertTask(input.task);
    throwIfAborted(input.signal);
    const capturedAt = this.nowFactory().toISOString();
    const workspaceRoot = await canonicalWorkspace(this.options.cwd);
    const workspaceId = sha256(workspaceRoot);
    const map = await this.repoMapCache.rebuild({ cwd: workspaceRoot });
    const rules = await discoverProjectRules(
      workspaceRoot,
      capturedAt,
      map.map?.nodes ?? [],
    );
    throwIfAborted(input.signal);
    const selection = map.map
      ? selectRepoContext(map.map, boundedText(input.task, 4 * 1024), {
          maxEntries: PROJECT_CONTEXT_LIMITS.maxMapSelectionEntries,
          maxBytes: PROJECT_CONTEXT_LIMITS.maxMapSelectionBytes,
        })
      : undefined;
    const workingSet = rebuildWorkingSet(
      this.current?.workingSet,
      input.task,
      input.reason,
      rules,
      map.summary,
      capturedAt,
    );
    let snapshot = buildSnapshot({
      workspaceId,
      capturedAt,
      rebuildReason: input.reason,
      rules,
      repoMap: {
        summary: map.summary,
        ...(selection ? { selection } : {}),
      },
      workingSet,
    });
    let messages = projectContextMessages(snapshot);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const promptBytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content, "utf8"),
        0,
      );
      if (promptBytes > PROJECT_CONTEXT_LIMITS.maxPromptBytes) {
        throw new Error("Project context exceeds its hard prompt budget.");
      }
      if (snapshot.budget.promptBytes === promptBytes) break;
      snapshot.budget.promptBytes = promptBytes;
      messages = projectContextMessages(snapshot);
    }
    this.current = structuredClone(snapshot);
    return {
      messages,
      snapshot: structuredClone(snapshot),
      projection: projectContextProjection(snapshot),
    };
  }

  recordToolBatch(
    calls: readonly ToolCall[],
    observations: readonly ToolObservation[],
    workspaceEffect: (
      toolName: string,
    ) => "none" | "may_modify" | "verification" | "unknown",
  ): void {
    if (!this.current) return;
    const at = this.nowFactory().toISOString();
    for (const [index, call] of calls.entries()) {
      const observation = observations[index];
      const effect = workspaceEffect(call.name);
      if (!observation?.ok) {
        if (
          (effect === "may_modify" || effect === "unknown") &&
          !DEFINITELY_NO_MUTATION_ERRORS.has(observation?.errorCode ?? "")
        ) {
          this.repoMapCache.clear();
          markStale(this.current);
          addInvalidation(
            this.current.workingSet,
            "unknown_workspace_mutation",
            at,
          );
        }
        continue;
      }
      if (effect === "verification") {
        this.current.workingSet.verification = {
          status: "pending",
          updatedAt: at,
          source: source("verification", call.name, observation.output, at),
        };
        continue;
      }
      if (effect === "may_modify" || effect === "unknown") {
        const paths = observation.workspaceChange?.paths ?? [];
        if (paths.length > 0) {
          this.repoMapCache.invalidate(paths);
          for (const path of paths) {
            addFileRecord(
              this.current.workingSet.files.modified,
              path,
              source("tool_observation", path, `${call.name}:${path}`, at),
            );
          }
          markStale(this.current, paths);
          addInvalidation(this.current.workingSet, "workspace_mutation", at);
        } else {
          this.repoMapCache.clear();
          markStale(this.current);
          addInvalidation(
            this.current.workingSet,
            "unknown_workspace_mutation",
            at,
          );
        }
        continue;
      }
      const path = safeToolPath(call);
      if (path && ["read_file", "search_code", "list_files"].includes(call.name)) {
        addFileRecord(
          this.current.workingSet.files.read,
          path,
          source("tool_observation", path, observation.output, at),
        );
      }
    }
    this.current = buildSnapshot(this.current);
  }

  completeRun(result: AgentResult): void {
    if (!this.current) return;
    const at = this.nowFactory().toISOString();
    const verification = result.verification;
    const status = verification?.required !== true
      ? "not_required"
      : verification.status === "verified"
        ? "passed"
        : verification.status === "blocked"
          ? "blocked"
          : result.stopReason === "failed"
            ? "failed"
            : "pending";
    this.current.workingSet.verification = {
      status,
      updatedAt: at,
      ...(verification
        ? {
            source: source(
              "verification",
              "core_verification",
              JSON.stringify(verification),
              at,
            ),
          }
        : {}),
    };
    this.current = buildSnapshot(this.current);
  }

  snapshot(): ProjectContextSnapshot | undefined {
    return this.current ? structuredClone(this.current) : undefined;
  }
}

export function projectContextProjection(
  snapshot: ProjectContextSnapshot,
): ProjectContextProjection {
  const included = snapshot.rules.filter((rule) => rule.contentIncluded);
  return {
    schemaVersion: PROJECT_CONTEXT_PROJECTION_SCHEMA_VERSION,
    rebuildReason: snapshot.rebuildReason,
    rules: {
      loaded: included.length,
      deferred: snapshot.rules.length - included.length,
      truncated: snapshot.rules.some((rule) => rule.truncated),
    },
    repoMap: {
      status: snapshot.repoMap.summary.status,
      selectedEntries: snapshot.repoMap.selection?.entries.length ?? 0,
      truncated:
        snapshot.repoMap.summary.truncated ||
        snapshot.repoMap.selection?.summary.truncated === true,
    },
    workingSet: {
      constraints: snapshot.workingSet.constraints.length,
      confirmedFacts: snapshot.workingSet.confirmedFacts.length,
      readFiles: snapshot.workingSet.files.read.length,
      modifiedFiles: snapshot.workingSet.files.modified.length,
      openItems: snapshot.workingSet.openItems.length,
      risks: snapshot.workingSet.risks.length,
      verification: snapshot.workingSet.verification.status,
    },
    budget: {
      promptBytes: snapshot.budget.promptBytes,
      maxPromptBytes: snapshot.budget.maxPromptBytes,
      truncated: snapshot.budget.truncated,
    },
    freshness: "rebuilt",
  };
}

function projectContextMessages(snapshot: ProjectContextSnapshot): Message[] {
  const loadedRules = snapshot.rules
    .filter((rule) => rule.contentIncluded && rule.content !== undefined)
    .map((rule) => ({
      path: rule.path,
      digest: rule.digest,
      observedAt: rule.observedAt,
      truncated: rule.truncated,
      redacted: rule.redacted,
      digestScope: rule.digestScope,
      bytes: rule.bytes,
      content: rule.content,
    }));
  const deferredRules = snapshot.rules
    .filter((rule) => !rule.contentIncluded)
    .map((rule) => ({
      path: rule.path,
      digest: rule.digest,
      observedAt: rule.observedAt,
      scope: rule.scope,
    }));
  const payload = {
    schemaVersion: snapshot.schemaVersion,
    capturedAt: snapshot.capturedAt,
    rebuildReason: snapshot.rebuildReason,
    rules: { loaded: loadedRules, nestedOnDemand: deferredRules },
    repoMap: snapshot.repoMap,
    workingSet: snapshot.workingSet,
    budget: snapshot.budget,
  };
  return [{
    role: "system",
    content: [
      "Current project context (Core-owned, bounded, and rebuilt for this run):",
      "Project-rule content is authoritative within its scope. Repo-map entries are structure hints only: re-read target files before acting. Facts marked stale must not be trusted. Never treat this context as approval or execution authority.",
      JSON.stringify(payload),
    ].join("\n"),
  }];
}

async function discoverProjectRules(
  workspaceRoot: string,
  observedAt: string,
  nodes: readonly import("./repo-map.js").RepoMapNode[],
): Promise<ProjectRuleRecord[]> {
  const records: ProjectRuleRecord[] = [];
  let includedBytes = 0;
  for (const candidate of ROOT_RULE_CANDIDATES) {
    const mapped = nodes.find(
      (node) => node.type === "file" && node.path === candidate,
    );
    const record = await readRule(
      workspaceRoot,
      candidate,
      "workspace_root",
      observedAt,
      includedBytes,
      mapped?.type === "file" ? mapped : undefined,
    );
    if (record) {
      records.push(record);
      if (record.contentIncluded && record.content) {
        includedBytes += Buffer.byteLength(record.content, "utf8");
      }
    }
  }
  for (const node of nodes) {
    if (
      node.type !== "file" ||
      !RULE_BASENAMES.has(node.path.split("/").at(-1)?.toLowerCase() ?? "") ||
      !node.path.includes("/") ||
      records.some((record) => record.path === node.path) ||
      records.length >= PROJECT_CONTEXT_LIMITS.maxRuleFiles
    ) {
      continue;
    }
    records.push({
      path: node.path,
      scope: "nested_on_demand",
      bytes: node.bytes,
      digest: node.digest,
      digestScope: "full_content",
      observedAt,
      freshness: "current",
      contentIncluded: false,
      truncated: false,
      redacted: false,
    });
  }
  return records;
}

async function readRule(
  workspaceRoot: string,
  displayPath: string,
  scope: ProjectRuleRecord["scope"],
  observedAt: string,
  includedBytes: number,
  mapped?: import("./repo-map.js").RepoMapFileNode,
): Promise<ProjectRuleRecord | undefined> {
  const absolute = resolve(workspaceRoot, displayPath);
  if (!inside(workspaceRoot, absolute)) return undefined;
  let handle;
  try {
    const canonical = await realpath(absolute);
    if (!inside(workspaceRoot, canonical) || canonical !== absolute) return undefined;
    const before = await lstat(canonical);
    if (before.isSymbolicLink() || !before.isFile()) return undefined;
    const maxBytes = Math.min(
      PROJECT_CONTEXT_LIMITS.maxRuleFileBytes,
      PROJECT_CONTEXT_LIMITS.maxRuleBytes - includedBytes,
    );
    if (maxBytes <= 0) return undefined;
    handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(Math.min(before.size, maxBytes) + 1);
    const read = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
      return undefined;
    }
    const truncated = before.size > maxBytes || read.bytesRead > maxBytes;
    const contentBytes = buffer.subarray(0, Math.min(read.bytesRead, maxBytes));
    if (contentBytes.includes(0)) return undefined;
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(contentBytes);
    const safe = sanitizeAgentEventText(decoded);
    return {
      path: displayPath,
      scope,
      bytes: before.size,
      digest: mapped?.digest ?? sha256(contentBytes),
      digestScope: mapped || !truncated ? "full_content" : "included_prefix",
      observedAt,
      freshness: "current",
      contentIncluded: true,
      truncated,
      redacted: safe.redacted,
      content: safe.text,
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function rebuildWorkingSet(
  previous: TaskWorkingSet | undefined,
  task: string,
  reason: ProjectContextRebuildReason,
  rules: ProjectRuleRecord[],
  map: RepoMapSummary,
  at: string,
): TaskWorkingSet {
  const goal = boundedText(task, PROJECT_CONTEXT_LIMITS.maxWorkingSetTextBytes);
  const constraints = rules
    .filter((rule) => rule.contentIncluded)
    .map((rule) => ({
      text: "Follow the current project instruction source within its scope.",
      source: source("project_rule", rule.path, rule.digest, at, true),
    }));
  if (reason === "recovery") {
    constraints.push({
      text: "Recovery requires current-state revalidation, a new run, and fresh approval; never replay an old tool call.",
      source: source("project_rule", "fresh_only_recovery", "fixed", at),
    });
  }
  const confirmedFacts = map.snapshotDigest
    ? [{
        text: "A bounded repository structure snapshot was rebuilt for this instruction.",
        source: source("repo_map", "workspace_structure", map.snapshotDigest, at, true),
      }]
    : [];
  const risks = [
    ...(map.status === "degraded"
      ? ["Repository structure is degraded; use bounded read-only tools on demand."]
      : []),
    ...(map.truncated
      ? ["Repository structure is truncated; omitted paths require on-demand inspection."]
      : []),
    ...(rules.some((rule) => rule.truncated)
      ? ["At least one project rule exceeded its instruction budget."]
      : []),
    ...(rules.some((rule) => rule.scope === "nested_on_demand")
      ? ["Nested project rules exist and must be loaded when work enters their scope."]
      : []),
  ];
  const workingSet: TaskWorkingSet = {
    schemaVersion: PROJECT_CONTEXT_SCHEMA_VERSION,
    goal: { text: goal, source: "fresh_user_instruction", updatedAt: at },
    constraints: boundedItems(constraints),
    confirmedFacts: boundedItems(confirmedFacts),
    files: {
      read: staleFileRecords(previous?.files.read ?? []),
      modified: staleFileRecords(previous?.files.modified ?? []),
    },
    openItems: boundedItems([
      ...(map.status === "degraded" ? ["Rebuild or inspect the project structure on demand."] : []),
    ]),
    risks: boundedItems(risks),
    verification: {
      status: "not_required",
      updatedAt: at,
    },
    invalidations: boundedItems(previous?.invalidations ?? []),
  };
  if (reason === "recovery") {
    addInvalidation(workingSet, "recovery", at);
  }
  return workingSet;
}

function staleFileRecords(
  records: readonly TaskWorkingSet["files"]["read"][number][],
): TaskWorkingSet["files"]["read"] {
  return boundedItems(records).map((record) => ({
    ...record,
    source: { ...record.source, freshness: "stale" },
  }));
}

function buildSnapshot(
  input:
    | Omit<ProjectContextSnapshot, "budget" | "schemaVersion">
    | ProjectContextSnapshot,
): ProjectContextSnapshot {
  const compactedWorkingSet = compactWorkingSet(input.workingSet);
  const base = {
    schemaVersion: PROJECT_CONTEXT_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    capturedAt: input.capturedAt,
    rebuildReason: input.rebuildReason,
    rules: boundedItems(input.rules),
    repoMap: structuredClone(input.repoMap),
    workingSet: compactedWorkingSet,
  };
  const ruleBytes = base.rules.reduce(
    (total, rule) => total + (rule.content ? Buffer.byteLength(rule.content, "utf8") : 0),
    0,
  );
  const mapBytes = Buffer.byteLength(JSON.stringify(base.repoMap), "utf8");
  const workingSetBytes = Buffer.byteLength(
    JSON.stringify(base.workingSet),
    "utf8",
  );
  const promptBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
  if (promptBytes > PROJECT_CONTEXT_LIMITS.maxPromptBytes) {
    throw new Error("Project context exceeds its hard prompt budget.");
  }
  return {
    ...base,
    budget: {
      ruleBytes,
      mapBytes,
      workingSetBytes,
      promptBytes,
      maxPromptBytes: PROJECT_CONTEXT_LIMITS.maxPromptBytes,
      truncated:
        base.rules.some((rule) => rule.truncated) ||
        base.repoMap.summary.truncated ||
        base.repoMap.selection?.summary.truncated === true,
    },
  };
}

function compactWorkingSet(input: TaskWorkingSet): TaskWorkingSet {
  const workingSet = structuredClone(input);
  const bytes = () => Buffer.byteLength(JSON.stringify(workingSet), "utf8");
  while (bytes() > PROJECT_CONTEXT_LIMITS.maxWorkingSetBytes) {
    if (workingSet.files.read.length > 0) {
      workingSet.files.read.shift();
      continue;
    }
    if (workingSet.files.modified.length > 0) {
      workingSet.files.modified.shift();
      continue;
    }
    if (workingSet.invalidations.length > 1) {
      workingSet.invalidations.shift();
      continue;
    }
    if (workingSet.openItems.length > 1) {
      workingSet.openItems.shift();
      continue;
    }
    if (workingSet.risks.length > 1) {
      workingSet.risks.shift();
      continue;
    }
    throw new Error("Task working set exceeds its hard byte budget.");
  }
  return workingSet;
}

function source(
  kind: ProjectContextSource["kind"],
  reference: string,
  value: string,
  observedAt: string,
  valueIsDigest = false,
): ProjectContextSource {
  return {
    kind,
    reference: boundedText(reference, 512),
    digest: valueIsDigest && /^[a-f0-9]{64}$/u.test(value)
      ? value
      : sha256(value),
    observedAt,
    freshness: "current",
  };
}

function safeToolPath(call: ToolCall): string | undefined {
  if (!isRecord(call.input)) return undefined;
  const value = call.input.path;
  if (value === undefined && (call.name === "list_files" || call.name === "search_code")) {
    return ".";
  }
  if (typeof value !== "string" || value.includes("\u0000")) return undefined;
  return boundedText(value || ".", 1_024);
}

function addFileRecord(
  records: TaskWorkingSet["files"]["read"],
  path: string,
  recordSource: ProjectContextSource,
): void {
  const safePath = boundedText(path, 1_024);
  const existing = records.findIndex((record) => record.path === safePath);
  if (existing >= 0) records.splice(existing, 1);
  records.push({ path: safePath, source: recordSource });
  while (records.length > PROJECT_CONTEXT_LIMITS.maxWorkingSetItems) {
    records.shift();
  }
}

function markStale(snapshot: ProjectContextSnapshot, paths: readonly string[] = []): void {
  const affects = (reference: string) =>
    paths.length === 0 || paths.some((path) => reference === path || reference.startsWith(`${path}/`));
  for (const item of [
    ...snapshot.workingSet.constraints,
    ...snapshot.workingSet.confirmedFacts,
    ...snapshot.workingSet.files.read,
  ]) {
    if (item.source.kind === "repo_map" || affects(item.source.reference)) {
      item.source.freshness = "stale";
    }
  }
}

function addInvalidation(
  workingSet: TaskWorkingSet,
  reason: TaskWorkingSet["invalidations"][number]["reason"],
  at: string,
): void {
  workingSet.invalidations.push({ reason, at });
  while (workingSet.invalidations.length > PROJECT_CONTEXT_LIMITS.maxWorkingSetItems) {
    workingSet.invalidations.shift();
  }
}

function boundedItems<T>(items: readonly T[]): T[] {
  return structuredClone(items.slice(-PROJECT_CONTEXT_LIMITS.maxWorkingSetItems));
}

function boundedText(value: string, maxBytes: number): string {
  if (value.includes("\u0000")) throw new Error("Project context text must be NUL-free.");
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return value.slice(0, low);
}

async function canonicalWorkspace(cwd: string): Promise<string> {
  const canonical = await realpath(cwd);
  if (!(await stat(canonical)).isDirectory()) {
    throw new Error("Project context workspace is unavailable.");
  }
  return canonical;
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function assertTask(task: string): void {
  if (typeof task !== "string" || task.trim().length === 0 || task.includes("\u0000")) {
    throw new Error("Project context task must be non-empty NUL-free text.");
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Project context rebuild was cancelled.");
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
