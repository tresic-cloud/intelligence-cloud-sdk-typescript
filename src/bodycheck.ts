import { InvalidRequestError } from "./errors.js";
import type { BodyRule, ValueRule } from "./spec-types.js";

const typeOk = (t: string, v: unknown): boolean => {
  switch (t) {
    case "string":
      return typeof v === "string";
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "boolean":
      return typeof v === "boolean";
    case "array":
      return Array.isArray(v);
    case "object":
      return v !== null && typeof v === "object" && !Array.isArray(v);
    default:
      return true;
  }
};

function problem(rule: ValueRule | undefined, value: unknown, items = false): string | null {
  if (!rule) return null;
  const types = rule.type === undefined ? [] : typeof rule.type === "string" ? [rule.type] : [...rule.type];
  if (value === null) return !types.length || types.includes("null") ? null : "must not be null";
  if (types.length && !types.some((t) => t !== "null" && typeOk(t, value))) return `must be ${types.filter((t) => t !== "null").join(" or ")}`;
  // enums are not checked here: the spec lists one connector type today, and a new phone platform must work
  // without a new SDK release (`connectors.listConnectorTypes()` is the list that counts). The API checks them.
  if (items && Array.isArray(value) && rule.items) {
    for (const v of value) {
      const p = problem(rule.items, v);
      if (p) return `an item ${p}`;
    }
  }
  return null;
}

/** Refuses, before any request, a top-level body field whose JSON type is not the one the spec states. */
export function checkBody(operationId: string, rule: BodyRule | null, body: unknown): void {
  if (!rule || body === undefined || body === null) return;
  if (typeof body !== "object" || Array.isArray(body)) throw new InvalidRequestError(`${operationId}: the body must be an object`);
  for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
    if (value === undefined) continue; // left out when serialised
    const p = problem(rule.properties[name], value, true);
    if (p) throw new InvalidRequestError(`${operationId}: ${name} ${p}`);
  }
}
