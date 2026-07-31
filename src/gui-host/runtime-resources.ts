import { join } from "node:path";

import { HostCheckpointReplayCatalog } from "./checkpoint-replay-catalog.js";
import type { TrustedDirectoryPicker } from "./directory-picker-contract.js";
import { LocalGuiCoreHost } from "./local-core-host.js";
import { ProjectGrantStore } from "./project-grants.js";
import { LocalWorkspaceInspector } from "./workspace-inspector.js";

const CHECKPOINT_STORAGE_DIRECTORY = "session-checkpoints";

export interface LocalGuiHostResources {
  host: LocalGuiCoreHost;
  inspector: LocalWorkspaceInspector;
  close(): Promise<void>;
}

export interface LocalGuiHostResourceOptions {
  /**
   * Trusted process-local storage root. Renderer requests never supply or
   * receive this path.
   */
  storageDirectory: string;
  directoryPicker: TrustedDirectoryPicker;
}

/**
 * Compose the default local GUI Host resources without opening a socket.
 *
 * Project grants retain their existing storage root. Read-only replay uses a
 * fixed private child directory chosen here by the Host, never by a renderer
 * request. Opening the catalog may run the checkpoint store's bounded recovery
 * and retention maintenance, but this composition exposes no checkpoint write,
 * delete, export, or executable-resume operation.
 */
export async function createLocalGuiHostResources(
  options: LocalGuiHostResourceOptions,
): Promise<LocalGuiHostResources> {
  const grantStore = await ProjectGrantStore.create(
    options.storageDirectory,
  );
  let replayCatalog: HostCheckpointReplayCatalog | undefined;
  try {
    replayCatalog = await HostCheckpointReplayCatalog.open(
      join(options.storageDirectory, CHECKPOINT_STORAGE_DIRECTORY),
    );
    const host = new LocalGuiCoreHost({
      grantStore,
      directoryPicker: options.directoryPicker,
      checkpointReplayCatalog: replayCatalog,
    });
    const inspector = new LocalWorkspaceInspector(grantStore);
    let closePromise: Promise<void> | undefined;
    return {
      host,
      inspector,
      close: () => {
        closePromise ??= closeResources(host, grantStore);
        return closePromise;
      },
    };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    await replayCatalog?.close().catch((cleanupError: unknown) => {
      cleanupErrors.push(cleanupError);
    });
    await grantStore.close().catch((cleanupError: unknown) => {
      cleanupErrors.push(cleanupError);
    });
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        "Local GUI Host resource initialization and cleanup failed.",
      );
    }
    throw error;
  }
}

async function closeResources(
  host: LocalGuiCoreHost,
  grantStore: ProjectGrantStore,
): Promise<void> {
  let firstError: unknown;
  try {
    await host.close();
  } catch (error) {
    firstError = error;
  }
  try {
    await grantStore.close();
  } catch (error) {
    firstError ??= error;
  }
  if (firstError !== undefined) {
    throw firstError;
  }
}
