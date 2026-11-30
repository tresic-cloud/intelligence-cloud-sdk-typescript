import type { components } from "./generated/openapi.js";
import { WEBHOOK_SHAPES } from "./generated/spec.js";
import { InvalidRequestError, PayloadTooLargeError, WebhookPayloadError } from "./errors.js";
import { project } from "./projection.js";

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
  const maxBytes = options.maxBytes ?? MAX_EVENT_BYTES;
  let obj: unknown = body;
  if (typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer) {
    const size = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
    if (size > maxBytes) throw new PayloadTooLargeError(`Body is larger than ${maxBytes} bytes.`);
    const text = typeof body === "string" ? body : new TextDecoder().decode(body);
    try {
      obj = JSON.parse(text);
    } catch {
      throw new WebhookPayloadError("Body is not JSON.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new WebhookPayloadError("Body is not a JSON object.");
  const o = obj as Record<string, any>;
  if (o.type !== "end_of_call_summary") {
    return {
      kind: "unknown",
      type: typeof o.type === "string" ? o.type : null,
      version: typeof o.version === "string" ? o.version : null,
      raw: o,
    };
  }
  if (typeof o.version !== "string" || !o.version.startsWith("1.")) {
    throw new WebhookPayloadError("Unsupported event version.");
  }
  if (!o.call || typeof o.call !== "object" || typeof o.call.id !== "string" || !o.call.id) {
    throw new WebhookPayloadError("Event has no call.id.");
  }
  if (typeof o.location_id !== "string") throw new WebhookPayloadError("Event has no location_id.");
  const event = project<AfterCallSummaryEvent>(o, WEBHOOK_SHAPES.afterCallSummary);
  return { ...event, is_test: o.is_test === true };
}

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

const iso = (d: Date) => d.toISOString().replace(/\.000Z$/, "Z");

/**
 * A First Alert delivery. Take the alert id, answer 2xx, then read the alert with
 * `client.conversations.alert(event.alertId)`. Printing it shows only the alert id and time.
 *
 * The First Alert payload is not final. The published schema is an open object (alert id, rule, location,
 * call, time). The parser needs only an alert id: letters, digits, "-" and "_" (at most 128) under
 * `alert_id`, else `alert.id`, else `id`; the first of these present decides. Rule, location, call and
 * time are read from the shapes seen today and are null when absent. `raw` is the whole payload as
 * received, for anything the parser does not read yet.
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

  constructor(f: { alertId: string; rule?: string | null; locationId?: string | null; callId?: string | null; timestamp?: Date | null; isTest?: boolean; raw?: Record<string, unknown> }) {
    this.alertId = f.alertId;
    this.rule = f.rule ?? null;
    this.locationId = f.locationId ?? null;
    this.callId = f.callId ?? null;
    this.timestamp = f.timestamp ?? null;
    this.isTest = f.isTest ?? false;
    Object.defineProperty(this, "raw", { value: f.raw ?? {}, enumerable: false });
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

/** The parsed JSON object of a request body (string, bytes or an already-parsed object). */
function loadBody(body: unknown, maxBytes: number): Record<string, any> {
  let obj: unknown = body;
  if (typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer) {
    const size = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
    if (maxBytes && size > maxBytes) throw new PayloadTooLargeError(`Body is larger than ${maxBytes} bytes.`);
    let text = typeof body === "string" ? body : new TextDecoder().decode(body);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    try {
      obj = JSON.parse(text);
    } catch {
      throw new WebhookPayloadError("Body is not JSON.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new WebhookPayloadError("Body is not a JSON object.");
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
  const alertId = typeof rawId === "string" ? rawId.trim() : null;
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
  });
}

// ---------------------------------------------------------------- one delivery, one key

type EventInput = AfterCallSummaryEvent | UnknownEvent | FirstAlertEvent | string | Uint8Array | ArrayBuffer | Record<string, unknown>;
type Known = { kind: "after_call"; event: AfterCallSummaryEvent } | { kind: "first_alert"; event: FirstAlertEvent } | { kind: "unknown"; type: string | null; raw: Record<string, unknown> };

/** A stable JSON text: keys sorted, no whitespace, non-ASCII kept (the same text in every SDK language). */
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x === undefined ? null : x)).join(",") + "]";
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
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
      if (e instanceof WebhookPayloadError) return { kind: "unknown", type: ev.type, raw: ev.raw };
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
  return `${ev.type}:${await sha256Hex(canonicalJson(ev.raw))}`;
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
