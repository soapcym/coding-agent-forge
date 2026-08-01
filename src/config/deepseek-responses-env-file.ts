import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { parseEnv } from "node:util";

import {
  loadDeepSeekResponsesConfig,
  type DeepSeekResponsesConfig,
} from "./deepseek-responses-config.js";

const MAX_ENV_FILE_BYTES = 64 * 1024;
const DEEPSEEK_ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_MODEL_ID",
  "DEEPSEEK_MAX_OUTPUT_TOKENS",
  "DEEPSEEK_TIMEOUT_MS",
  "DEEPSEEK_REASONING_EFFORT",
] as const;

export async function loadDeepSeekResponsesConfigFromEnvFile(
  envFilePath: string,
): Promise<DeepSeekResponsesConfig> {
  const handle = await open(
    envFilePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  let bytes: Buffer;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error("The DeepSeek configuration path must be a regular file.");
    }
    if (metadata.size > MAX_ENV_FILE_BYTES) {
      throw new Error("The DeepSeek configuration file exceeds its size limit.");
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
      throw new Error("The DeepSeek configuration file exceeds its size limit.");
    }
    bytes = buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }

  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = parseEnv(content);
  const allowlisted: NodeJS.ProcessEnv = {};
  for (const key of DEEPSEEK_ENV_KEYS) {
    const value = parsed[key];
    if (value !== undefined) allowlisted[key] = value;
  }
  return loadDeepSeekResponsesConfig(allowlisted);
}
