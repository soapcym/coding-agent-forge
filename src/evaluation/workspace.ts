import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";

import type { WorkspaceChange } from "./types.js";

export interface WorkspaceSnapshotEntry {
  sha256: string;
  bytes: number;
}

export type WorkspaceSnapshot = ReadonlyMap<string, WorkspaceSnapshotEntry>;

export interface IsolatedWorkspace {
  path: string;
  fixtureId: string;
  baseline: WorkspaceSnapshot;
}

export async function createIsolatedWorkspace(
  fixturePath: string,
  workspaceRoot: string,
): Promise<IsolatedWorkspace> {
  const fixture = await realpath(fixturePath);
  const fixtureStat = await lstat(fixture);
  if (!fixtureStat.isDirectory()) {
    throw new Error(`Evaluation fixture is not a directory: ${fixturePath}`);
  }

  await assertFixtureHasNoSymlinks(fixture);
  await mkdir(workspaceRoot, { recursive: true });
  const workspacePath = await mkdtemp(
    join(workspaceRoot, `eval-${sanitizeName(basename(fixture))}-`),
  );
  await cp(fixture, workspacePath, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });

  return {
    path: workspacePath,
    fixtureId: basename(fixture),
    baseline: await snapshotWorkspace(workspacePath),
  };
}

export async function snapshotWorkspace(
  workspacePath: string,
): Promise<WorkspaceSnapshot> {
  const root = await realpath(workspacePath);
  const files = await collectRegularFiles(root);
  const snapshot = new Map<string, WorkspaceSnapshotEntry>();

  for (const file of files) {
    const buffer = await readFile(join(root, file));
    snapshot.set(file, {
      sha256: createHash("sha256").update(buffer).digest("hex"),
      bytes: buffer.byteLength,
    });
  }

  return snapshot;
}

export function diffWorkspace(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): WorkspaceChange[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: WorkspaceChange[] = [];

  for (const path of paths) {
    const previous = before.get(path);
    const current = after.get(path);
    if (!previous && current) {
      changes.push({
        path,
        status: "added",
        afterSha256: current.sha256,
        afterBytes: current.bytes,
      });
    } else if (previous && !current) {
      changes.push({
        path,
        status: "deleted",
        beforeSha256: previous.sha256,
        beforeBytes: previous.bytes,
      });
    } else if (
      previous &&
      current &&
      (previous.sha256 !== current.sha256 || previous.bytes !== current.bytes)
    ) {
      changes.push({
        path,
        status: "modified",
        beforeSha256: previous.sha256,
        afterSha256: current.sha256,
        beforeBytes: previous.bytes,
        afterBytes: current.bytes,
      });
    }
  }

  return changes;
}

export async function cleanupWorkspace(workspacePath: string): Promise<void> {
  await rm(workspacePath, { recursive: true, force: true });
}

async function collectRegularFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Workspace contains a symbolic link: ${absolute}`);
      }
      if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile()) {
        files.push(normalizeRelativePath(relative(root, absolute)));
      }
    }
  }

  await visit(root);
  return files.sort();
}

async function assertFixtureHasNoSymlinks(root: string): Promise<void> {
  await collectRegularFiles(root);
}

function normalizeRelativePath(path: string): string {
  return path.split(sep).join("/");
}

function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-");
}

export function resolveWorkspacePath(
  workspacePath: string,
  relativePath: string,
): string {
  if (relativePath.length === 0) {
    throw new Error("Grader path must not be empty.");
  }
  const root = resolve(workspacePath);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error(`Grader path escapes workspace: ${relativePath}`);
  }
  return target;
}
