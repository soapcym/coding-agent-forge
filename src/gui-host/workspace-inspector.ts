import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";

import {
  GUI_INSPECTOR_LIMITS,
  GUI_INSPECTOR_SCHEMA_VERSION,
  GuiInspectorDecodeError,
  decodeGuiInspectorCommand,
  type GuiInspectorCommand,
  type GuiInspectorDirectory,
  type GuiInspectorEntry,
  type GuiInspectorErrorCode,
  type GuiInspectorResponse,
  type GuiInspectorResponseData,
} from "../gui-prototype/inspector-contract.js";
import {
  ProjectGrantError,
  type ProjectGrantStore,
} from "./project-grants.js";

const MAX_INSPECTION_ENTRIES = 1_000;
const MAX_PREVIEWS = 64;
const MAX_VISITED_ENTRIES_PER_DIRECTORY = 1_000;
const MAX_IGNORE_BYTES = 32 * 1024;
const MAX_IGNORE_PATTERNS_PER_FILE = 256;
const MAX_LAYERED_IGNORE_PATTERNS = 1_024;
const MAX_IGNORE_DEPTH = 64;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const IGNORED_SEGMENTS = new Set([
  ".git", ".next", ".npm-cache", "build", "coverage", "dist", "node_modules", "out", "trajectories",
]);
const PROTECTED_SEGMENTS = new Set([
  ".aws", ".docker", ".gnupg", ".kube", ".ssh", "local-notes",
]);
const PROTECTED_BASENAMES = new Set([".git-credentials", ".netrc", ".npmrc", ".pypirc"]);
const PROTECTED_EXTENSIONS = new Set([".key", ".p12", ".pem", ".pfx"]);

interface EntryGrant {
  entryId: string;
  absolutePath: string;
  displayPath: string;
  name: string;
  kind: GuiInspectorEntry["kind"];
  access: GuiInspectorEntry["access"];
  device: string;
  inode: string;
}

interface PreviewGrant {
  previewId: string;
  entryId: string;
  displayPath: string;
  content: string;
  bytes: number;
  digest: string;
}

interface IgnoreRule {
  pattern: RegExp;
}

interface InspectionGrant {
  inspectionId: string;
  projectId: string;
  grantId: string;
  workspaceRoot: string;
  entries: Map<string, EntryGrant>;
  previews: Map<string, PreviewGrant>;
}

export class GuiInspectorHostError extends Error {
  constructor(readonly code: GuiInspectorErrorCode, message: string) {
    super(message);
    this.name = "GuiInspectorHostError";
  }
}

export class LocalWorkspaceInspector {
  private readonly inspections = new Map<string, InspectionGrant>();
  private readonly currentByProject = new Map<string, string>();

  constructor(private readonly grantStore: ProjectGrantStore) {}

