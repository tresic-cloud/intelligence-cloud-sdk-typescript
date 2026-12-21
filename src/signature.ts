// Standard Webhooks signature verification for receivers (IDB-3486). No network, no clock of its own beyond
// Date.now, no logging. Web Crypto where the runtime has it (Node 20+, edge runtimes, browsers); node:crypto
// otherwise. The rule is the platform's signing library (backend internal/shared/whsign):
// https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
import { InvalidRequestError, WebhookSignatureError } from "./errors.js";

/** How far `webhook-timestamp` may be from the receiver's clock, either way, unless you pass `toleranceSeconds`. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

const SECRET_PREFIX = "whsec_";
const HEADER_ID = "webhook-id";
const HEADER_TIMESTAMP = "webhook-timestamp";
const HEADER_SIGNATURE = "webhook-signature";
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// Digits, as the platform's whsign.Verify takes them: a leading "+" is no Unix time a sender writes and is
// refused as invalid_timestamp. A leading "-" is kept so a negative time is refused as too old (the shared vectors).
const TIMESTAMP_RE = /^-?\d+$/;

/** Request headers: a `Headers` object (fetch, edge runtimes) or a plain object such as Node's `req.headers`. */
export type WebhookHeaders = Headers | { readonly [name: string]: string | readonly string[] | undefined };

/** A raw request body: exactly the bytes received. */
export type WebhookBody = string | Uint8Array | ArrayBuffer;

export interface VerifyWebhookOptions {
  /** Seconds `webhook-timestamp` may be from now, in either direction. Default 300. */
  toleranceSeconds?: number;
  /** The receiver's clock, for tests: a Date or milliseconds since the epoch. Default `Date.now()`. */
  now?: Date | number;
}

/**
 * Check that a webhook request came from Intelligence Cloud, using the Standard Webhooks headers
 * (`webhook-id`, `webhook-timestamp`, `webhook-signature`) and the webhook's signing secret.
 *
 * - `body` must be the raw body, exactly as received (a string, a `Uint8Array` or Node `Buffer`, or an
 *   `ArrayBuffer`). A body parsed and serialised again does not verify.
 * - `secret` is the `whsec_...` value. During the 24 hours after the secret is replaced, requests carry
 *   two signatures and either secret verifies; you may pass both secrets as a list.
 * - The timestamp must be within `toleranceSeconds` (default 300) of now, in either direction.
 * - Signatures are compared in constant time.
 *
 * Resolves to the `webhook-id`: the same on every retry and resend of one event, so de-duplicate on it. Throws `WebhookSignatureError` (answer 401 and do
 * nothing with the body) when the request does not verify; its `reason` says why. Throws
 * `InvalidRequestError` for a secret that is not `whsec_` + base64, or for bad arguments. Neither error's
 * message contains the secret or a signature.
 */
export async function verifyWebhook(
  body: WebhookBody,
  headers: WebhookHeaders,
  secret: string | readonly string[],
  options: VerifyWebhookOptions = {},
): Promise<string> {
  const bytes = bodyBytes(body);
  const keys = decodeSecrets(secret);
  const toleranceS = tolerance(options.toleranceSeconds);
  const nowS = nowSeconds(options.now);
  if (headers === null || typeof headers !== "object") throw new InvalidRequestError("headers: a Headers object or a plain object of request headers.");

  const id = headerValue(headers, HEADER_ID);
  const rawTs = headerValue(headers, HEADER_TIMESTAMP);
  const rawSig = headerValue(headers, HEADER_SIGNATURE);
  if (!id || !rawTs || !rawSig) throw new WebhookSignatureError("missing_headers");
  if (!TIMESTAMP_RE.test(rawTs)) throw new WebhookSignatureError("invalid_timestamp");
  const ts = Number(rawTs);
  if (ts < nowS - toleranceS) throw new WebhookSignatureError("timestamp_too_old");
  if (ts > nowS + toleranceS) throw new WebhookSignatureError("timestamp_too_new");

  const candidates = v1Signatures(rawSig);
  const prefix = new TextEncoder().encode(`${id}.${ts}.`); // the integer as signed: no sign, no leading zeros
  const content = new Uint8Array(prefix.byteLength + bytes.byteLength);
  content.set(prefix, 0);
  content.set(bytes, prefix.byteLength);
  let matched = false;
  for (const key of keys) {
    const expected = await hmacSha256(key, content);
    // every candidate is compared, also after a match: the time taken does not say which one matched
    for (const candidate of candidates) if (constantTimeEqual(expected, candidate)) matched = true;
  }
  if (!matched) throw new WebhookSignatureError("no_matching_signature");
  return id;
}

function bodyBytes(body: unknown): Uint8Array {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new InvalidRequestError("body: the raw request body (a string, Uint8Array, Buffer or ArrayBuffer), not a parsed object.");
}

function decodeSecrets(secret: unknown): Uint8Array[] {
  const list = typeof secret === "string" ? [secret] : Array.isArray(secret) ? secret : null;
  if (!list || list.length === 0) throw new InvalidRequestError("secret: the webhook's signing secret (whsec_...), or a list of them.");
  return list.map((s) => {
    const encoded = typeof s === "string" ? s.trim().replace(/^whsec_/, "") : "";
    // the secret itself never goes into the message
    if (!encoded || !BASE64_RE.test(encoded)) throw new InvalidRequestError("secret: not a signing secret (whsec_ followed by base64).");
    const key = fromBase64(encoded);
    if (key.byteLength === 0) throw new InvalidRequestError("secret: not a signing secret (whsec_ followed by base64).");
    return key;
  });
}

function tolerance(value: unknown): number {
  if (value === undefined) return WEBHOOK_TOLERANCE_SECONDS;
  // below 1 second is a configuration mistake: refused, never taken as the default
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new InvalidRequestError("toleranceSeconds: a number of seconds, at least 1 (default 300).");
  }
  return Math.floor(value);
}

function nowSeconds(value: unknown): number {
  const ms = value === undefined ? Date.now() : value instanceof Date ? value.getTime() : value;
  if (typeof ms !== "number" || !Number.isFinite(ms)) throw new InvalidRequestError("now: a Date or milliseconds since the epoch.");
  return Math.floor(ms / 1000);
}

/** A header's first non-blank value, whatever the case of its name. */
function headerValue(headers: WebhookHeaders, name: string): string {
  if (typeof (headers as Headers).get === "function" && typeof (headers as Headers).forEach === "function") {
    return ((headers as Headers).get(name) ?? "").trim();
  }
  for (const [k, raw] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() !== name) continue;
    const v = Array.isArray(raw) ? raw[0] : raw;
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

/** The decoded signatures of every `v1,<base64>` entry; other versions and entries that do not decode are skipped. */
function v1Signatures(header: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const field of header.split(/\s+/)) {
    const comma = field.indexOf(",");
    if (comma < 0 || field.slice(0, comma) !== "v1") continue;
    const encoded = field.slice(comma + 1);
    if (!BASE64_RE.test(encoded)) continue;
    out.push(fromBase64(encoded));
  }
  return out;
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Equal length and equal bytes; the time taken depends on the length only. */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (subtle) {
    const k = await subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await subtle.sign("HMAC", k, data as BufferSource));
  }
  const nodeCrypto = await import("node:crypto");
  return new Uint8Array(nodeCrypto.createHmac("sha256", key).update(data).digest());
}
