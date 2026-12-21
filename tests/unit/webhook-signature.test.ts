// verifyWebhook: Standard Webhooks signatures (IDB-3486). The vectors in
// fixtures/webhook_signature_vectors.json hold the published Standard Webhooks example and the cases of the
// platform's signing library (backend internal/shared/whsign); their signatures were made with node:crypto,
// not with this SDK. Every entry is asserted; an expected value is never edited to make this pass.
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IntelligenceCloudError,
  InvalidRequestError,
  WEBHOOK_TOLERANCE_SECONDS,
  WebhookSignatureError,
  verifyWebhook,
} from "../../src/index.js";

interface Vector {
  name: string;
  secrets: string[];
  headers: Record<string, string>;
  body: string;
  now: number;
  tolerance_seconds?: number;
  error?: string;
}

const vectors: Vector[] = JSON.parse(readFileSync(new URL("./fixtures/webhook_signature_vectors.json", import.meta.url), "utf8"));

const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const TS = 1614265330;
const BODY = '{"test": 2432232314}';
const SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
const NOW = TS * 1000;
const headers = () => ({ "webhook-id": ID, "webhook-timestamp": String(TS), "webhook-signature": SIG });

/** Runs one vector; resolves to "ok" or the error's reason. */
async function outcome(v: Vector, body: string | Uint8Array | ArrayBuffer, hdrs: Record<string, string> | Headers): Promise<string> {
  const secret = v.secrets.length === 1 ? v.secrets[0]! : v.secrets;
  const options = { now: v.now * 1000, ...(v.tolerance_seconds !== undefined ? { toleranceSeconds: v.tolerance_seconds } : {}) };
  try {
    const got = await verifyWebhook(body, hdrs, secret, options);
    expect(got).toBe(v.headers["webhook-id"] ?? Object.entries(v.headers).find(([k]) => k.toLowerCase() === "webhook-id")![1]);
    return "ok";
  } catch (e) {
    if (e instanceof WebhookSignatureError) return e.reason;
    if (e instanceof InvalidRequestError) return "invalid_secret";
    throw e;
  }
}

describe("webhook_signature_vectors.json", () => {
  it("covers the rule", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(35);
    const reasons = new Set(vectors.map((v) => v.error ?? "ok"));
    for (const r of ["ok", "missing_headers", "invalid_timestamp", "timestamp_too_old", "timestamp_too_new", "no_matching_signature", "invalid_secret"]) {
      expect(reasons).toContain(r);
    }
    expect(vectors[0]!.headers["webhook-signature"]).toBe(SIG); // the published Standard Webhooks vector
  });

  it.each(vectors.map((v) => [v.name, v] as const))("%s", async (_name, v) => {
    const want = v.error ?? "ok";
    const bytes = new TextEncoder().encode(v.body);
    // the same result for every body type and both header types
    expect(await outcome(v, v.body, v.headers)).toBe(want);
    expect(await outcome(v, bytes, v.headers)).toBe(want);
    expect(await outcome(v, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), v.headers)).toBe(want);
    expect(await outcome(v, Buffer.from(v.body, "utf8"), new Headers(v.headers))).toBe(want);
  });
});