  async execute(raw: unknown): Promise<GuiInspectorResponse> {
    let command: GuiInspectorCommand;
    try {
      command = decodeGuiInspectorCommand(raw);
    } catch (error) {
      const decoded = error instanceof GuiInspectorDecodeError
        ? error
        : new GuiInspectorDecodeError("INVALID_REQUEST", "Invalid Inspector request.");
      return failure(safeRequestId(raw), decoded.code, decoded.message);
    }
    try {
      const data = await this.dispatch(command);
      return {
        schemaVersion: GUI_INSPECTOR_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      const normalized = normalizeError(error);
      return failure(command.requestId, normalized.code, normalized.message);
    }
  }

  private async dispatch(command: GuiInspectorCommand): Promise<GuiInspectorResponseData> {
    const resolvedGrant = await this.grantStore.resolve(command.projectId, command.grantId);
    if (command.command === "open_workspace_inspector") {
      const previous = this.currentByProject.get(command.projectId);
      if (previous) this.inspections.delete(previous);
      const inspection: InspectionGrant = {
        inspectionId: `inspection-${randomUUID()}`,
        projectId: command.projectId,
        grantId: command.grantId,
        workspaceRoot: resolvedGrant.canonicalPath,
        entries: new Map(),
        previews: new Map(),
      };
      const rootState = await lstat(inspection.workspaceRoot);
      const root = this.registerEntry(inspection, {
        absolutePath: inspection.workspaceRoot,
        displayPath: ".",
        name: resolvedGrant.project.displayName,
        kind: "directory",
        access: "readable",
        device: String(rootState.dev),
        inode: String(rootState.ino),
      });
      this.inspections.set(inspection.inspectionId, inspection);
      this.currentByProject.set(command.projectId, inspection.inspectionId);
      return {
        kind: "workspace_inspector_opened",
        projectId: command.projectId,
        directory: await this.listDirectory(inspection, root),
      };
    }

    const inspection = this.requireInspection(command);
    if (
      inspection.workspaceRoot !== resolvedGrant.canonicalPath ||
      this.currentByProject.get(command.projectId) !== inspection.inspectionId
    ) {
      throw new GuiInspectorHostError("INSPECTION_STALE", "The Inspector grant is stale.");
    }
    if (command.command === "inspect_entry") {
      const entry = inspection.entries.get(command.entryId);
      if (!entry) throw new GuiInspectorHostError("ENTRY_NOT_FOUND", "The Inspector entry grant does not exist.");
      await this.revalidateEntry(inspection, entry);
      this.assertReadable(entry);
      if (entry.kind === "directory") {
        return {
          kind: "directory_inspected",
          projectId: command.projectId,
          directory: await this.listDirectory(inspection, entry),
        };
      }
      if (entry.kind !== "file") {
        throw new GuiInspectorHostError("ENTRY_STALE", "The Inspector entry is not a readable file.");
      }
      const file = await readBoundedText(entry.absolutePath);
      if (file.status !== "text") {
        return {
          kind: "file_inspected",
          projectId: command.projectId,
          preview: {
            inspectionId: inspection.inspectionId,
            entryId: entry.entryId,
            availability: "unavailable",
            displayPath: entry.displayPath,
            byteSize: file.bytes,
            reason: file.status,
            evidence: "host_read",
          },
        };
      }
      const preview: PreviewGrant = {
        previewId: `preview-${randomUUID()}`,
        entryId: entry.entryId,
        displayPath: entry.displayPath,
        content: file.content,
        bytes: file.bytes,
        digest: file.digest,
      };
      inspection.previews.set(preview.previewId, preview);
      while (inspection.previews.size > MAX_PREVIEWS) {
        const oldest = inspection.previews.keys().next().value as string | undefined;
        if (oldest) inspection.previews.delete(oldest);
      }
      return {
        kind: "file_inspected",
        projectId: command.projectId,
        preview: {
          inspectionId: inspection.inspectionId,
          entryId: entry.entryId,
          availability: "available",
          previewId: preview.previewId,
          displayPath: entry.displayPath,
          encoding: "utf-8",
          byteSize: file.bytes,
          digest: file.digest,
          content: file.content,
          truncated: false,
          evidence: "host_read",
        },
      };
    }

    const preview = inspection.previews.get(command.previewId);
    if (!preview) throw new GuiInspectorHostError("PREVIEW_NOT_FOUND", "The file preview grant does not exist.");
    const entry = inspection.entries.get(preview.entryId);
    if (!entry) throw new GuiInspectorHostError("PREVIEW_STALE", "The file preview grant is stale.");
    await this.revalidateEntry(inspection, entry, false);
    this.assertReadable(entry);
    const current = await readBoundedText(entry.absolutePath);
    const base = {
      inspectionId: inspection.inspectionId,
      previewId: preview.previewId,
      displayPath: preview.displayPath,
    };
    if (current.status !== "text") {
      return {
        kind: "diff_inspected",
        projectId: command.projectId,
        diff: {
          ...base,
          changed: true,
          stalePreview: true,
          evidence: {
            level: "content_free",
            reason: current.status,
            beforeBytes: preview.bytes,
            afterBytes: current.bytes,
            beforeDigest: preview.digest,
            ...(current.digest ? { afterDigest: current.digest } : {}),
          },
        },
      };
    }
    const changed = current.digest !== preview.digest;
    if (!changed) {
      return {
        kind: "diff_inspected",
        projectId: command.projectId,
        diff: {
          ...base,
          changed: false,
          stalePreview: false,
          evidence: {
            level: "content_free",
            reason: "unchanged",
            beforeBytes: preview.bytes,
            afterBytes: current.bytes,
            beforeDigest: preview.digest,
            afterDigest: current.digest,
          },
        },
      };
    }
    const rendered = renderBoundedUnifiedDiff(preview.displayPath, preview.content, current.content);
    return {
      kind: "diff_inspected",
      projectId: command.projectId,
      diff: {
        ...base,
        changed: true,
        stalePreview: true,
        evidence: {
          level: "unified_text",
          unifiedDiff: rendered.text,
          truncated: rendered.truncated,
        },
      },
    };
  }

  private requireInspection(command: Exclude<GuiInspectorCommand, { command: "open_workspace_inspector" }>): InspectionGrant {
    const inspection = this.inspections.get(command.inspectionId);
    if (
      !inspection ||
      inspection.projectId !== command.projectId ||
      inspection.grantId !== command.grantId
    ) {
      throw new GuiInspectorHostError("INSPECTION_NOT_FOUND", "The Inspector grant does not match this project.");
    }
    return inspection;
  }

  private async listDirectory(inspection: InspectionGrant, directory: EntryGrant): Promise<GuiInspectorDirectory> {
    const ignoreRules = await readLayeredIgnoreRules(
      inspection.workspaceRoot,
      directory.absolutePath,
    );
    const handle = await opendir(directory.absolutePath);
    const raw = [];
    let seen = 0;
    try {
      for await (const child of handle) {
        seen += 1;
        if (raw.length < MAX_VISITED_ENTRIES_PER_DIRECTORY) {
          raw.push(child);
        } else {
          break;
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    raw.sort((left, right) => left.name.localeCompare(right.name));
    const entries: GuiInspectorEntry[] = [];
    for (const child of raw.slice(0, GUI_INSPECTOR_LIMITS.maxEntriesPerPage)) {
      if (inspection.entries.size >= MAX_INSPECTION_ENTRIES) break;
      const absolutePath = resolve(directory.absolutePath, child.name);
      assertInside(inspection.workspaceRoot, absolutePath);
      const state = await lstat(absolutePath);
      const rawDisplayPath = toRawDisplayPath(inspection.workspaceRoot, absolutePath);
      const kind: GuiInspectorEntry["kind"] = state.isFile()
        ? "file"
        : state.isDirectory()
          ? "directory"
          : state.isSymbolicLink()
            ? "symlink"
            : "other";
      const access = classifyAccess(rawDisplayPath, kind, ignoreRules);
      const entry = this.registerEntry(inspection, {
        absolutePath,
        displayPath: safeDisplayText(
          rawDisplayPath,
          GUI_INSPECTOR_LIMITS.maxRelativePathBytes,
        ),
        name: safeDisplayText(
          child.name,
          GUI_INSPECTOR_LIMITS.maxEntryNameBytes,
        ),
        kind,
        access,
        device: String(state.dev),
        inode: String(state.ino),
      });
      entries.push({
        entryId: entry.entryId,
        name: entry.name,
        kind: entry.kind,
        access: entry.access,
        expandable: entry.kind === "directory" && entry.access === "readable",
      });
    }
    const truncated = seen > entries.length || inspection.entries.size >= MAX_INSPECTION_ENTRIES;
    return {
      inspectionId: inspection.inspectionId,
      directoryId: directory.entryId,
      displayPath: directory.displayPath,
      entries,
      truncated,
      omittedEntriesLowerBound: truncated ? Math.max(1, seen - entries.length) : 0,
      limits: { maxEntries: GUI_INSPECTOR_LIMITS.maxEntriesPerPage },
    };
  }

  private registerEntry(inspection: InspectionGrant, entry: Omit<EntryGrant, "entryId">): EntryGrant {
    const registered = { ...entry, entryId: `entry-${randomUUID()}` };
    inspection.entries.set(registered.entryId, registered);
    return registered;
  }

  private async revalidateEntry(inspection: InspectionGrant, entry: EntryGrant, requireIdentity = true): Promise<void> {
    assertInside(inspection.workspaceRoot, entry.absolutePath);
    const state = await lstat(entry.absolutePath).catch(() => undefined);
    if (!state) throw new GuiInspectorHostError("ENTRY_STALE", "The Inspector entry no longer exists.");
    if (state.isSymbolicLink()) throw new GuiInspectorHostError("SYMLINK_NOT_ALLOWED", "Symlink inspection is not allowed.");
    const canonical = await realpath(entry.absolutePath);
    assertInside(inspection.workspaceRoot, canonical);
    if (
      requireIdentity &&
      (String(state.dev) !== entry.device || String(state.ino) !== entry.inode)
    ) {
      throw new GuiInspectorHostError("ENTRY_STALE", "The Inspector entry identity changed.");
    }
  }

  private assertReadable(entry: EntryGrant): void {
    if (entry.access === "protected") throw new GuiInspectorHostError("PROTECTED_PATH", "Protected paths cannot be inspected.");
    if (entry.access === "ignored") throw new GuiInspectorHostError("IGNORED_PATH", "Ignored paths are not expanded or previewed.");
    if (entry.kind === "symlink") throw new GuiInspectorHostError("SYMLINK_NOT_ALLOWED", "Symlink inspection is not allowed.");
    if (entry.access !== "readable") throw new GuiInspectorHostError("ENTRY_STALE", "This entry type cannot be inspected.");
  }
}

type ReadResult =
  | { status: "text"; content: string; bytes: number; digest: string }
  | { status: "too_large" | "binary" | "invalid_utf8"; bytes: number; digest?: string };

async function readBoundedText(path: string): Promise<ReadResult> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new GuiInspectorHostError("ENTRY_STALE", "The preview target is not a regular file.");
    const buffer = Buffer.alloc(GUI_INSPECTOR_LIMITS.maxPreviewBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new GuiInspectorHostError("ENTRY_STALE", "The preview target changed while it was read.");
    }
    if (bytesRead > GUI_INSPECTOR_LIMITS.maxPreviewBytes || after.size > GUI_INSPECTOR_LIMITS.maxPreviewBytes) {
      return { status: "too_large", bytes: Number(after.size) };
    }
    const contentBytes = buffer.subarray(0, bytesRead);
    const digest = createHash("sha256").update(contentBytes).digest("hex");
    if (contentBytes.includes(0)) return { status: "binary", bytes: bytesRead, digest };
    try {
      return { status: "text", content: UTF8.decode(contentBytes), bytes: bytesRead, digest };
    } catch {
      return { status: "invalid_utf8", bytes: bytesRead, digest };
    }
  } finally {
    await handle.close();
  }
}

function renderBoundedUnifiedDiff(displayPath: string, before: string, after: string): { text: string; truncated: boolean } {
  const lines = [
    `--- a/${displayPath}`,
    `+++ b/${displayPath}`,
    `@@ -1,${before.split("\n").length} +1,${after.split("\n").length} @@`,
    ...before.split("\n").map((line) => `-${line}`),
    ...after.split("\n").map((line) => `+${line}`),
  ];
  let text = "";
  let truncated = false;
  for (const line of lines) {
    const candidate = `${text}${line}\n`;
    if (Buffer.byteLength(candidate, "utf8") > GUI_INSPECTOR_LIMITS.maxDiffBytes) {
      truncated = true;
      break;
    }
    text = candidate;
  }
  return { text, truncated };
}

function classifyAccess(
  displayPath: string,
  kind: GuiInspectorEntry["kind"],
  ignoreRules: readonly IgnoreRule[],
): GuiInspectorEntry["access"] {
  if (kind === "symlink" || kind === "other") return "blocked";
  const segments = displayPath.split("/").filter(Boolean).map((part) => part.toLowerCase());
  const base = segments.at(-1) ?? "";
  if (
    segments.some((segment) => IGNORED_SEGMENTS.has(segment)) ||
    ignoreRules.some((rule) => rule.pattern.test(displayPath))
  ) return "ignored";
  if (
    segments.some((segment) => PROTECTED_SEGMENTS.has(segment)) ||
    (segments.includes("reports") && segments.includes("generated")) ||
    PROTECTED_BASENAMES.has(base) ||
    base === ".env" || base.startsWith(".env.") ||
    base === "credentials" || base.startsWith("credentials.") ||
    base === "secrets" || base.startsWith("secrets.") ||
    PROTECTED_EXTENSIONS.has(extname(base))
  ) return "protected";
  return "readable";
}

function assertInside(root: string, candidate: string): void {
  const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || resolve(candidate) === resolve(root, "..")) {
    throw new GuiInspectorHostError("GRANT_INVALID", "Inspector path escaped the authorized workspace.");
  }
}

function toRawDisplayPath(root: string, candidate: string): string {
  const display = relative(root, candidate).split(sep).join("/");
  if (!display || display === ".") return ".";
  if (Buffer.byteLength(display, "utf8") > GUI_INSPECTOR_LIMITS.maxRelativePathBytes) {
    throw new GuiInspectorHostError("LIMIT_EXCEEDED", "Inspector display path exceeds its limit.");
  }
  return display;
}

function safeDisplayText(value: string, maxBytes: number): string {
  const visible = [...value].map((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      /\p{Bidi_Control}/u.test(character)
    )
      ? `\\u{${code.toString(16).toUpperCase().padStart(4, "0")}}`
      : character;
  }).join("");
  if (Buffer.byteLength(visible, "utf8") <= maxBytes) return visible;
  throw new GuiInspectorHostError("LIMIT_EXCEEDED", "Inspector display text exceeds its limit.");
}

