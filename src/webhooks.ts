import type { components } from "./generated/openapi.js";
import { WEBHOOK_SHAPES } from "./generated/spec.js";
import { InvalidRequestError, PayloadTooLargeError, WebhookPayloadError } from "./errors.js";
import type { Shape } from "./spec-types.js";

/** The After Call `end_of_call_summary` event, as documented. */
export type AfterCallSummaryEvent = components["schemas"]["AfterCallSummaryEvent"];

/** The largest webhook body the parser accepts by default (256 KB). Answer 413 to anything larger. */
export const MAX_EVENT_BYTES = 262_144;

/**
 * An event of a type this SDK does not handle. Answer 2xx and ignore it: new event types can be
 * added at any time.
 */
export interface UnknownEvent {
  readonly kind: "unknown";
  /** The event's `type`, or null when it has none. */
  readonly type: string | null;
  readonly version: string | null;
  /** The parsed body, as received. */
  readonly raw: Record<string, unknown>;
}

/** True for an event of a type this SDK does not handle (answer 2xx and ignore it). */
export function isUnknownEvent(e: AfterCallSummaryEvent | UnknownEvent): e is UnknownEvent {
  return (e as UnknownEvent).kind === "unknown";
}

/**
 * Parse and check an After Call webhook body. Accepts the raw body (string or bytes) or an
 * already-parsed object.
 *
 * - An `end_of_call_summary` event comes back with only the documented fields.
 * - Any other JSON object comes back as an `UnknownEvent` (check with `isUnknownEvent`): answer 2xx
 *   and ignore it.
 * - Throws `PayloadTooLargeError` for a body over `maxBytes` (default 256 KB; answer 413) and
 *   `WebhookPayloadError` for a body that isn't a JSON object or a malformed `end_of_call_summary`
 *   (answer 400).
 *
 * Treat the event as a notification: read the call with `getCall(event.call.id)` before you write
 * anything from it into another system.
 */
export function parseAfterCallEvent(
  body: string | Uint8Array | ArrayBuffer | Record<string, unknown>,
  options: { maxBytes?: number } = {},
): AfterCallSummaryEvent | UnknownEvent {
  const o = loadBody(body, options.maxBytes ?? MAX_EVENT_BYTES);
  if (o.type !== "end_of_call_summary") {
    return {
      kind: "unknown",
      type: typeof o.type === "string" ? o.type : null,
      version: typeof o.version === "string" ? o.version : null,
      raw: o,
    };
  }
  const data = projectEvent(o, WEBHOOK_SHAPES.afterCallSummary) as Record<string, any>;
  // the fields the published event marks required, with their JSON types
  const need = (obj: Record<string, any>, key: string, ok: (v: unknown) => boolean, where: string) => {
    if (!(key in obj)) throw new WebhookPayloadError(`${where}.${key} is missing.`);
    if (!ok(obj[key])) throw new WebhookPayloadError(`${where}.${key} has the wrong type.`);
    return obj[key];
  };
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  const isStr = (v: unknown) => typeof v === "string";
  const call = need(data, "call", isObj, "event") as Record<string, any>;
  need(data, "location", isObj, "event");
  need(call, "call_date", isStr, "call"); // a string that is not a date is accepted: the schema only says string
  need(data, "version", isStr, "event");
  need(data, "is_test", (v) => typeof v === "boolean", "event");
  need(data, "location_id", isStr, "event");
  need(data, "timestamp", isStr, "event");
  const plain = (v: unknown, where: string) => {
    if (typeof v !== "string" || !ID_RE.test(v)) throw new WebhookPayloadError(`${where} is not a plain id (letters, digits, "-" and "_", at most 128).`);
  };
  plain(call.id ?? (need(call, "id", isStr, "call")), "call.id");
  plain(data.location_id, "location_id");
  need(call, "call_type", isStr, "call");
  need(call, "duration_seconds", (v) => typeof v === "number" && Number.isInteger(v), "call");
  return data as AfterCallSummaryEvent;
}

/**
 * Keeps only the keys the published event lists, at every depth. A value whose type does not match its
 * shape (an object where a list is documented) is kept as it came, so a key made of such a value still
 * changes the delivery key and the type check can see it.
 */
