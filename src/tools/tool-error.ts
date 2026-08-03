export type ToolErrorCode =
  | "INVALID_INPUT"
  | "PATH_NOT_FOUND"
  | "PATH_OUTSIDE_WORKSPACE"
  | "PATH_NOT_DIRECTORY"
  | "PATH_IS_DIRECTORY"
  | "FILE_TOO_LARGE"
  | "BINARY_FILE"
  | "INVALID_TEXT_ENCODING"
  | "INVALID_PATCH"
  | "PATCH_CONFLICT"
  | "PATCH_LIMIT_EXCEEDED"
  | "PROTECTED_PATH"
  | "SYMLINK_NOT_ALLOWED"
  | "UNSUPPORTED_FILE_MODE"
  | "PATCH_WRITE_FAILED"
  | "PATCH_RECOVERY_FAILED"
  | "SEARCH_NOT_FOUND"
  | "SEARCH_AMBIGUOUS"
  | "SEARCH_MATCH_COUNT_MISMATCH"
  | "EDIT_CONFLICT"
  | "EDIT_LIMIT_EXCEEDED"
  | "EDIT_WRITE_FAILED"
  | "EDIT_RECOVERY_FAILED"
  | "COMMAND_DENIED"
  | "COMMAND_TIMEOUT"
  | "COMMAND_CANCELLED"
  | "COMMAND_START_FAILED"
  | "FILESYSTEM_ERROR"
  | "MCP_PROTOCOL_ERROR"
  | "MCP_SCHEMA_ERROR"
  | "MCP_TIMEOUT"
  | "MCP_CANCELLED"
  | "MCP_OUTPUT_BUDGET"
  | "MCP_POLICY_DENIED"
  | "MCP_TRANSPORT_ERROR"
  | "MCP_SERVER_ERROR"
  | "UNKNOWN_TOOL"
  | "TOOL_EXECUTION_ERROR";

export class ToolExecutionError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    options?: ErrorOptions,
    readonly details?: Record<string, unknown>,
  ) {
    super(message, options);
    this.name = "ToolExecutionError";
  }
}
