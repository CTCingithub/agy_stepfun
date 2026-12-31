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
  let hotReloaded = true;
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
      return { ok: true, json: async () => url === "/api/status" ? { ok: true } : { settings, hotReloaded } };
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
  assert.match(byId("banner").textContent, /saved and active/);

  await run('applyState({ settings: { STEPFUN_ALLOWED_MODELS: "model-a,model-b", STEPFUN_DEFAULT_MODEL: "model-b:high" } })');
  await run('els.modelChips.children[1].children[1].listeners.click()');
  assert.equal(saves[1].STEPFUN_ALLOWED_MODELS, "model-a");
  assert.equal(saves[1].STEPFUN_DEFAULT_MODEL, "model-a");
  hotReloaded = false;
  await run('els.form.listeners.submit({ preventDefault() {} })');
  assert.match(byId("banner").textContent, /STEPFUN_STATE_DIR/);
  byId("uiLang").value = "zh-CN";
  byId("uiLang").listeners.change();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saves.at(-1).STEPFUN_UI_LANG, "zh-CN");
  assert.match(byId("banner").textContent, /MCP 不会使用这些更改/);

  // Failed defaultModelSelect save rolls back to the previously saved model.
  const origFetch = context.fetch;
  await run('applyState({ settings: { STEPFUN_ALLOWED_MODELS: "model-a,model-b", STEPFUN_DEFAULT_MODEL: "model-a" } })');
  context.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) });
  byId("defaultModelSelect").value = "model-b";
  byId("defaultModelSelect").listeners.change();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("defaultModelSelect").value, "model-a");
  context.fetch = origFetch;
});

test("settings UI prefers injected boot auth token over URL query token", async () => {
  const html = await readFile(new URL("../sidecars/stepfun_settings/ui.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const seenTokens = [];
  const context = vm.createContext({
    window: {
      __SIDECAR_BOOT__: { auth: "server-boot-token" },
      location: { search: "?token=host-proxy-token" },
      addEventListener() {}
    },
    document: {
      documentElement: { style: {}, dataset: {} },
      createElement: element,
      getElementById: byId,
      querySelectorAll: () => []
    },
    CSS: { escape: (value) => value },
    URLSearchParams,
    Headers,
    fetch: async (_url, options) => {
      seenTokens.push(options.headers.get("X-Sidecar-Token"));
      return { ok: true, json: async () => ({ ok: true, settings: {} }) };
    }
  });
  await vm.runInContext(script, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seenTokens.length >= 1);
  assert.ok(seenTokens.every((token) => token === "server-boot-token"));
});
