import { join } from "node:path";

import { SessionApprovalManager } from "../approval/session-grants.js";
import {
  ContextResumeCore,
} from "../context-resume/context-resume-core.js";
import {
  FileSharedSettingsStore,
} from "../context-resume/shared-settings.js";
import {
  FileSessionCheckpointStore,
} from "../persistence/file-session-checkpoint-store.js";
import { readOnlyFilesystemTools } from "../tools/filesystem-tools.js";
import { AgentSession } from "../session/agent-session.js";
import {
  HostCheckpointReplayCatalog,
  HostCheckpointReplayCatalogError,
} from "./checkpoint-replay-catalog.js";
import type { TrustedDirectoryPicker } from "./directory-picker-contract.js";
import {
  LocalSecureExportHost,
  type TrustedExportFilePicker,
} from "./local-export.js";
import {
  LocalGuiCoreHost,
  createDefaultOfflineAgent,
  createGrantValidatedTools,
} from "./local-core-host.js";
import { ProjectGrantStore } from "./project-grants.js";
import { LocalWorkspaceInspector } from "./workspace-inspector.js";
import {
  DesktopLiveProviderUnavailableError,
  DesktopModelProvider,
  type DesktopModelProviderOptions,
} from "./desktop-model-provider.js";
import { GuiHostError } from "./local-core-host.js";
import { FileThreadStore } from "../thread/file-thread-store.js";

const CHECKPOINT_STORAGE_DIRECTORY = "session-checkpoints";
const SHARED_SETTINGS_DIRECTORY = "shared-settings";
const THREAD_STORAGE_DIRECTORY = "persistent-threads";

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
  /**
   * Optional trusted/native export picker. When absent, the local export
   * product route remains fail-closed and unavailable.
   */
  exportFilePicker?: TrustedExportFilePicker;
  /** Trusted startup selection. Production entrypoints supply DeepSeek live. */
  provider?: DesktopModelProviderOptions;
}

/**
 * Compose the default local GUI Host resources without opening a socket.
 *
 * Project grants retain their existing storage root. One Host-owned checkpoint
 * store is shared by the read-only replay projection and Context/Resume Core;
 * shared settings use another fixed private child. Renderer requests never
 * supply or receive either path.
 */
