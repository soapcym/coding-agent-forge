import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { PLUGIN_LIMITS, type PluginSource } from "./contracts.js";

const CANDIDATE_TOKEN = Symbol("PluginBundleCandidate");

export class PluginBundleCandidate {
  constructor(
    token: symbol,
    readonly descriptor: unknown,
    readonly source: PluginSource,
    readonly transportDigest: string,
    readonly provenanceRef: string,
  ) {
    if (token !== CANDIDATE_TOKEN) throw new Error("PLUGIN_CANDIDATE_INVALID");
    deepFreeze(descriptor);
  }
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}

export function memoryPluginBundleCandidate(input: {
  descriptor: unknown;
  source: PluginSource;
  expectedTransportDigest: string;
  provenanceRef: string;
}): PluginBundleCandidate {
  assertDigest(input.expectedTransportDigest);
  assertDigest(input.provenanceRef);
  const serialized = strictMemorySerialization(input.descriptor);
  const actual = digest(serialized);
  if (actual !== input.expectedTransportDigest) throw new Error("PLUGIN_TRANSPORT_DIGEST_MISMATCH");
  return new PluginBundleCandidate(
    CANDIDATE_TOKEN,
    JSON.parse(serialized) as unknown,
    input.source,
    actual,
    input.provenanceRef,
  );
}

export async function localPluginBundleCandidate(input: {
  allowedRoot: string;
  descriptorPath: string;
  source: Exclude<PluginSource, "builtin">;
  expectedTransportDigest: string;
  provenanceRef: string;
  signal?: AbortSignal;
}): Promise<PluginBundleCandidate> {
  checkCancelled(input.signal);
  assertDigest(input.expectedTransportDigest);
  assertDigest(input.provenanceRef);
  const root = strictAbsolutePath(input.allowedRoot);
  const target = strictAbsolutePath(input.descriptorPath);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(root) !== root) unsafePath();
  if (!contained(root, target) || dirname(target) === target) unsafePath();
  await rejectSymlinkComponents(root, target);
  const beforeReal = await realpath(target);
  if (beforeReal !== target || !contained(root, beforeReal)) unsafePath();
  checkCancelled(input.signal);
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(PLUGIN_LIMITS.maxBundleBytes)) throw new Error("PLUGIN_BUNDLE_OVERSIZE");
    const bytes = await handle.readFile();
    checkCancelled(input.signal);
    const after = await handle.stat({ bigint: true });
    if (!sameFileSnapshot(before, after) || bytes.byteLength !== Number(after.size)) throw new Error("PLUGIN_BUNDLE_CHANGED");
    const afterReal = await realpath(target);
    if (afterReal !== beforeReal || !contained(root, afterReal)) throw new Error("PLUGIN_BUNDLE_CHANGED");
    const actual = digest(bytes);
    if (actual !== input.expectedTransportDigest) throw new Error("PLUGIN_TRANSPORT_DIGEST_MISMATCH");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const descriptor = JSON.parse(text) as unknown;
    return new PluginBundleCandidate(CANDIDATE_TOKEN, descriptor, input.source, actual, input.provenanceRef);
  } finally {
    await handle.close();
  }
}

export function memoryPluginTransportDigest(descriptor: unknown): string {
  return digest(strictMemorySerialization(descriptor));
}

export function assertPluginBundleCandidate(value: unknown): asserts value is PluginBundleCandidate {
  if (!(value instanceof PluginBundleCandidate)) throw new Error("PLUGIN_CANDIDATE_INVALID");
}

function strictMemorySerialization(value: unknown): string {
  assertPlainJson(value, 0);
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > PLUGIN_LIMITS.maxBundleBytes) throw new Error("PLUGIN_BUNDLE_OVERSIZE");
  return serialized;
}

function assertPlainJson(value: unknown, depth: number): void {
  if (depth > 12) throw new Error("PLUGIN_CANDIDATE_INVALID");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw new Error("PLUGIN_CANDIDATE_INVALID"); return; }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length !== 0) throw new Error("PLUGIN_CANDIDATE_INVALID");
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) throw new Error("PLUGIN_CANDIDATE_INVALID");
      assertPlainJson(value[index], depth + 1);
    }
    return;
  }
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length !== 0) throw new Error("PLUGIN_CANDIDATE_INVALID");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) throw new Error("PLUGIN_CANDIDATE_INVALID");
  for (const child of Object.values(value as Record<string, unknown>)) assertPlainJson(child, depth + 1);
}

async function rejectSymlinkComponents(root: string, target: string): Promise<void> {
  const suffix = relative(root, target);
  let current = root;
  for (const component of suffix.split(sep)) {
    if (!component || component === "." || component === "..") unsafePath();
    current = resolve(current, component);
    const info = await lstat(current);
    if (info.isSymbolicLink()) unsafePath();
  }
}

function strictAbsolutePath(value: string): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0") || value.includes("\\") || value.split(sep).includes("..")) unsafePath();
  const normalized = resolve(value);
  if (normalized !== value) unsafePath();
  return normalized;
}

function contained(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix));
}

function sameFileSnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function checkCancelled(signal: AbortSignal | undefined): void { if (signal?.aborted) throw new Error("PLUGIN_OPERATION_CANCELLED"); }
function assertDigest(value: string): void { if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error("PLUGIN_DIGEST_INVALID"); }
function digest(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function unsafePath(): never { throw new Error("PLUGIN_PATH_UNSAFE"); }
