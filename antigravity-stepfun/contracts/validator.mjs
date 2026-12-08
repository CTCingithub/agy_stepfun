import { readFileSync } from "node:fs";

const cache = new Map();

export function loadSchema(name) {
  if (cache.has(name)) return cache.get(name);
  const schema = JSON.parse(readFileSync(new URL(`./schema/${name}`, import.meta.url), "utf8"));
  cache.set(name, schema);
  return schema;
}

function resolveRef(ref, root) {
  if (!ref.startsWith("#")) {
    const [file, pointer = ""] = ref.split("#");
    root = loadSchema(file);
    return { schema: resolvePointer(`#${pointer}`, root), root };
  }
  return { schema: resolvePointer(ref, root), root };
}

function resolvePointer(pointer, root) {
  if (pointer === "#") return root;
  if (!pointer.startsWith("#/")) throw new Error(`Unsupported schema reference: ${pointer}`);
  return pointer.slice(2).split("/").reduce((value, part) => {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (value === null || value === undefined) throw new Error(`Unresolved schema reference: ${pointer}`);
    return value[key];
  }, root);
}

function isType(value, type) {
  if (type === "null") return value === null;
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function matches(schema, value, root) {
  if (schema === true) return true;
  if (schema === false) return false;
  if (schema.$ref) {
    const resolved = resolveRef(schema.$ref, root);
    return matches(resolved.schema, value, resolved.root);
  }
  if (Object.hasOwn(schema, "const") && JSON.stringify(value) !== JSON.stringify(schema.const)) return false;
  if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) return false;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => isType(value, type))) return false;
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && Array.from(value).length < schema.minLength) return false;
    if (schema.maxLength !== undefined && Array.from(value).length > schema.maxLength) return false;
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) return false;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return false;
    if (schema.maximum !== undefined && value > schema.maximum) return false;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) return false;
    if (schema.prefixItems) {
      for (let index = 0; index < Math.min(value.length, schema.prefixItems.length); index += 1) {
        if (!matches(schema.prefixItems[index], value[index], root)) return false;
      }
    }
    if (schema.items !== undefined) {
      const start = schema.prefixItems?.length ?? 0;
      for (let index = start; index < value.length; index += 1) {
        if (!matches(schema.items, value[index], root)) return false;
      }
    }
  }
  if (isType(value, "object")) {
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        if (!matches(schema.properties[key], item, root)) return false;
      } else if (schema.additionalProperties === false) return false;
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        if (!matches(schema.additionalProperties, item, root)) return false;
      }
    }
  }
  if (schema.allOf?.some((part) => !matches(part, value, root))) return false;
  if (schema.oneOf && schema.oneOf.filter((part) => matches(part, value, root)).length !== 1) return false;
  if (schema.anyOf && !schema.anyOf.some((part) => matches(part, value, root))) return false;
  if (schema.if && matches(schema.if, value, root)) {
    if (schema.then && !matches(schema.then, value, root)) return false;
  } else if (schema.else && !matches(schema.else, value, root)) return false;
  return true;
}

export function validate(schemaName, value) {
  const schema = typeof schemaName === "string" ? loadSchema(schemaName) : schemaName;
  return matches(schema, value, schema);
}
