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

/**
 * The standalone interactive host exposes only capabilities whose low-level
 * safety contracts are already implemented and tested.
 */
export function createInteractiveCodingToolRegistry(): ToolRegistry {
  return new ToolRegistry([
    listFilesTool,
    readFileTool,
    searchCodeTool,
    createRunCommandTool(),
    createApplyPatchTool(),
    createSearchReplaceTool(),
    createWriteFileTool(),
  ]);
}