async function readLayeredIgnoreRules(
  workspaceRoot: string,
  directoryPath: string,
): Promise<IgnoreRule[]> {
  const rawRelative = relative(workspaceRoot, directoryPath);
  if (
    rawRelative === ".." ||
    rawRelative.startsWith(`..${sep}`)
  ) {
    throw new GuiInspectorHostError("GRANT_INVALID", "Ignore rules escaped the workspace.");
  }
  const segments = rawRelative === "" ? [] : rawRelative.split(sep);
  if (segments.length > MAX_IGNORE_DEPTH) {
    throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector ignore-rule depth exceeds its limit.");
  }
  const rules: IgnoreRule[] = [];
  for (let depth = 0; depth <= segments.length; depth += 1) {
    const absoluteDirectory = resolve(workspaceRoot, ...segments.slice(0, depth));
    const displayDirectory = depth === 0
      ? "."
      : segments.slice(0, depth).join("/");
    rules.push(...await readIgnoreFile(absoluteDirectory, displayDirectory));
    if (rules.length > MAX_LAYERED_IGNORE_PATTERNS) {
      throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector layered ignore rules exceed their limit.");
    }
  }
  return rules;
}

async function readIgnoreFile(
  directoryPath: string,
  displayDirectory: string,
): Promise<IgnoreRule[]> {
  const ignorePath = resolve(directoryPath, ".gitignore");
  let state;
  try {
    state = await lstat(ignorePath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector ignore rules are unavailable.");
  }
  if (!state.isFile() || state.isSymbolicLink() || state.size > MAX_IGNORE_BYTES) {
    throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector ignore rules are not a bounded regular file.");
  }
  const handle = await open(ignorePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(MAX_IGNORE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (
      bytesRead > MAX_IGNORE_BYTES ||
      after.size > MAX_IGNORE_BYTES ||
      after.dev !== state.dev ||
      after.ino !== state.ino ||
      after.size !== state.size ||
      after.mtimeMs !== state.mtimeMs ||
      after.ctimeMs !== state.ctimeMs
    ) {
      throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector ignore rules changed or exceeded their limit.");
    }
    let text: string;
    try {
      text = UTF8.decode(buffer.subarray(0, bytesRead));
    } catch {
      throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector ignore rules are not valid UTF-8.");
    }
    const patterns = text
      .split(/\r?\n/u)
      .map((line) => line.replace(/ +$/u, ""))
      .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("!"));
    if (patterns.length > MAX_IGNORE_PATTERNS_PER_FILE) {
      throw new GuiInspectorHostError("IGNORE_RULES_INVALID", "Inspector ignore rules exceed their pattern limit.");
    }
    return patterns.map((pattern) => {
      if (pattern.includes("**") || /[[\]\\]/u.test(pattern)) {
        throw new GuiInspectorHostError("IGNORE_RULES_INVALID", `Unsupported ignore syntax below ${safeDisplayText(displayDirectory, GUI_INSPECTOR_LIMITS.maxRelativePathBytes)}.`);
      }
      return { pattern: ignorePatternToRegExp(pattern, displayDirectory) };
    });
  } finally {
    await handle.close();
  }
}

function ignorePatternToRegExp(pattern: string, displayDirectory: string): RegExp {
  const directoryOnly = pattern.endsWith("/");
  const anchored = pattern.startsWith("/");
  const normalized = pattern.replace(/^\/|\/$/gu, "");
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, "[^/]*")
    .replace(/\?/gu, "[^/]");
  const escapedDirectory = displayDirectory === "."
    ? ""
    : `${displayDirectory.replace(/[.+^${}()|[\]\\]/gu, "\\$&")}/`;
  const prefix = anchored
    ? `^${escapedDirectory}`
    : `^${escapedDirectory}(?:.*/)?`;
  const suffix = directoryOnly ? "(?:/|$)" : "(?:$|/)";
  return new RegExp(`${prefix}${escaped}${suffix}`, "u");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

function normalizeError(error: unknown): GuiInspectorHostError {
  if (error instanceof GuiInspectorHostError) return error;
  if (error instanceof ProjectGrantError) return new GuiInspectorHostError(error.code, error.message);
  return new GuiInspectorHostError("HOST_INTERNAL_ERROR", "The local Inspector could not complete the request.");
}

function failure(requestId: string, code: GuiInspectorErrorCode, message: string): GuiInspectorResponse {
  return {
    schemaVersion: GUI_INSPECTOR_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: { code, message: message.slice(0, GUI_INSPECTOR_LIMITS.maxMessageLength) },
  };
}

function safeRequestId(raw: unknown): string {
  if (
    typeof raw === "object" && raw !== null && "requestId" in raw &&
    typeof raw.requestId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(raw.requestId)
  ) return raw.requestId;
  return "invalid-request";
}
