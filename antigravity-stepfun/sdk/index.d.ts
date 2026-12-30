import type { URL } from "node:url";
import type {
  DelegateInput,
  ProtocolVersion,
  ToolDefinition,
  ToolInput,
  ToolName,
  ToolResult
} from "../contracts/index.js";

export type {
  ApprovalMode,
  ContractVersion,
  DelegateInput,
  DelegateResult,
  DefaultProtocolVersion,
  EffortLevel,
  ErrorCode,
  McpTextContent,
  McpToolResult,
  Profile,
  ProtocolContract,
  ProtocolVersion,
  ResultMeta,
  SchemaVersion,
  StatusInput,
  StatusResult,
  ThinkingLevel,
  ToolError,
  ToolInput,
  ToolName,
  ToolResult,
  ToolStatus
} from "../contracts/index.js";

export type SDKErrorCode =
  | "CLIENT_CLOSED"
  | "TRANSPORT_ERROR"
  | "TRANSPORT_CLOSED"
  | "PROTOCOL_ERROR"
  | "INVALID_RESPONSE"
  | "DUPLICATE_REQUEST_ID";

export const SDK_ERROR_CODES: readonly [
  "CLIENT_CLOSED",
  "TRANSPORT_ERROR",
  "TRANSPORT_CLOSED",
  "PROTOCOL_ERROR",
  "INVALID_RESPONSE",
  "DUPLICATE_REQUEST_ID"
];

export interface McpClientErrorOptions {
  cause?: unknown;
  requestId?: string;
  details?: unknown;
}

export class McpClientError extends Error {
  readonly code: SDKErrorCode;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(code: SDKErrorCode, message: string, options?: McpClientErrorOptions);
}

export interface RequestOptions {
  timeoutMs?: number;
}

export interface ConnectOptions {
  serverEntry?: string | URL;
  cwd?: string;
  env?: Record<string, string | undefined>;
  inheritEnv?: boolean;
  protocolVersion?: ProtocolVersion;
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
}

export class PendingCall<T> implements PromiseLike<T> {
  private constructor();

  readonly requestId: string;
  readonly promise: Promise<T>;

  cancel(reason?: string): boolean;
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null
  ): Promise<T | TResult>;
  finally(onfinally?: (() => void) | null): Promise<T>;
}

export class McpClient {
  constructor(options?: ConnectOptions);

  initialize(): Promise<this>;
  listTools(options?: RequestOptions): PendingCall<ToolDefinition[]>;
  callTool<T extends ToolName>(
    name: T,
    args?: ToolInput<T>,
    options?: RequestOptions
  ): PendingCall<ToolResult<T>>;
  delegate(input: DelegateInput, options?: RequestOptions): PendingCall<ToolResult<"stepfun_delegate">>;
  status(options?: RequestOptions): PendingCall<ToolResult<"stepfun_status">>;
  cancel(requestId: string | number, reason?: string): boolean;
  close(): Promise<void>;
}

export function connect(options?: ConnectOptions): Promise<McpClient>;