function projectEvent(value: unknown, shape: Shape | null | undefined): unknown {
  if (shape === null || shape === undefined || shape === "*" || shape === "v") return value;
  if (value === null || typeof value !== "object") return value;
  if ("a" in shape) return Array.isArray(value) ? value.map((v) => projectEvent(v, shape.a)) : value;
  if (Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, sub] of Object.entries(shape.o)) {
    if (Object.prototype.hasOwnProperty.call(value, k)) out[k] = projectEvent((value as Record<string, unknown>)[k], sub);
  }
  return out;
}

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

const iso = (d: Date) => d.toISOString().replace(/\.000Z$/, "Z");

/** One rule that fired (`alert.rules`, highest priority first). `matched` is empty in a restricted body. */
export interface FirstAlertRule {
  readonly id: string | null;
  readonly name: string | null;
  /** `critical`, `high`, `medium` or `low`. */
  readonly priority: string | null;
  /** The conditions that matched, for example `Sentiment < -40`. */
  readonly matched: string[];
}

/** The person a personal webhook belongs to (`recipient` in the body). A location webhook's events carry none. */
export interface EventRecipient {
  readonly userId: string;
}

/**
 * `"restricted"` for a personal webhook of a company whose email content policy is restricted (no names,
 * numbers or call content), else `"full"`. A value this SDK does not know is passed on as it came.
 */
export type EventContent = "full" | "restricted" | (string & {});

function contentOf(o: Record<string, unknown>): EventContent {
  return typeof o.content === "string" && o.content ? o.content : "full";
}

function recipientOf(o: Record<string, unknown>): EventRecipient | null {
  const r = o.recipient;
  const id = r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>).user_id : undefined;
  return typeof id === "string" && ID_RE.test(id) ? { userId: id } : null;
}

function rulesOf(alert: Record<string, unknown>): FirstAlertRule[] {
  const rules = alert.rules;
  if (!Array.isArray(rules)) return [];
  return rules
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === "object" && !Array.isArray(r))
    .map((r) => ({
      id: firstStr(r.id),
      name: firstStr(r.name),
      priority: firstStr(r.priority),
      matched: Array.isArray(r.matched) ? r.matched.filter((m): m is string => typeof m === "string") : [],
    }));
}

/**
 * True when a First Alert or After Call event is the restricted form (`content: "restricted"`): a personal
 * webhook of a company whose email content policy is restricted. Its names, numbers and call content are
 * left out.
 */
export function isRestricted(event: FirstAlertEvent | AfterCallSummaryEvent): boolean {
  return isFirstAlertEvent(event) ? event.restricted : (event as { content?: unknown }).content === "restricted";
}

/**
 * A First Alert delivery. Take the alert id, answer 2xx, then read the alert with
 * `client.conversations.alert(event.alertId)`. Printing it shows only the alert id and time.
 *
 * The parser needs only an alert id: letters, digits, "-" and "_" (at most 128) under `alert_id`, else
 * `alert.id`, else `id`; the first of these present decides. Rule, location, call and time are read from
 * the shapes seen so far and are null when absent. `raw` is the whole payload as received.
 *
 * The `first_alert_triggered` body also carries every rule that fired, highest priority first (`rules`;
 * `rule` is the first one's name, `alert.rule_name`), the person a personal webhook belongs to
 * (`recipient`; null on a location webhook) and the `content` marker (`"restricted"` or `"full"`). An
 * older body without them reads as no rules, no recipient and `"full"`.
 */
const EVENT_BRAND = Symbol.for("intelligence-cloud.FirstAlertEvent");

/** True for a FirstAlertEvent, also one made by the other build (ESM or CommonJS) of this package. */
export function isFirstAlertEvent(v: unknown): v is FirstAlertEvent {
  return v !== null && typeof v === "object" && (v as Record<symbol, unknown>)[EVENT_BRAND] === true;
}

export class FirstAlertEvent {
  get [EVENT_BRAND](): boolean {
    return true;
  }

