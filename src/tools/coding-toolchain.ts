import { createApplyPatchTool } from "./apply-patch-tool.js";
import {
  createSearchReplaceTool,
  createWriteFileTool,
} from "./controlled-edit-tools.js";
import {
  listFilesTool,
  readFileTool,
  searchCodeTool,
} from "./filesystem-tools.js";
import { createInspectWorkspaceChangesTool } from "./workspace-changes-tool.js";
import { createRunCommandTool } from "./shell-tool.js";
import { ToolRegistry } from "./tool-registry.js";
import { createRunVerificationTool } from "./verification-tool.js";
import type { VerificationCoordinator } from "../verification/coordinator.js";
import type { ProjectContextProvider } from "../context/project-context.js";

/**
 * The standalone interactive host exposes only capabilities whose low-level
 * safety contracts are already implemented and tested.
 */
export function createInteractiveCodingToolRegistry(options: {
  verificationCoordinator?: VerificationCoordinator;
  projectContext?: Pick<ProjectContextProvider, "snapshot">;
} = {}): ToolRegistry {
  return new ToolRegistry([
    listFilesTool,
    readFileTool,
    searchCodeTool,
    createInspectWorkspaceChangesTool(() => options.projectContext?.snapshot()),
    createRunCommandTool(),
    createApplyPatchTool(),
    createSearchReplaceTool(),
    createWriteFileTool(),
    ...(options.verificationCoordinator
      ? [createRunVerificationTool(options.verificationCoordinator)]
      : []),
  ]);
}
