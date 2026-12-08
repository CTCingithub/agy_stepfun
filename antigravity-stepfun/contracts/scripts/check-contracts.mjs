import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONTRACT_VERSION,
  DEFAULT_PROTOCOL_VERSION,
  ERROR_CODES,
  PROTOCOL,
  PROTOCOL_VERSIONS,
  SCHEMA_VERSION,
  THINKING_LEVELS,
  TOOL_INPUT_SCHEMAS,
  TOOL_NAMES,
  TOOLS,
  deepEqual,
  validateManifest,
  validateProtocol,
  validateTools
} from "../index.mjs";
import { loadSchema } from "../validator.mjs";

const schemaNames = [
  "manifest.schema.json",
  "tool-inputs.schema.json",
  "tools.schema.json",
  "result.schema.json",
  "error.schema.json",
  "delegate-result.schema.json",
  "status-result.schema.json",
  "mcp-tool-result.schema.json",
  "protocol.schema.json"
];
for (const name of schemaNames) loadSchema(name);

const manifest = {
  schemaVersion: SCHEMA_VERSION,
  contractVersion: CONTRACT_VERSION,
  protocolVersions: [...PROTOCOL_VERSIONS],
  defaultProtocolVersion: DEFAULT_PROTOCOL_VERSION,
  errorCodes: [...ERROR_CODES],
  toolNames: [...TOOL_NAMES]
};
assert.ok(validateManifest(manifest), "runtime constants must satisfy manifest.schema.json");
assert.ok(validateTools(TOOLS), "runtime tool definitions must satisfy tools.schema.json");
assert.ok(validateProtocol(PROTOCOL), "runtime protocol constants must satisfy protocol.schema.json");

const inputSchemas = loadSchema("tool-inputs.schema.json");
assert.ok(deepEqual(TOOL_INPUT_SCHEMAS, {
  stepfun_delegate: inputSchemas.properties.stepfun_delegate,
  stepfun_status: inputSchemas.properties.stepfun_status
}), "runtime input schemas must match schema/tool-inputs.schema.json");
assert.deepEqual(TOOLS.map((tool) => tool.name), [...TOOL_NAMES], "tool order must be stable");

const generated = readFileSync(new URL("../generated/types.d.ts", import.meta.url), "utf8");
assert.match(generated, /Do not edit by hand/);
assert.deepEqual(
  [...generated.matchAll(/^  \| "([A-Z_]+)";?$/gm)].map((match) => match[1]),
  [...ERROR_CODES],
  "generated ErrorCode union must match the canonical error-code order"
);
assert.deepEqual(
  generated.match(/^export type ToolName = "([a-z_]+)" \| "([a-z_]+)";$/m)?.slice(1),
  [...TOOL_NAMES],
  "generated ToolName union must match the canonical tool order"
);
for (const version of PROTOCOL_VERSIONS) assert.ok(generated.includes(`"${version}"`));
assert.match(generated, /^export type ContractVersion = "1\.3\.0";$/m);
assert.deepEqual(
  generated.match(/^export type ThinkingLevel = (.+);$/m)?.[1].split(" | ").map((level) => JSON.parse(level)),
  [...THINKING_LEVELS],
  "generated ThinkingLevel union must match the canonical order"
);
assert.equal(Object.hasOwn(TOOL_INPUT_SCHEMAS.stepfun_delegate.properties.thinking, "default"), false);
assert.equal(Object.hasOwn(TOOL_INPUT_SCHEMAS.stepfun_delegate.properties.effort, "default"), false);

console.log(`Contracts OK: ${schemaNames.length} schemas, ${TOOLS.length} tools, ${ERROR_CODES.length} error codes, generated types synchronized.`);
