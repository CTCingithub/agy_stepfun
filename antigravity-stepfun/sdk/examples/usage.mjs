import { fileURLToPath } from "node:url";
import { connect } from "../index.mjs";

const serverEntry = fileURLToPath(new URL("../test/fixtures/fake-server.mjs", import.meta.url));
const client = await connect({
  serverEntry,
  inheritEnv: false,
  env: { FAKE_SCENARIO: "normal" }
});

try {
  const toolsCall = client.listTools();
  const tools = await toolsCall;

  const status = await client.status();
  const delegated = await client.delegate({
    prompt: "Return a deterministic fake response.",
    cwd: process.cwd(),
    model: "example-model",
    effort: "off",
    profile: "read-only",
    approvalMode: "deny",
    timeoutMs: 1_000
  });

  const pending = client.delegate({
    prompt: "slow",
    cwd: process.cwd(),
    profile: "read-only",
    approvalMode: "deny"
  });
  pending.cancel("example cancellation");
  const cancelled = await pending.promise;

  console.log(JSON.stringify({
    initialize: "ok",
    listToolsRequestId: toolsCall.requestId,
    tools: tools.map((tool) => tool.name),
    status,
    delegated,
    cancelled
  }, null, 2));
} finally {
  await client.close();
}
