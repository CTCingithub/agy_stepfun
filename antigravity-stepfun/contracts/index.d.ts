import type {
  ContractVersion,
  DelegateInput,
  DefaultProtocolVersion,
  EffortLevel,
  ErrorCode,
  McpToolResult,
  Profile,
  ProtocolContract,
  ProtocolVersion,
  SchemaVersion,
  StatusInput,
  StatusResult,
  ThinkingLevel,
  ToolInput,
  ToolName,
  ToolResult
} from "./generated/types.js";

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
} from "./generated/types.js";

export const CONTRACT_VERSION: ContractVersion;
export const SCHEMA_VERSION: SchemaVersion;
export const PROTOCOL_VERSIONS: readonly [ProtocolVersion, ProtocolVersion, ProtocolVersion];
export const DEFAULT_PROTOCOL_VERSION: DefaultProtocolVersion;
export const ERROR_CODES: readonly ErrorCode[];
export const TOOL_NAMES: readonly [ToolName, ToolName];
export const THINKING_LEVELS: readonly ThinkingLevel[];
export const EFFORT_LEVELS: readonly EffortLevel[];
export const PROTOCOL: ProtocolContract;

export interface DelegateInputSchema {
  type: "object";
  additionalProperties: false;
  required: ["prompt", "cwd"];
  properties: {
    prompt: { type: "string"; minLength: 1; maxLength: 32000; pattern: string; description: string };
    cwd: { type: "string"; minLength: 1; description: string };
    model: { type: "string"; minLength: 1; pattern: string; description: string };
    effort: { type: "string"; enum: readonly EffortLevel[]; description: string };
    thinking: { type: "string"; enum: readonly ThinkingLevel[]; description: string };
    profile: { type: "string"; enum: readonly Profile[]; default: Profile };
    approvalMode: { type: "string"; enum: readonly ["deny", "allow"]; default: "deny" };
    timeoutMs: { type: "integer"; minimum: 1000; maximum: 600000; default: 120000 };
  };
  allOf: readonly [{
    if: { properties: { profile: { const: "full" } }; required: ["profile"] };
    then: { properties: { approvalMode: { const: "allow" } }; required: ["approvalMode"] };
  }];
}

export interface StatusInputSchema {
  type: "object";
  additionalProperties: false;
  properties: Record<string, never>;
}

export type ToolInputSchema = DelegateInputSchema | StatusInputSchema;
export interface ToolDefinition<T extends ToolName = ToolName> {
  name: T;
  description: string;
  inputSchema: ToolInputSchema;
}

export const TOOL_INPUT_SCHEMAS: {
  readonly stepfun_delegate: DelegateInputSchema;
  readonly stepfun_status: StatusInputSchema;
};
export const TOOLS: readonly [ToolDefinition<"stepfun_delegate">, ToolDefinition<"stepfun_status">];

export function validateManifest(value: unknown): boolean;
export function validateProtocol(value: unknown): value is ProtocolContract;
export function validateTools(value: unknown): boolean;
export function validateToolInput<T extends ToolName>(tool: T, value: unknown): value is ToolInput<T>;
export function validateResult<T extends ToolName = ToolName>(value: unknown): value is ToolResult<T>;
export function validateMcpToolResult<T extends ToolName = ToolName>(value: unknown): value is McpToolResult<T>;
export function deepEqual(left: unknown, right: unknown): boolean;