  readonly alertId: string;
  readonly rule: string | null;
  readonly locationId: string | null;
  readonly callId: string | null;
  readonly timestamp: Date | null;
  readonly isTest: boolean;
  /** The body as received. */
  declare readonly raw: Record<string, unknown>;
  /** Every rule that fired, highest priority first; empty when the body has none. */
  declare readonly rules: FirstAlertRule[];
  /** The personal webhook's person; null on a location webhook. */
  declare readonly recipient: EventRecipient | null;
  /** `"restricted"` (a personal webhook of a company with a restricted email content policy) or `"full"`. */
  declare readonly content: EventContent;

  constructor(f: {
    alertId: string;
    rule?: string | null;
    locationId?: string | null;
    callId?: string | null;
    timestamp?: Date | null;
    isTest?: boolean;
    raw?: Record<string, unknown>;
    rules?: FirstAlertRule[];
    recipient?: EventRecipient | null;
    content?: EventContent;
  }) {
    this.alertId = f.alertId;
    this.rule = f.rule ?? null;
    this.locationId = f.locationId ?? null;
    this.callId = f.callId ?? null;
    this.timestamp = f.timestamp ?? null;
    this.isTest = f.isTest ?? false;
    Object.defineProperty(this, "raw", { value: f.raw ?? {}, enumerable: false });
    // not enumerable, like raw: printing and JSON show only the alert id and time
    Object.defineProperty(this, "rules", { value: f.rules ?? [], enumerable: false });
    Object.defineProperty(this, "recipient", { value: f.recipient ?? null, enumerable: false });
    Object.defineProperty(this, "content", { value: f.content ?? "full", enumerable: false });
  }

  /** True for the restricted body (`content === "restricted"`). */
  get restricted(): boolean {
    return this.content === "restricted";
  }

  toString(): string {
    return `FirstAlertEvent(alertId='${this.alertId}', timestamp='${this.timestamp ? iso(this.timestamp) : null}')`;
  }
  toJSON(): unknown {
    return { alertId: this.alertId, timestamp: this.timestamp ? iso(this.timestamp) : null };
  }
  [INSPECT](): string {
    return this.toString();
  }
}

/** An id that may go into an app link or a key: letters, digits, "-" and "_", at most 128. */
export const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function firstStr(...values: unknown[]): string | null {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

function plainId(v: string | null): string | null {
  return v !== null && ID_RE.test(v) ? v : null;
}

const wellFormed = (t: string): boolean => {
  const w = t as string & { isWellFormed?: () => boolean };
  if (typeof w.isWellFormed === "function") return w.isWellFormed();
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = t.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
};

/** Refuses a repeated key inside one object: JSON.parse would hide it by keeping the last value. */
const MAX_DEPTH = 64;

function assertNoRepeatedKeys(text: string): void {
  const stack: ({ keys: Set<string>; expectKey: boolean } | "array")[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top && top !== "array" && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) throw new WebhookPayloadError("Body repeats a key inside one object.");
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (stack.length >= MAX_DEPTH) throw new WebhookPayloadError(`Body is nested more than ${MAX_DEPTH} levels deep.`);
      stack.push(ch === "{" ? { keys: new Set(), expectKey: true } : "array");
    }
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top && top !== "array") top.expectKey = true;
    }
    i++;
  }
}

/** Strings (and keys) must be well-formed Unicode; numbers must be finite. */
function assertCleanValue(v: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) throw new WebhookPayloadError(`Body is nested more than ${MAX_DEPTH} levels deep.`);
  if (typeof v === "string") {
    if (!wellFormed(v)) throw new WebhookPayloadError("Body holds a lone surrogate (not valid Unicode).");
  } else if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new WebhookPayloadError("Body holds a number that is not finite.");
  } else if (Array.isArray(v)) {
    for (const x of v) assertCleanValue(x, depth + 1);
  } else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (!wellFormed(k)) throw new WebhookPayloadError("Body holds a lone surrogate (not valid Unicode).");
      assertCleanValue(x, depth + 1);
    }
  }
}

/**
 * Parses JSON text that must be I-JSON (RFC 7493): valid UTF-8 and well-formed Unicode, no repeated key in
 * one object, only finite numbers. Anything else is a WebhookPayloadError.
 */
