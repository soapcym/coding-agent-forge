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
import { createRunCommandTool } from "./shell-tool.js";
import { ToolRegistry } from "./tool-registry.js";
import { createRunVerificationTool } from "./verification-tool.js";
import type { VerificationCoordinator } from "../verification/coordinator.js";

/**
 * The standalone interactive host exposes only capabilities whose low-level
 * safety contracts are already implemented and tested.
 */
export function createInteractiveCodingToolRegistry(options: {
  verificationCoordinator?: VerificationCoordinator;
} = {}): ToolRegistry {
  return new ToolRegistry([
    listFilesTool,
    readFileTool,
    searchCodeTool,
    createRunCommandTool(),
    createApplyPatchTool(),
    createSearchReplaceTool(),
    createWriteFileTool(),
    ...(options.verificationCoordinator
      ? [createRunVerificationTool(options.verificationCoordinator)]
      : []),
  ]);
}
