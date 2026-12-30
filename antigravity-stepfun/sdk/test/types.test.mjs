import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const manifest = JSON.parse(read("package.json"));

function typeExports(source, specifier) {
  const blocks = source.matchAll(/export\s+type\s*\{([^}]+)\}\s*from\s*"([^"]+)";/g);
  for (const [, names, from] of blocks) {
    if (from === specifier) return names.split(",").map((name) => name.trim());
  }
  assert.fail(`Missing type re-exports from ${specifier}`);
}

test("package root re-exports the canonical effort, delegate input and status result types", () => {
  assert.equal(manifest.types, "./sdk/index.d.ts");
  assert.equal(manifest.exports["."].types, manifest.types);
  assert.equal(manifest.exports["./contracts"].types, "./contracts/index.d.ts");

  const sdk = typeExports(read(manifest.exports["."].types), "../contracts/index.js");
  const contracts = typeExports(read(manifest.exports["./contracts"].types), "./generated/types.js");
  const canonical = read("contracts/generated/types.d.ts");
  for (const [name, kind] of Object.entries({
    EffortLevel: "type", DelegateInput: "interface", StatusResult: "interface"
  })) {
    assert.ok(sdk.includes(name), `SDK root must re-export ${name}`);
    assert.ok(contracts.includes(name), `Contracts must re-export ${name}`);
    assert.match(canonical, new RegExp(`^export ${kind} ${name}\\b`, "m"));
  }
  assert.match(canonical, /^export type EffortLevel = ThinkingLevel;$/m);
  assert.match(canonical, /^  effort\?: EffortLevel;$/m);
  assert.match(canonical, /^  defaultEffort\?: EffortLevel;$/m);
});
