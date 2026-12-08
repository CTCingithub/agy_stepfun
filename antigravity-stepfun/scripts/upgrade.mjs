#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { parseCliArgs, runPluginAction, usageText } from "./manage-plugin.mjs";

export function upgradeUsageText() {
  return `Usage:
  node scripts/upgrade.mjs [options]

Upgrades the installed antigravity-stepfun plugin while preserving existing MCP/hook settings.
When run from an installed plugin directory (e.g. ~/.gemini/config/plugins/antigravity-stepfun),
it automatically reads .install-meta.json to locate the source directory, or you can pass --source <dir>.

${usageText().split("\n").slice(usageText().split("\n").indexOf("Options:")).join("\n")}`;
}

export function parseUpgradeArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    return { help: true, options: {} };
  }
  const hasAction = argv.length > 0 && !argv[0].startsWith("-");
  if (hasAction && argv[0] !== "upgrade" && argv[0] !== "update") {
    throw new Error(`upgrade.mjs only supports upgrading (got "${argv[0]}"). Use scripts/manage-plugin.mjs for other actions.`);
  }
  const forwarded = hasAction ? ["upgrade", ...argv.slice(1)] : ["upgrade", ...argv];
  return parseCliArgs(forwarded);
}

const invokedDirectly = import.meta.main ?? (process.argv[1]
  && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url);
if (invokedDirectly) {
  try {
    const parsed = parseUpgradeArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(upgradeUsageText());
    } else {
      const summary = await runPluginAction("upgrade", parsed.options);
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = 1;
  }
}
