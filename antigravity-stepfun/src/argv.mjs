import { THINKING_LEVELS, PROFILE_TOOLS } from "./contract.mjs";
import { ServiceError } from "./errors.mjs";

export function resolveModelThinking(model, thinking, defaultThinking, source = "argument") {
  const separator = model?.lastIndexOf(":") ?? -1;
  const suffix = separator < 0 ? undefined : model.slice(separator + 1);
  const hasSuffix = THINKING_LEVELS.includes(suffix);
  if (hasSuffix && model.slice(0, separator).trim() === "") {
    throw new ServiceError(source === "config" ? "CONFIG_ERROR" : "INVALID_ARGUMENT", "A thinking suffix requires a non-blank model name.");
  }
  if (thinking !== undefined) return { model: hasSuffix ? model.slice(0, separator) : model, thinking };
  return hasSuffix ? { model, thinking: undefined } : { model, thinking: defaultThinking };
}

export function delegateArgv(input) {
  const { prompt, cwd, model, thinking, profile = "read-only", approvalMode = "deny" } = input;
  const argv = [
    "-p", "--provider", "step",
    "--mode", "json",
    "--approval-mode", "confirm",
    "--non-interactive-approval", approvalMode,
    "--non-interactive-denial", "terminate",
    "--tools", PROFILE_TOOLS[profile],
    "--no-session",
    "--cwd", cwd
  ];
  if (model !== undefined) argv.push("--model", model);
  if (thinking !== undefined) argv.push("--thinking", thinking);
  argv.push("--", prompt);
  return argv;
}

export function statusArgv() {
  return ["auth", "check", "--provider", "step", "--json", "--no-refresh"];
}