export function parseIJson(input: string | Uint8Array | ArrayBuffer): unknown {
  let text: string;
  if (typeof input === "string") {
    if (!wellFormed(input)) throw new WebhookPayloadError("Body holds a lone surrogate (not valid Unicode).");
    text = input;
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(input); // refuses bytes that are not UTF-8
    } catch {
      throw new WebhookPayloadError("Body is not valid UTF-8.");
    }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    assertNoRepeatedKeys(text); // also the depth limit, before JSON.parse can recurse
  } catch (e) {
    if (e instanceof WebhookPayloadError) throw e;
    throw new WebhookPayloadError("Body is not JSON.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WebhookPayloadError("Body is not JSON.");
  }
  assertCleanValue(value);
  return value;
}

/** The parsed JSON object of a request body (string, bytes or an already-parsed object). */
function loadBody(body: unknown, maxBytes: number): Record<string, any> {
  let obj: unknown = body;
  if (typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer) {
    const size = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
    if (maxBytes && size > maxBytes) throw new PayloadTooLargeError(`Body is larger than ${maxBytes} bytes.`);
    obj = parseIJson(body);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new WebhookPayloadError("Body is not a JSON object.");
  assertCleanValue(obj);
  return obj as Record<string, any>;
}

/**
 * Parse a First Alert webhook body into a `FirstAlertEvent`. Accepts the raw body (string or bytes)
 * or an already-parsed object.
 *
 * Throws `PayloadTooLargeError` (answer 413) above `maxBytes` and `WebhookPayloadError` (answer 400)
 * for a body that is not JSON or carries no valid alert id.
 */
export function parseFirstAlertEvent(
  body: string | Uint8Array | ArrayBuffer | Record<string, unknown>,
  options: { maxBytes?: number } = {},
): FirstAlertEvent {
  const data = loadBody(body, options.maxBytes ?? MAX_EVENT_BYTES);
  const sub = (k: string): Record<string, any> => (data[k] && typeof data[k] === "object" && !Array.isArray(data[k]) ? data[k] : {});
  const alert = sub("alert");
  const rule = sub("rule");
  const call = sub("call");
  const loc = sub("location");
  // the first place that has an id decides: a top-level alert_id that is not a string is refused rather
  // than passed over for a nested one
  const rawId = "alert_id" in data ? data.alert_id : "id" in alert ? alert.id : data.id;
  const alertId = typeof rawId === "string" ? rawId : null; // nothing is trimmed
  if (!alertId || !ID_RE.test(alertId)) {
    throw new WebhookPayloadError("Event has no valid alert id (letters, digits, '-' and '_', at most 128).");
  }
  const stamp = firstStr(data.timestamp, data.fired_at, data.created_at, alert.created_at);
  let when: Date | null = null;
  if (stamp) {
    const t = new Date(stamp);
    when = Number.isNaN(t.getTime()) ? null : t;
  }
  return new FirstAlertEvent({
    alertId,
    rule: firstStr(data.rule_name, rule.name, typeof data.rule === "string" ? data.rule : null, data.alert_name, alert.rule_name, alert.name),
    locationId: plainId(firstStr(data.location_id, loc.id, alert.location_id)),
    callId: plainId(firstStr(data.call_id, call.id, alert.call_id)),
    timestamp: when,
    isTest: data.is_test === true,
    raw: { ...data },
    rules: rulesOf(alert),
    recipient: recipientOf(data),
    content: contentOf(data),
  });
}

// ---------------------------------------------------------------- one delivery, one key

type EventInput = AfterCallSummaryEvent | UnknownEvent | FirstAlertEvent | string | Uint8Array | ArrayBuffer | Record<string, unknown>;
type Known = { kind: "after_call"; event: AfterCallSummaryEvent } | { kind: "first_alert"; event: FirstAlertEvent } | { kind: "unknown"; type: string | null; raw: Record<string, unknown> };

/**
 * The RFC 8785 (JSON Canonicalization Scheme) text of a value, the input of a delivery key: object keys
 * sorted by UTF-16 code units, numbers as IEEE-754 doubles written by ECMAScript's Number-to-string,
 * strings with only the mandatory escapes, no whitespace. Integers beyond 2^53 collapse to the nearest
 * double BY RULE (the same in every SDK language). Lone surrogates and non-finite numbers are refused.
 */
export function canonicalJson(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new WebhookPayloadError("A number that is not finite cannot be hashed.");
      return JSON.stringify(v);
    case "string":
      if (!wellFormed(v)) throw new WebhookPayloadError("A lone surrogate cannot be hashed.");
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x === undefined ? null : x)).join(",") + "]";
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
      return "{" + keys.map((k) => canonicalJson(k) + ":" + canonicalJson(o[k])).join(",") + "}";
    }
    default:
      throw new WebhookPayloadError("A value that is not JSON cannot be hashed.");
  }
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text); // the text is well-formed: nothing is replaced
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (subtle) {
    const buf = await subtle.digest("SHA-256", data);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const nodeCrypto = await import("node:crypto");
  return nodeCrypto.createHash("sha256").update(data).digest("hex");
}

