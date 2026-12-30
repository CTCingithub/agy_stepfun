import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

function element() {
  return {
    value: "",
    children: [],
    listeners: {},
    style: {},
    set innerHTML(_value) { this.children = []; this.value = ""; },
    appendChild(child) {
      this.children.push(child);
      if (this.children.length === 1 && child.value) this.value = child.value;
    },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    setAttribute() {},
    querySelector() { return this.children.find((child) => child.value === this.value); }
  };
}

test("settings UI retains a non-first default model through refresh and unrelated saves", async () => {
  const html = await readFile(new URL("../sidecars/stepfun_settings/ui.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const settings = { STEPFUN_ALLOWED_MODELS: "model-a,model-b", STEPFUN_DEFAULT_MODEL: "model-b" };
  const saves = [];
  const context = vm.createContext({
    window: { location: { search: "" }, addEventListener() {} },
    document: {
      documentElement: { style: {}, dataset: {} },
      createElement: element,
      getElementById: byId,
      querySelectorAll: () => []
    },
    CSS: { escape: (value) => value },
    URLSearchParams,
    Headers,
    fetch: async (url, options) => {
      if (options.method === "POST") saves.push(JSON.parse(options.body));
      return { ok: true, json: async () => url === "/api/status" ? { ok: true } : { settings } };
    }
  });
  const run = (code) => vm.runInContext(code, context);
  await run(script);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("defaultModelSelect").value, "model-b");

  settings.STEPFUN_DEFAULT_MODEL = "model-a";
  await run("loadSettings()");
  assert.equal(byId("defaultModelSelect").value, "model-a");
  settings.STEPFUN_DEFAULT_MODEL = "model-b";
  await run("loadSettings()");
  await run('els.defaultEffort.value = "high"; els.form.listeners.submit({ preventDefault() {} })');
  assert.equal(saves[0].STEPFUN_DEFAULT_MODEL, "model-b");
  assert.equal(saves[0].STEPFUN_DEFAULT_EFFORT, "high");

  await run('applyState({ settings: { STEPFUN_ALLOWED_MODELS: "model-a,model-b", STEPFUN_DEFAULT_MODEL: "model-b:high" } })');
  await run('els.modelChips.children[1].children[1].listeners.click()');
  assert.equal(saves[1].STEPFUN_ALLOWED_MODELS, "model-a");
  assert.equal(saves[1].STEPFUN_DEFAULT_MODEL, "model-a");
});
