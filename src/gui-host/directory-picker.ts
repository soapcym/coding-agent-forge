import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { TrustedDirectoryPicker } from "./directory-picker-contract.js";

const execFileAsync = promisify(execFile);

export type { TrustedDirectoryPicker } from "./directory-picker-contract.js";

export class FixedDirectoryPicker implements TrustedDirectoryPicker {
  constructor(private readonly directory: string | undefined) {}

  async pickDirectory(): Promise<string | undefined> {
    return this.directory;
  }
}

/**
 * Native macOS picker used only by the trusted local Host. The renderer cannot
 * supply, alter, or observe the returned path.
 */
export class MacOsDirectoryPicker implements TrustedDirectoryPicker {
  async pickDirectory(): Promise<string | undefined> {
    if (process.platform !== "darwin") {
      throw new Error("The native directory picker is unavailable.");
    }
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/osascript",
        [
          "-e",
          'POSIX path of (choose folder with prompt "Authorize a project directory")',
        ],
        {
          encoding: "utf8",
          timeout: 5 * 60 * 1000,
          maxBuffer: 8 * 1024,
          windowsHide: true,
        },
      );
      const selected = stdout.trim();
      return selected.length === 0 ? undefined : selected;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes("User canceled") ||
          error.message.includes("(-128)"))
      ) {
        return undefined;
      }
      throw error;
    }
  }
}