/** An After Call event, a First Alert event or an unknown one, from an event, a parsed body or raw bytes. */
function asEvent(item: unknown): Known {
  if (isFirstAlertEvent(item)) return { kind: "first_alert", event: item };
  if (item && typeof item === "object" && (item as { kind?: unknown }).kind === "unknown" && "raw" in item) {
    const u = item as UnknownEvent;
    return { kind: "unknown", type: u.type, raw: u.raw };
  }
  const body = loadBody(item, MAX_EVENT_BYTES);
  const ev = parseAfterCallEvent(body);
  if (isUnknownEvent(ev)) {
    try {
      return { kind: "first_alert", event: parseFirstAlertEvent(body) };
    } catch (e) {
      // a body that carries an alert_id with a bad id is refused, not taken for an unknown event
      if (e instanceof WebhookPayloadError && !Object.prototype.hasOwnProperty.call(body, "alert_id")) return { kind: "unknown", type: ev.type, raw: ev.raw };
      throw e;
    }
  }
  return { kind: "after_call", event: ev };
}

/**
 * The key to store a delivery under: the call id for an After Call event, the alert id for a First Alert
 * event. Store by it and upsert: a later delivery for the same call replaces the earlier one.
 */
export function upsertKey(event: EventInput): string {
  const ev = asEvent(event);
  if (ev.kind === "after_call") return ev.event.call.id;
  if (ev.kind === "first_alert") return ev.event.alertId;
  throw new WebhookPayloadError("Not an After Call or First Alert event.");
}

const RFC3339 = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/;

/** [epoch ms, sub-millisecond digits] of an RFC 3339 time, so microsecond differences count; null if it is not one. */
function stampOf(value: unknown): [number, string] | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : [value.getTime(), "000"];
  if (typeof value !== "string") return null;
  const m = RFC3339.exec(value.trim());
  if (!m) return null;
  const frac = (m[3] ?? "").padEnd(3, "0");
  const t = new Date(`${m[1]}T${m[2]}.${frac.slice(0, 3)}${m[4]!.toUpperCase()}`).getTime();
  return Number.isNaN(t) ? null : [t, frac.slice(3).padEnd(3, "0")];
}

/** The event's own `timestamp`, from an event, a parsed body, raw bytes, a Date or an RFC 3339 string; null when there is none. */
function eventTime(value: unknown): [number, string] | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return stampOf(value);
  if (typeof value === "string" && !value.replace(/^[\ufeff \t\r\n]+/, "").startsWith("{")) return stampOf(value);
  let ev: Known;
  try {
    ev = asEvent(value);
  } catch {
    return null;
  }
  if (ev.kind === "after_call") return stampOf(ev.event.timestamp);
  if (ev.kind === "first_alert") return stampOf(ev.event.timestamp);
  return null;
}

/**
 * True when `event` is older than what you stored for the same key (`stored`: the stored event, its body, or its
 * timestamp). Compares the events' own `timestamp` fields; false when either has none, and false when they are
 * equal (the later arrival wins).
 */