describe("verifyWebhook", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns the webhook-id", async () => {
    expect(await verifyWebhook(BODY, headers(), SECRET, { now: NOW })).toBe(ID);
  });

  it("accepts the now option as a Date", async () => {
    await expect(verifyWebhook(BODY, headers(), SECRET, { now: new Date(NOW) })).resolves.toBe(ID);
  });

  it("uses the clock when no now is given", async () => {
    vi.useFakeTimers({ now: NOW + 299_000 });
    await expect(verifyWebhook(BODY, headers(), SECRET)).resolves.toBe(ID);
    vi.setSystemTime(NOW + 301_000);
    await expect(verifyWebhook(BODY, headers(), SECRET)).rejects.toMatchObject({ reason: "timestamp_too_old" });
  });

  // the backend's whsign.Verify takes digits only: a "+" is no Unix time a sender writes
  it("refuses a timestamp with a leading '+' as invalid_timestamp, as the platform does", async () => {
    const h = { ...headers(), "webhook-timestamp": `+${TS}` };
    await expect(verifyWebhook(BODY, h, SECRET, { now: NOW })).rejects.toMatchObject({ reason: "invalid_timestamp" });
  });

  it.each(["-1614265330", "-0"])("refuses a negative timestamp (%s) as invalid_timestamp, as the platform does", async (ts) => {
    const h = { ...headers(), "webhook-timestamp": ts };
    await expect(verifyWebhook(BODY, h, SECRET, { now: NOW })).rejects.toMatchObject({ reason: "invalid_timestamp" });
  });

  it("accepts the same timestamp with leading zeros, signed as the integer (as the platform does)", async () => {
    const h = { ...headers(), "webhook-timestamp": `00${TS}` };
    await expect(verifyWebhook(BODY, h, SECRET, { now: NOW })).resolves.toBe(ID);
  });

  it("defaults the tolerance to 300 seconds", () => {
    expect(WEBHOOK_TOLERANCE_SECONDS).toBe(300);
  });

  it("reads Node's header object, where a repeated header is an array", async () => {
    const h: Record<string, string | string[] | undefined> = { ...headers(), "webhook-signature": [SIG, "v1,AAAA"], other: undefined };
    await expect(verifyWebhook(BODY, h, SECRET, { now: NOW })).resolves.toBe(ID);
  });

  it("verifies a body signed now with a fresh secret, on the real clock", async () => {
    const key = new Uint8Array(32).map((_, i) => (i * 37 + 11) & 0xff);
    const secret = "whsec_" + Buffer.from(key).toString("base64");
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ type: "end_of_call_summary", call: { id: "c1" } });
    const sig = createHmac("sha256", key).update(`evt_1.${ts}.${body}`).digest("base64");
    const h = { "webhook-id": "evt_1", "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` };
    await expect(verifyWebhook(body, h, secret)).resolves.toBe("evt_1");
  });

  it("throws a WebhookSignatureError, an IntelligenceCloudError, whose message holds no secret or signature", async () => {
    const err = await verifyWebhook('{"test": 1}', headers(), SECRET, { now: NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(WebhookSignatureError);
    expect(err).toBeInstanceOf(IntelligenceCloudError);
    expect(err.reason).toBe("no_matching_signature");
    expect(err.name).toBe("WebhookSignatureError");
    for (const leak of [SECRET, SECRET.slice(6), SIG, SIG.slice(3)]) expect(err.message).not.toContain(leak);
  });

  it("an invalid secret is an InvalidRequestError that does not echo it", async () => {
    for (const bad of ["", "whsec_", "whsec_not*base64!", "whsec_YQ", "   "]) {
      const err = await verifyWebhook(BODY, headers(), bad, { now: NOW }).catch((e) => e);
      expect(err).toBeInstanceOf(InvalidRequestError);
      if (bad.replace("whsec_", "").trim()) expect(err.message).not.toContain(bad.replace("whsec_", ""));
    }
    await expect(verifyWebhook(BODY, headers(), [], { now: NOW })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(verifyWebhook(BODY, headers(), 42 as never, { now: NOW })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(verifyWebhook(BODY, headers(), [SECRET, ""], { now: NOW })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("refuses a parsed body: the signature covers the raw bytes", async () => {
    await expect(verifyWebhook(JSON.parse(BODY) as never, headers(), SECRET, { now: NOW })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(verifyWebhook(null as never, headers(), SECRET, { now: NOW })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("refuses bad options and headers that are not an object", async () => {
    for (const toleranceSeconds of [0, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "300" as never]) {
      await expect(verifyWebhook(BODY, headers(), SECRET, { now: NOW, toleranceSeconds })).rejects.toBeInstanceOf(InvalidRequestError);
    }
    await expect(verifyWebhook(BODY, headers(), SECRET, { now: "today" as never })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(verifyWebhook(BODY, headers(), SECRET, { now: new Date(Number.NaN) })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(verifyWebhook(BODY, null as never, SECRET, { now: NOW })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("works without Web Crypto (node:crypto fallback)", async () => {
    vi.stubGlobal("crypto", undefined);
    expect((globalThis as { crypto?: unknown }).crypto).toBeUndefined();
    await expect(verifyWebhook(BODY, headers(), SECRET, { now: NOW })).resolves.toBe(ID);
    await expect(verifyWebhook('{"test": 1}', headers(), SECRET, { now: NOW })).rejects.toMatchObject({ reason: "no_matching_signature" });
  });

  it("uses Web Crypto when it is there (edge runtimes)", async () => {
    const subtle = globalThis.crypto.subtle;
    const sign = vi.spyOn(subtle, "sign");
    await expect(verifyWebhook(BODY, headers(), SECRET, { now: NOW })).resolves.toBe(ID);
    expect(sign).toHaveBeenCalled();
    sign.mockRestore();
  });
});

describe("the README receiver", () => {
  // the handler in README "Verifying a signed delivery", with in-memory stand-ins for the store
  const seen = new Set<string>();
  const stored: string[] = [];
  async function POST(request: Request) {
    const body = new Uint8Array(await request.arrayBuffer());
    let webhookId: string;
    try {
      webhookId = await verifyWebhook(body, request.headers, SECRET, { now: NOW });
    } catch (err) {
      if (err instanceof WebhookSignatureError) return new Response(null, { status: 401 });
      throw err;
    }
    if (seen.has(webhookId)) return new Response(null, { status: 204 });
    stored.push(webhookId);
    seen.add(webhookId);
    return new Response(null, { status: 204 });
  }
  const req = (body: string, h: Record<string, string>) => new Request("https://hooks.example.com/ic", { method: "POST", body, headers: h });

  it("stores a signed delivery once, refuses a tampered or unsigned one", async () => {
    expect((await POST(req(BODY, headers()))).status).toBe(204);
    expect((await POST(req(BODY, headers()))).status).toBe(204); // a retry: same webhook-id
    expect((await POST(req('{"test": 1}', headers()))).status).toBe(401);
    expect((await POST(req(BODY, { "content-type": "application/json" }))).status).toBe(401);
    expect(stored).toEqual([ID]);
  });

  it("the README lists every client.webhooks method", async () => {
    const { Client } = await import("../../src/index.js");
    const { FAKE_API_KEY } = await import("../../src/testing/index.js");
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const row = readme.split("\n").find((l) => l.startsWith("| `webhooks` |"))!;
    const c = new Client({ apiKey: FAKE_API_KEY, fetch: (async () => new Response("{}")) as typeof fetch });
    for (const name of Object.keys(c.webhooks)) expect(row, name).toContain("`" + name + "`");
  });
});
