export {
  CONTRACT_VERSION,
  DEFAULT_PROTOCOL_VERSION,
  EFFORT_LEVELS,
  ERROR_CODES,
  PROTOCOL,
  PROTOCOL_VERSIONS,
  SCHEMA_VERSION,
  THINKING_LEVELS,
  TOOL_INPUT_SCHEMAS,
  TOOL_NAMES,
  TOOLS
} from "../contracts/index.mjs";

export const PROFILE_TOOLS = Object.freeze({
  "read-only": "read,grep,find,ls",
  "workspace-write": "read,grep,find,ls,edit,write",
  full: "read,grep,find,ls,edit,write,bash,powershell"
});

export const STATUS_BOOLEAN_FIELDS = Object.freeze(["authenticated", "loggedIn", "isAuthenticated"]);
export const STATUS_STRING_FIELDS = Object.freeze(["provider", "authType", "status"]);
