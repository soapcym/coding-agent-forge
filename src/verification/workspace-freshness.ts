import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { VERIFICATION_LIMITS } from "./contracts.js";

export interface VerificationFreshnessSnapshot {
  digest: string;
  fileCount: number;
  totalBytes: number;
}

export interface VerificationFreshnessProvider {
  capture(
    cwd: string,
    paths: readonly string[],
  ): Promise<VerificationFreshnessSnapshot>;
}

/**
 * Hashes only Core-observed changed files. It never returns file content and
 * repeats containment, symlink, type, size, and descriptor checks before use.
 * This has the same documented final-pathname TOCTOU limit as the existing
 * Node workspace tools; it does not claim descriptor-relative traversal.
 */
export class FileVerificationFreshnessProvider
  implements VerificationFreshnessProvider
{
  async capture(
    cwd: string,
    paths: readonly string[],
  ): Promise<VerificationFreshnessSnapshot> {
    if (paths.length > VERIFICATION_LIMITS.maxChangedFiles) {
      throw new Error("Verification freshness path limit exceeded.");
    }
    const root = await realpath(cwd);
    const rootStat = await stat(root);
    if (!rootStat.isDirectory()) {
      throw new Error("Verification workspace is not a directory.");
    }

    let totalBytes = 0;
    const entries: Array<{ path: string; bytes: number; digest: string }> = [];
    for (const path of [...new Set(paths)].sort()) {
      const normalized = normalizeRelativePath(path);
      const candidate = resolve(root, normalized);
      if (!inside(root, candidate)) {
        throw new Error("Verification freshness path escapes workspace.");
      }
      const link = await lstat(candidate);
      if (link.isSymbolicLink()) {
        throw new Error("Verification freshness path is a symlink.");
      }
      const canonical = await realpath(candidate);
      if (!inside(root, canonical)) {
        throw new Error("Verification freshness path escapes workspace.");
      }
      const handle = await open(
        canonical,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const before = await handle.stat();
        if (!before.isFile()) {
          throw new Error("Verification freshness target is not a regular file.");
        }
        if (before.size > VERIFICATION_LIMITS.maxFingerprintFileBytes) {
          throw new Error("Verification freshness file limit exceeded.");
        }
        const content = await handle.readFile();
        const after = await handle.stat();
        if (
          content.byteLength !== before.size ||
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs
        ) {
          throw new Error("Verification freshness target changed during capture.");
        }
        totalBytes += content.byteLength;
        if (totalBytes > VERIFICATION_LIMITS.maxFingerprintTotalBytes) {
          throw new Error("Verification freshness total byte limit exceeded.");
        }
        entries.push({
          path: normalized,
          bytes: content.byteLength,
          digest: createHash("sha256").update(content).digest("hex"),
        });
      } finally {
        await handle.close();
      }
    }

    return {
      digest: createHash("sha256")
        .update(JSON.stringify(entries))
        .digest("hex"),
      fileCount: entries.length,
      totalBytes,
    };
  }
}

function normalizeRelativePath(path: string): string {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    isAbsolute(path) ||
    path.includes("\0")
  ) {
    throw new Error("Verification freshness path is invalid.");
  }
  const normalized = path.split("/").join(sep);
  const target = resolve("/verification-root", normalized);
  const rel = relative("/verification-root", target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Verification freshness path escapes workspace.");
  }
  return rel.split(sep).join("/");
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return !(path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path));
}