export async function createLocalGuiHostResources(
  options: LocalGuiHostResourceOptions,
): Promise<LocalGuiHostResources> {
  const provider = await DesktopModelProvider.create(
    options.provider ?? { mode: "offline_fake" },
  );
  const grantStore = await ProjectGrantStore.create(
    options.storageDirectory,
  );
  let checkpointStore: FileSessionCheckpointStore | undefined;
  let settingsStore: FileSharedSettingsStore | undefined;
  let replayCatalog: HostCheckpointReplayCatalog | undefined;
  let contextCore: ContextResumeCore | undefined;
  let localExportHost: LocalSecureExportHost | undefined;
  let threadStore: FileThreadStore | undefined;
  let host: LocalGuiCoreHost | undefined;
  try {
    try {
      checkpointStore = await FileSessionCheckpointStore.open(
        join(options.storageDirectory, CHECKPOINT_STORAGE_DIRECTORY),
      );
    } catch {
      throw new HostCheckpointReplayCatalogError(
        "STORE_UNAVAILABLE",
        "The Host checkpoint store is unavailable.",
      );
    }
    settingsStore = await FileSharedSettingsStore.open(
      join(options.storageDirectory, SHARED_SETTINGS_DIRECTORY),
    );
    threadStore = await FileThreadStore.open(
      join(options.storageDirectory, THREAD_STORAGE_DIRECTORY),
    );
    replayCatalog = HostCheckpointReplayCatalog.fromStore(
      checkpointStore,
    );

    const resumeApprovals = new Map<
      string,
      SessionApprovalManager
    >();
    contextCore = new ContextResumeCore({
      checkpointStore,
      settingsStore,
      revalidateCurrentWorkspaceGrant: async ({
        projectId,
        grantId,
      }) => {
        await grantStore.resolve(projectId, grantId);
      },
      createAgent: async (input) => {
        const project = await grantStore.resolve(
          input.projectId,
          input.grantId,
        );
        return createDefaultOfflineAgent(
          project.canonicalPath,
          createGrantValidatedTools(
            readOnlyFilesystemTools,
            input.validateCurrentWorkspaceGrant,
          ),
        );
      },
      createFreshApprovalSession: (sessionId) => {
        const approvals = new SessionApprovalManager({ sessionId });
        resumeApprovals.set(sessionId, approvals);
        return {
          approvalCallback: approvals.callback,
          approvalAuthorizationValidator:
            approvals.validateAuthorization,
          close: () => {
            approvals.close("session_closed");
            if (resumeApprovals.get(sessionId) === approvals) {
              resumeApprovals.delete(sessionId);
            }
          },
        };
      },
      onResumeSessionAttached: (input) => {
        const approvals = resumeApprovals.get(input.session.id);
        if (!approvals || host === undefined) {
          throw new Error(
            "The trusted resumed-session projection is unavailable.",
          );
        }
        host.registerCoreResumedSession({
          ...input,
          approvals,
        });
      },
    });
    if (options.exportFilePicker !== undefined) {
      localExportHost = new LocalSecureExportHost({
        filePicker: options.exportFilePicker,
        authority: {
          isCurrent: (binding) =>
            host?.isCurrentLocalExportBinding(binding) ?? false,
        },
      });
    }
    host = new LocalGuiCoreHost({
      grantStore,
      directoryPicker: options.directoryPicker,
      checkpointReplayCatalog: replayCatalog,
      contextResumeCore: contextCore,
      ...(localExportHost ? { localExportHost } : {}),
      threadStore,
      threadSummarizer: provider.createThreadSummarizer(),
      providerStatus: () => provider.status(),
      sessionFactory: (canonicalWorkspace, sessionOptions) => {
        try {
          return {
            session: new AgentSession(
              provider.createAgent(
                canonicalWorkspace,
                sessionOptions.readOnlyTools,
              ),
              sessionOptions,
            ),
            providerMode: provider.status().mode,
          };
        } catch (error) {
          if (error instanceof DesktopLiveProviderUnavailableError) {
            const displayName =
              error.mode === "deepseek_live"
                ? "DeepSeek V4 Flash"
                : "MiniMax";
            throw new GuiHostError(
              "LIVE_PROVIDER_UNAVAILABLE",
              `${displayName} configuration is unavailable or invalid. Check the Host-side .env file.`,
            );
          }
          throw error;
        }
      },
    });
    const inspector = new LocalWorkspaceInspector(grantStore);
    let closePromise: Promise<void> | undefined;
    return {
      host,
      inspector,
      close: () => {
        closePromise ??= closeResources(
          host!,
          settingsStore!,
          checkpointStore!,
          threadStore!,
          grantStore,
        );
        return closePromise;
      },
    };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    await host?.close().catch((cleanupError: unknown) => {
      cleanupErrors.push(cleanupError);
    });
    if (host === undefined) {
      await localExportHost?.close().catch(
        (cleanupError: unknown) => {
          cleanupErrors.push(cleanupError);
        },
      );
      await contextCore?.close().catch((cleanupError: unknown) => {
        cleanupErrors.push(cleanupError);
      });
      await replayCatalog?.close().catch((cleanupError: unknown) => {
        cleanupErrors.push(cleanupError);
      });
    }
    await settingsStore?.close().catch((cleanupError: unknown) => {
      cleanupErrors.push(cleanupError);
    });
    await checkpointStore?.close().catch((cleanupError: unknown) => {
      cleanupErrors.push(cleanupError);
    });
    await threadStore?.close().catch((cleanupError: unknown) => {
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
  settingsStore: FileSharedSettingsStore,
  checkpointStore: FileSessionCheckpointStore,
  threadStore: FileThreadStore,
  grantStore: ProjectGrantStore,
): Promise<void> {
  const errors: unknown[] = [];
  try {
    await host.close();
  } catch (error) {
    errors.push(error);
  }
  try {
    await settingsStore.close();
  } catch (error) {
    errors.push(error);
  }
  try {
    await checkpointStore.close();
  } catch (error) {
    errors.push(error);
  }
  try {
    await threadStore.close();
  } catch (error) {
    errors.push(error);
  }
  try {
    await grantStore.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      "Local GUI Host resources did not all close cleanly.",
    );
  }
}
