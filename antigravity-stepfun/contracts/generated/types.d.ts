// Generated from contracts/schema/*.json. Do not edit by hand.
export type ContractVersion = "1.3.0";
export type SchemaVersion = "1";
export type ProtocolVersion = "2024-11-05" | "2025-03-26" | "2025-06-18";
export type DefaultProtocolVersion = "2025-06-18";
export type ToolName = "stepfun_delegate" | "stepfun_status";
export type ToolStatus = "ok" | "degraded" | "error";
export type Profile = "read-only" | "workspace-write" | "full";
export type ApprovalMode = "deny" | "allow";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type EffortLevel = ThinkingLevel;
export type ErrorCode =
  | "INVALID_ARGUMENT"
  | "CONFIG_ERROR"
  | "PATH_NOT_ALLOWED"
  | "CLI_NOT_FOUND"
  | "CLI_START_FAILED"
  | "CLI_EXIT_NONZERO"
  | "TIMEOUT"
  | "CANCELLED"
  | "OUTPUT_LIMIT_EXCEEDED"
  | "PROTOCOL_PARSE_ERROR"
  | "AUTH_REQUIRED"
  | "AUTH_CHECK_FAILED"
  | "INTERNAL_ERROR";

export interface DelegateInput {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: EffortLevel;
  thinking?: ThinkingLevel;
  profile?: Profile;
  approvalMode?: ApprovalMode;
  timeoutMs?: number;
}

export type StatusInput = Record<string, never>;
export type ToolInput<T extends ToolName> = T extends "stepfun_delegate" ? DelegateInput : StatusInput;

export interface DelegateResult {
  text: string;
}

export interface StatusResult {
  authenticated?: boolean;
  loggedIn?: boolean;
  isAuthenticated?: boolean;
  provider?: string;
  authType?: string;
  status?: string;
  allowedModels?: string[];
  defaultModel?: string;
  defaultEffort?: EffortLevel;
}

export interface ResultMeta {
  durationMs: number;
  attempts: number;
  exitCode: number | null;
  truncated: boolean;
  degradedReason: "stderr_truncated" | null;
}

export interface ToolError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface ToolResult<T extends ToolName = ToolName> {
  schemaVersion: SchemaVersion;
  tool: T;
  requestId: string;
  status: ToolStatus;
  result: (T extends "stepfun_delegate" ? DelegateResult : StatusResult) | null;
  error: ToolError | null;
  meta: ResultMeta;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolResult<T extends ToolName = ToolName> {
  content: [McpTextContent];
  structuredContent: ToolResult<T>;
  isError: boolean;
}

export interface ProtocolContract {
  jsonrpc: "2.0";
  transport: "stdio";
  framing: "newline-delimited-json";
  protocolVersions: [ProtocolVersion, ProtocolVersion, ProtocolVersion];
  defaultProtocolVersion: DefaultProtocolVersion;
  serverInfo: { name: "antigravity-stepfun"; version: string };
  capabilities: { tools: { listChanged: false } };
}
