import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { parseEnv } from "node:util";

import {
  loadLiveModelConfig,
  type LiveModelConfig,
} from "./live-model-config.js";

const MAX_ENV_FILE_BYTES = 64 * 1024;
const LIVE_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "MODEL_ID",
  "MODEL_MAX_TOKENS",
  "SUMMARY_MAX_TOKENS",
  "MODEL_TIMEOUT_MS",
] as const;

/**
 * Read one trusted Host-side configuration file without following a symlink.
 * Only the provider allowlist is forwarded to the config parser; ambient and
 * unrelated values never become model configuration.
 */
export async function loadLiveModelConfigFromEnvFile(
  envFilePath: string,
): Promise<LiveModelConfig> {
  const handle = await open(
    envFilePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  let bytes: Buffer;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error("The live configuration path must be a regular file.");
    }
    if (metadata.size > MAX_ENV_FILE_BYTES) {
      throw new Error("The live configuration file exceeds its size limit.");
    }
    const buffer = Buffer.alloc(MAX_ENV_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_ENV_FILE_BYTES) {
      throw new Error("The live configuration file exceeds its size limit.");
    }
    bytes = buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = parseEnv(content);
  const liveEnv: NodeJS.ProcessEnv = {};
  for (const key of LIVE_ENV_KEYS) {
    const value = parsed[key];
    if (value !== undefined) liveEnv[key] = value;
  }
  return loadLiveModelConfig(liveEnv);
}