export function isOlder(event: EventInput | Date, stored: EventInput | Date): boolean {
  const a = eventTime(event);
  const b = eventTime(stored);
  if (a === null || b === null) return false;
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/**
 * The identity of one exact delivery: event type, location, call (or alert) id, and a SHA-256 of the
 * canonical JSON body. A re-delivery of the same content has the same key; a later delivery with newer
 * data does not. The same key as the Python SDK for the same event.
 */
export async function deliveryKey(event: EventInput): Promise<string> {
  if (typeof event === "string" && !event.replace(/^[\ufeff \t\r\n]+/, "").startsWith("{")) {
    throw new InvalidRequestError(
      "seen(event) and remember(event) take the event, its parsed body or the raw request body, not an id: an id alone cannot tell newer data apart",
    );
  }
  const ev = asEvent(event);
  if (ev.kind === "after_call") {
    const e = ev.event;
    return `${e.type}:${e.location_id}:${e.call.id}:${await sha256Hex(canonicalJson(e))}`;
  }
  if (ev.kind === "first_alert") return `first_alert:${ev.event.alertId}:${await sha256Hex(canonicalJson(ev.event.raw))}`;
  return `${typeof ev.type === "string" ? ev.type : "unknown"}:${await sha256Hex(canonicalJson(ev.raw))}`;
}

/** Remembers delivery keys. `has` only checks; `add` records (after your durable write). */
export interface DedupStore {
  has(key: string): boolean | Promise<boolean>;
  add(key: string): void | Promise<void>;
}

/** In-memory LRU store (per process). */
export class MemoryDedupStore implements DedupStore {
  private readonly keys = new Map<string, true>();
  constructor(private readonly maxSize = 10_000) {}
  has(key: string): boolean {
    if (!this.keys.has(key)) return false;
    this.keys.delete(key);
    this.keys.set(key, true); // refresh recency
    return true;
  }
  add(key: string): void {
    this.keys.delete(key);
    this.keys.set(key, true);
    if (this.keys.size > this.maxSize) {
      const oldest = this.keys.keys().next().value;
      if (oldest !== undefined) this.keys.delete(oldest);
    }
  }
}

function present(event: unknown): EventInput {
  if (event === undefined || event === null || event === "" || (event instanceof Uint8Array && event.byteLength === 0)) {
    throw new InvalidRequestError("an event is required");
  }
  return event as EventInput;
}

/**
 * Recognises an exact re-delivery, and never hides newer data or loses an event.
 *
 * Check, store, then remember:
 *
 *     if (await dedup.seen(event)) return new Response(null, { status: 204 });   // an exact re-delivery you already stored
 *     await store.upsert(upsertKey(event), event);                               // your durable write, keyed on the call id
 *     await dedup.remember(event);                                               // only after the write succeeded
 *     return new Response(null, { status: 204 });                                // on a storage failure answer 5xx and do not remember
 *
 * `seen` only checks; it records nothing, so a delivery whose storage failed is processed again when the
 * sender retries. A delivery's identity is its event type, location and call (or alert) id and its
 * content (a SHA-256 of the canonical JSON body: the payload carries no per-delivery version). A later
 * delivery for the same call with changed content is not seen: upsert it.
 *
 * Takes an event object, a parsed body or the raw request body; a string that is not JSON is refused
 * (`InvalidRequestError`), because an id alone cannot tell newer data apart.
 *
 * The default store is in memory, per process: with more than one worker or process pass a shared `store`
 * with `has(key)` and `add(key)`, for example a cache key with an expiry.
 */
export class Deduplicator {
  private readonly store: DedupStore;
  constructor(options: { maxSize?: number; store?: DedupStore } = {}) {
    this.store = options.store ?? new MemoryDedupStore(options.maxSize ?? 10_000);
  }
  /** True when this exact delivery was remembered before. Records nothing. */
  async seen(event: EventInput): Promise<boolean> {
    return Boolean(await this.store.has(await deliveryKey(present(event))));
  }
  /** Record this delivery. Call it after your durable write succeeded. */
  async remember(event: EventInput): Promise<void> {
    await this.store.add(await deliveryKey(present(event)));
  }
  /** The call id (After Call) or alert id (First Alert) to store the delivery under. */
  static upsertKey(event: EventInput): string {
    return upsertKey(event);
  }
  /** The call id (After Call) or alert id (First Alert) to store the delivery under. */
  upsertKey(event: EventInput): string {
    return upsertKey(event);
  }
}
