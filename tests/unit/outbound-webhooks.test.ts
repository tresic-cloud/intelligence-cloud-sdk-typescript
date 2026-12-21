// Outbound webhook routes (IDB-3486): client.webhooks methods for the routes of backend PR #1578 (webhooks,
// signing secrets, test send) and PR 3b (deliveries, resend), and the After Call routes they replace.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Client, ConflictError, InvalidRequestError, NotFoundError, RateLimitError, ValidationError } from "../../src/index.js";
import { OPERATIONS } from "../../src/generated/spec.js";
import { FAKE_API_KEY } from "../../src/testing/index.js";
import { fetchFailure, jsonResponse, makeClient } from "./mock-fetch.js";

const LOC = "0193a000-0000-7000-8000-00000000000a";
const HOOK = "0193f2a0-0000-7000-8000-000000000001";
const SECRET_ID = "0193f2a0-0000-7000-8000-000000000051";
const OLD_SECRET_ID = "0193f2a0-0000-7000-8000-000000000050";
const DELIVERY = "0193f2a4-5b6c-7d8e-9f00-112233445566";
const CALL = "0193f2a3-aaaa-7bbb-8ccc-dddddddddddd";
// a made-up value in the documented shape, for the projection tests only
const WHSEC = "whsec_" + "A".repeat(43) + "=";

interface Sent {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  hasBody: boolean;
}

function client(handler: (r: Sent) => Response) {
  const sent: Sent[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const r: Sent = {
      method: init.method ?? "GET",
      path: url.pathname.replace(/^\/api\/v1/, ""),
      query: Object.fromEntries(url.searchParams),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      hasBody: init.body !== undefined && init.body !== null,
    };
    sent.push(r);
    return handler(r);
  };
  const c = new Client({ apiKey: FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, random: () => 0.5, maxRetries: 0 });
  return { c, sent };
}

const webhook = (extra: Record<string, unknown> = {}) => ({
  id: HOOK,
  owner: { type: "location", location_id: LOC },
  url: "https://hooks.example.com/ic",
  events: ["end_of_call_summary"],
  enabled: true,
  receiver_drops_duplicates: false,
  signing_secret_last4: "AAA=",
  created_at: "2026-12-18T09:00:00Z",
  updated_at: "2026-12-18T09:00:00Z",
  ...extra,
});

const delivery = (extra: Record<string, unknown> = {}) => ({
  id: DELIVERY,
  webhook_id: HOOK,
  event_type: "end_of_call_summary",
  subject_id: CALL,
  status: "failed",
  attempt_count: 8,
  last_attempt_at: "2026-12-19T15:02:11Z",
  next_attempt_at: null,
  last_http_status: 503,
  last_error_class: "http_5xx",
  body_cleared: false,
  created_at: "2026-12-18T09:00:00Z",
  updated_at: "2026-12-19T15:02:11Z",
  ...extra,
});

const err = (status: number, code: string, headers: Record<string, string> = {}) =>
  jsonResponse(status, { error: { code, message: "server text", request_id: "req-1" } }, headers);

describe("location webhooks", () => {
  it("listLocationWebhooks: GET /locations/{id}/webhooks, undocumented fields dropped", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: [webhook({ internal_ref: "x", vault_uri: "kv://x" })] }));
    const r = await c.webhooks.listLocationWebhooks(LOC);
    expect(sent).toEqual([{ method: "GET", path: `/locations/${LOC}/webhooks`, query: {}, body: undefined, hasBody: false }]);
    expect(r.data).toEqual([webhook()]);
  });

  it("createLocationWebhook: POST the body; the reply keeps the first signing secret", async () => {
    const { c, sent } = client(() => jsonResponse(201, { data: webhook({ signing_secret: WHSEC }) }, { location: `/api/v1/webhooks/${HOOK}` }));
    const body = { url: "https://hooks.example.com/ic", events: ["end_of_call_summary" as const], enabled: true, receiver_drops_duplicates: true };
    const r = await c.webhooks.createLocationWebhook(LOC, body);
    expect(sent[0]).toMatchObject({ method: "POST", path: `/locations/${LOC}/webhooks`, body });
    expect(r.data?.signing_secret).toBe(WHSEC);
    expect(r.data?.owner).toEqual({ type: "location", location_id: LOC });
  });

  it("createLocationWebhook: wrong JSON types are refused before sending", async () => {
    const { c, sent } = client(() => jsonResponse(201, {}));
    await expect(c.webhooks.createLocationWebhook(LOC, { url: "https://x.example.com", events: "end_of_call_summary" } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(c.webhooks.createLocationWebhook(LOC, { url: "https://x.example.com", events: [1] } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(c.webhooks.createLocationWebhook(LOC, { url: "https://x.example.com", events: ["end_of_call_summary"], enabled: "yes" } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    expect(sent).toEqual([]);
  });

  it("createLocationWebhook: 409 is a ConflictError, 422 a ValidationError", async () => {
    const answers = [err(409, "CONFLICT"), err(422, "EVENT_NOT_SUPPORTED")];
    const { c } = client(() => answers.shift()!);
    const body = { url: "https://hooks.example.com/ic", events: ["end_of_call_summary" as const] };
    await expect(c.webhooks.createLocationWebhook(LOC, body)).rejects.toBeInstanceOf(ConflictError);
    const e = await c.webhooks.createLocationWebhook(LOC, { ...body, events: ["first_alert_triggered"] }).catch((x) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect(e.code).toBe("EVENT_NOT_SUPPORTED");
  });
});

describe("one webhook", () => {
  it("getWebhook: GET /webhooks/{id}", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: webhook() }));
    expect((await c.webhooks.getWebhook(HOOK)).data).toEqual(webhook());
    expect(sent[0]).toMatchObject({ method: "GET", path: `/webhooks/${HOOK}` });
  });

  it("updateWebhook: PATCH only the fields given", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: webhook({ enabled: false }) }));
    const r = await c.webhooks.updateWebhook(HOOK, { enabled: false });
    expect(sent[0]).toMatchObject({ method: "PATCH", path: `/webhooks/${HOOK}`, body: { enabled: false } });
    expect(r.data?.enabled).toBe(false);
  });

  it("deleteWebhook: DELETE, 204 resolves to undefined", async () => {
    const { c, sent } = client(() => new Response(null, { status: 204 }));
    expect(await c.webhooks.deleteWebhook(HOOK)).toBeUndefined();
    expect(sent[0]).toMatchObject({ method: "DELETE", path: `/webhooks/${HOOK}` });
  });

  it("a webhook you cannot see is a NotFoundError", async () => {
    const { c } = client(() => err(404, "NOT_FOUND"));
    await expect(c.webhooks.getWebhook(HOOK)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("path arguments are checked before sending", async () => {
    const { c, sent } = client(() => jsonResponse(200, {}));
    await expect(c.webhooks.getWebhook("../locations")).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(c.webhooks.getWebhookDelivery(HOOK, "a/b")).rejects.toBeInstanceOf(InvalidRequestError);
    expect(sent).toEqual([]);
  });

  it("testWebhook: POST /webhooks/{id}/test-deliveries with no body", async () => {
    const out = { status: "failed", http_status: null, duration_ms: 5003, error_class: "timeout" };
    const { c, sent } = client(() => jsonResponse(200, { data: out }));
    expect((await c.webhooks.testWebhook(HOOK)).data).toEqual(out);
    expect(sent[0]).toMatchObject({ method: "POST", path: `/webhooks/${HOOK}/test-deliveries` });
  });
});

describe("signing secrets", () => {
  const secret = { id: SECRET_ID, last4: "AAA=", created_via: "rotation", created_at: "2026-12-18T09:00:00Z", expires_at: null };

  it("listWebhookSigningSecrets: never a value", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: [secret, { ...secret, id: OLD_SECRET_ID, created_via: "webhook_created", expires_at: "2026-12-19T09:00:00Z" }] }));
    const r = await c.webhooks.listWebhookSigningSecrets(HOOK);
    expect(sent[0]).toMatchObject({ method: "GET", path: `/webhooks/${HOOK}/signing-secrets` });
    expect(r.data?.map((s) => s.id)).toEqual([SECRET_ID, OLD_SECRET_ID]);
  });

  it("createWebhookSigningSecret: POST with no body; the reply has the value and the previous secret", async () => {
    const previous = { id: OLD_SECRET_ID, last4: "BBB=", expires_at: "2026-12-19T09:00:00Z" };
    const { c, sent } = client(() => jsonResponse(201, { data: { ...secret, signing_secret: WHSEC, previous } }));
    const r = await c.webhooks.createWebhookSigningSecret(HOOK);
    expect(sent[0]).toMatchObject({ method: "POST", path: `/webhooks/${HOOK}/signing-secrets` });
    expect(r.data).toEqual({ ...secret, signing_secret: WHSEC, previous });
  });

  it("createWebhookSigningSecret: the hourly limit is a RateLimitError", async () => {
    const { c } = client(() => err(429, "RATE_LIMITED", { "retry-after": "3600" }));
    await expect(c.webhooks.createWebhookSigningSecret(HOOK)).rejects.toBeInstanceOf(RateLimitError);
  });

  // Signing-secret create sends an Idempotency-Key (intelligence-cloud#1583, docs#29), so it is retried like
  // user create, and a retry the API already answered (409 SECRET_ALREADY_CREATED) reads the secret it made.
  const SECRET_LOCATION = `/api/v1/webhooks/${HOOK}/signing-secrets/${SECRET_ID}`;
  const created = () => jsonResponse(201, { data: { ...secret, signing_secret: WHSEC, previous: null } });
  const alreadyCreated = () =>
    jsonResponse(409, {
      error: {
        code: "SECRET_ALREADY_CREATED",
        message: "A signing secret was already created for this Idempotency-Key. Its value is shown only once; view it at the address in the Location header.",
      },
    }, { location: SECRET_LOCATION, "cache-control": "no-store" });
  const inProgress = () => jsonResponse(409, { error: "request is already in progress" });
  /** POST /signing-secrets answers each reply in turn; GET of the secret answers `read`. Retries on. */
  function secretClient(replies: Array<() => Response>, read: () => Response = () => jsonResponse(200, { data: { ...secret, signing_secret: WHSEC } })) {
    const r = makeClient((s) => {
      if (s.method === "POST") return replies[Math.min(posts().length, replies.length) - 1]!();
      return read();
    }, { email: undefined, password: undefined, apiKey: FAKE_API_KEY, maxRetries: 3 });
    const posts = () => r.requests.filter((s) => s.method === "POST");
    return { c: r.client, requests: r.requests, posts };
  }

  it("createWebhookSigningSecret sends an Idempotency-Key: a UUID by default, the given one when passed", async () => {
    const { c, posts } = secretClient([created]);
    await c.webhooks.createWebhookSigningSecret(HOOK);
    await c.webhooks.createWebhookSigningSecret(HOOK, { idempotencyKey: "my-key-1" });
    const keys = posts().map((s) => s.headers["idempotency-key"]);
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(keys[1]).toBe("my-key-1");
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["a line break", "key\r\nX-Injected: 1"],
    ["a control character", "key\u0000"],
    ["DEL", "key\u007f"],
    ["not a string", 42 as unknown as string],
  ])("createWebhookSigningSecret: a key that is %s is refused before sending", async (_what, key) => {
    const { c, requests } = secretClient([created]);
    const e = await c.webhooks.createWebhookSigningSecret(HOOK, { idempotencyKey: key }).catch((x) => x);
    expect(e).toBeInstanceOf(InvalidRequestError);
    expect(e.message).toBe(
      "createWebhookSigningSecret: idempotencyKey must be non-blank text without control characters (a UUID is best), or left out for a new one.",
    );
    expect(requests).toHaveLength(0);
  });

  it("createWebhookSigningSecret: a key with inner spaces is sent as given", async () => {
    const { c, posts } = secretClient([created]);
    await c.webhooks.createWebhookSigningSecret(HOOK, { idempotencyKey: "rotate 2026 12" });
    expect(posts().map((s) => s.headers["idempotency-key"])).toEqual(["rotate 2026 12"]);
  });

  it("createWebhookSigningSecret: a 502 is retried once with the same key and returns the secret", async () => {
    const { c, posts } = secretClient([() => err(502, "BAD_GATEWAY"), created]);
    const r = await c.webhooks.createWebhookSigningSecret(HOOK);
    expect(r.data?.signing_secret).toBe(WHSEC);
    const keys = posts().map((s) => s.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it("createWebhookSigningSecret: a network failure is retried with the same key", async () => {
    let n = 0;
    const keys: string[] = [];
    const fetchFn = async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      keys.push((init.headers as Record<string, string>)["Idempotency-Key"]!);
      if (++n === 1) throw fetchFailure("ECONNRESET", "read");
      return created();
    };
    const c = new Client({ apiKey: FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, random: () => 0.5, maxRetries: 3 });
    expect((await c.webhooks.createWebhookSigningSecret(HOOK)).data?.signing_secret).toBe(WHSEC);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("createWebhookSigningSecret: a retry the API already answered (409 SECRET_ALREADY_CREATED) returns the secret it made", async () => {
    // the first try made the secret but its reply was lost (here a 502); the retry gets 409 with a Location
    const { c, requests } = secretClient([() => err(502, "BAD_GATEWAY"), alreadyCreated]);
    const r = await c.webhooks.createWebhookSigningSecret(HOOK);
    expect(r.data?.id).toBe(SECRET_ID);
    expect(r.data?.signing_secret).toBe(WHSEC);
    expect(requests.map((s) => `${s.method} ${s.path}`)).toEqual([
      `POST /webhooks/${HOOK}/signing-secrets`,
      `POST /webhooks/${HOOK}/signing-secrets`,
      `GET /webhooks/${HOOK}/signing-secrets/${SECRET_ID}`,
    ]);
  });

  it("createWebhookSigningSecret: any other 409 (the first try is still running) is thrown, with no location", async () => {
    const { c, requests } = secretClient([inProgress]);
    const e = await c.webhooks.createWebhookSigningSecret(HOOK).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect((e as ConflictError).location).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("createWebhookSigningSecret: SECRET_ALREADY_CREATED whose Location is not a signing secret is thrown", async () => {
    const odd = () => jsonResponse(409, { error: { code: "SECRET_ALREADY_CREATED", message: "m" } }, { location: `/api/v1/webhooks/${HOOK}` });
    const { c, requests } = secretClient([odd]);
    await expect(c.webhooks.createWebhookSigningSecret(HOOK)).rejects.toMatchObject({ code: "SECRET_ALREADY_CREATED", location: `/api/v1/webhooks/${HOOK}` });
    expect(requests).toHaveLength(1);
  });

  const conflictAt = (location: string) => () =>
    jsonResponse(409, { error: { code: "SECRET_ALREADY_CREATED", message: "m" } }, { location });
  const OTHER_HOOK = "0193f2a0-0000-7000-8000-000000000099";

  it.each([
    ["another webhook", `/api/v1/webhooks/${OTHER_HOOK}/signing-secrets/${SECRET_ID}`],
    ["a path ending in '..'", `/api/v1/webhooks/${HOOK}/signing-secrets/..`],
    ["an encoded slash", `/api/v1/webhooks/${HOOK}/signing-secrets/a%2Fb`],
    ["no secret id", `/api/v1/webhooks/${HOOK}/signing-secrets/`],
    ["a secret id that is not a UUID", `/api/v1/webhooks/${HOOK}/signing-secrets/not-a-uuid`],
    ["an unhyphenated UUID", `/api/v1/webhooks/${HOOK}/signing-secrets/${SECRET_ID.replace(/-/g, "")}`],
    ["no webhooks segment", `/api/v1/hooks/${HOOK}/signing-secrets/${SECRET_ID}`],
  ])("createWebhookSigningSecret: SECRET_ALREADY_CREATED at %s is thrown, nothing read", async (_what, location) => {
    const { c, requests } = secretClient([conflictAt(location)]);
    const e = await c.webhooks.createWebhookSigningSecret(HOOK).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect((e as ConflictError).location).toBe(location);
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["the webhook id in upper case", `/api/v1/webhooks/${HOOK.toUpperCase()}/signing-secrets/${SECRET_ID}`],
    ["no /api/v1 prefix", `/webhooks/${HOOK}/signing-secrets/${SECRET_ID}`],
    ["a full URL with a query and fragment", `https://app.intelligence.cloud/api/v1/webhooks/${HOOK}/signing-secrets/${SECRET_ID}/?x=1#f`],
  ])("createWebhookSigningSecret: SECRET_ALREADY_CREATED with %s recovers the secret", async (_what, location) => {
    const { c, requests } = secretClient([conflictAt(location)]);
    const r = await c.webhooks.createWebhookSigningSecret(HOOK);
    expect(r.data?.signing_secret).toBe(WHSEC);
    expect(requests.map((s) => `${s.method} ${s.path}`)).toEqual([
      `POST /webhooks/${HOOK}/signing-secrets`,
      `GET /webhooks/${HOOK}/signing-secrets/${SECRET_ID}`,
    ]);
  });

  it("a ConflictError keeps the reply's Location header", async () => {
    const { c } = secretClient([alreadyCreated], () => err(404, "NOT_FOUND"));
    await expect(c.webhooks.createWebhookSigningSecret(HOOK)).rejects.toBeInstanceOf(NotFoundError);
    const e = await c.core.call("createWebhookSigningSecret", [HOOK]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect((e as ConflictError).location).toBe(SECRET_LOCATION);
  });

  it("getWebhookSigningSecret: GET one secret with its value", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: { ...secret, signing_secret: WHSEC } }));
    expect((await c.webhooks.getWebhookSigningSecret(HOOK, SECRET_ID)).data?.signing_secret).toBe(WHSEC);
    expect(sent[0]).toMatchObject({ method: "GET", path: `/webhooks/${HOOK}/signing-secrets/${SECRET_ID}` });
  });
});

describe("deliveries", () => {
  it("listWebhookDeliveries: one page with the cursor; status, cursor and limit are sent", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: [delivery({ extra: 1 })], pagination: { next_cursor: "eyJjIjoi", has_more: true } }));
    const page = await c.webhooks.listWebhookDeliveries(HOOK, { status: "failed", cursor: "abc+/=", limit: 50 });
    expect(sent[0]).toMatchObject({ method: "GET", path: `/webhooks/${HOOK}/deliveries`, query: { status: "failed", cursor: "abc+/=", limit: "50" } });
    expect(page.items).toEqual([delivery()]);
    expect(page.nextCursor).toBe("eyJjIjoi");
    expect(page.hasMore).toBe(true);
  });

  it("listWebhookDeliveries: a bad status or limit is refused before sending", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: [] }));
    await expect(c.webhooks.listWebhookDeliveries(HOOK, { status: "lost" as never })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(c.webhooks.listWebhookDeliveries(HOOK, { limit: 101 })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(c.webhooks.listWebhookDeliveries(HOOK, { since: "x" } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    expect(sent).toEqual([]);
  });

  it("iterWebhookDeliveries: follows next_cursor with limit=100", async () => {
    const pages = [
      { data: [delivery({ id: "d1" })], pagination: { next_cursor: "c2", has_more: true } },
      { data: [delivery({ id: "d2" })], pagination: { next_cursor: null, has_more: false } },
    ];
    const { c, sent } = client(() => jsonResponse(200, pages.shift()));
    const ids: string[] = [];
    for await (const d of c.webhooks.iterWebhookDeliveries(HOOK, { status: "failed" })) ids.push(d.id);
    expect(ids).toEqual(["d1", "d2"]);
    expect(sent.map((s) => s.query)).toEqual([{ limit: "100", status: "failed" }, { limit: "100", status: "failed", cursor: "c2" }]);
  });

  it("getWebhookDelivery: the delivery with its attempts", async () => {
    const attempts = [
      { id: "a1", attempted_at: "2026-12-18T09:00:01Z", http_status: 503, duration_ms: 120, error_class: "http_5xx", resent_by: null },
      { id: "a2", attempted_at: "2026-12-18T09:00:05Z", http_status: 200, duration_ms: 95, error_class: null, resent_by: "0193b6d0-0000-7a3b-8c4d-000000000001" },
    ];
    const { c, sent } = client(() => jsonResponse(200, { data: { ...delivery({ status: "delivered" }), attempts } }));
    const r = await c.webhooks.getWebhookDelivery(HOOK, DELIVERY);
    expect(sent[0]).toMatchObject({ method: "GET", path: `/webhooks/${HOOK}/deliveries/${DELIVERY}` });
    expect(r.data).toEqual({ ...delivery({ status: "delivered" }), attempts });
  });

  it("resendWebhookDelivery: POST .../attempts with no body, 202", async () => {
    const { c, sent } = client(() => jsonResponse(202, { data: { id: DELIVERY, status: "waiting" } }, { location: `/api/v1/webhooks/${HOOK}/deliveries/${DELIVERY}` }));
    expect((await c.webhooks.resendWebhookDelivery(HOOK, DELIVERY)).data).toEqual({ id: DELIVERY, status: "waiting" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", path: `/webhooks/${HOOK}/deliveries/${DELIVERY}/attempts` });
  });

  it("resendWebhookDelivery: 409 while pending or cleared is a ConflictError, sent once", async () => {
    const { c, sent } = client(() => err(409, "CONFLICT"));
    await expect(c.webhooks.resendWebhookDelivery(HOOK, DELIVERY)).rejects.toBeInstanceOf(ConflictError);
    expect(sent).toHaveLength(1);
  });
});

describe("retries", () => {
  // createWebhookSigningSecret is not here: it carries an Idempotency-Key, so it is retried (see "signing secrets").
  it.each([
    ["createLocationWebhook", (c: Client) => c.webhooks.createLocationWebhook(LOC, { url: "https://hooks.example.com/ic", events: ["end_of_call_summary"] })],
    ["testWebhook", (c: Client) => c.webhooks.testWebhook(HOOK)],
    ["resendWebhookDelivery", (c: Client) => c.webhooks.resendWebhookDelivery(HOOK, DELIVERY)],
  ])("%s (POST) is sent once after a 5xx, also with retries on", async (_name, run) => {
    for (const status of [500, 502, 503]) {
      const sent: string[] = [];
      const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
        sent.push(`${init.method} ${new URL(String(input)).pathname}`);
        return err(status, "INTERNAL_ERROR");
      };
      const c = new Client({ apiKey: FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, random: () => 0.5, maxRetries: 3 });
      await expect(run(c)).rejects.toMatchObject({ status });
      expect(sent).toHaveLength(1);
    }
  });

  it("a GET is retried after a 503 (reads are safe to repeat)", async () => {
    let n = 0;
    const fetchFn = async () => (++n === 1 ? err(503, "UNAVAILABLE") : jsonResponse(200, { data: webhook() }));
    const c = new Client({ apiKey: FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, random: () => 0.5, maxRetries: 3 });
    expect((await c.webhooks.getWebhook(HOOK)).data?.id).toBe(HOOK);
    expect(n).toBe(2);
  });
});

describe("the After Call routes are deprecated", () => {
  const resources = readFileSync(new URL("../../src/generated/resources.ts", import.meta.url), "utf8");
  const intelligence = readFileSync(new URL("../../src/intelligence.ts", import.meta.url), "utf8");
  const clientSrc = readFileSync(new URL("../../src/client.ts", import.meta.url), "utf8");
  const docBefore = (src: string, decl: string) => {
    const i = src.indexOf(decl);
    expect(i, decl).toBeGreaterThan(0);
    return src.slice(src.lastIndexOf("/**", i), i);
  };

  it.each([
    ["getAfterCallWebhook", "listLocationWebhooks"],
    ["saveAfterCallWebhook", "createLocationWebhook"],
    ["testAfterCallWebhook", "testWebhook"],
  ])("client.webhooks.%s is @deprecated and names %s", (op, replacement) => {
    const doc = docBefore(resources, `    ${op}: (`);
    expect(doc).toMatch(/@deprecated/);
    expect(doc).toContain(replacement);
  });

  it.each([
    ["getAfterCallWebhook", "listLocationWebhooks"],
    ["setAfterCallWebhook", "createLocationWebhook"],
    ["testAfterCallWebhook", "testWebhook"],
  ])("the %s helpers are @deprecated and name %s", (name, replacement) => {
    for (const doc of [docBefore(intelligence, `  async ${name}(`), docBefore(clientSrc, `  ${name}(`)]) {
      expect(doc).toMatch(/@deprecated/);
      expect(doc).toContain(replacement);
    }
  });

  it("the First Alert webhook helpers are deprecated since First Alert moved onto the webhook routes (IDB-3510)", () => {
    expect(docBefore(intelligence, "  async getFirstAlertWebhook(")).toMatch(/@deprecated Use `client\.webhooks\.listLocationWebhooks/);
  });

  it("the deprecated routes still work", async () => {
    const { c, sent } = client(() => jsonResponse(200, { data: { id: HOOK, location_id: LOC, webhook_url: "https://hooks.example.com/x", enabled: true } }));
    expect((await c.webhooks.getAfterCallWebhook(LOC)).data?.id).toBe(HOOK);
    expect(sent[0]).toMatchObject({ method: "GET", path: `/locations/${LOC}/after-call/automation` });
  });

  it("every new operation is in the operation table", () => {
    for (const id of [
      "listLocationWebhooks", "createLocationWebhook", "getWebhook", "updateWebhook", "deleteWebhook",
      "listWebhookSigningSecrets", "createWebhookSigningSecret", "getWebhookSigningSecret", "testWebhook",
      "listWebhookDeliveries", "getWebhookDelivery", "resendWebhookDelivery",
    ]) expect(OPERATIONS, id).toHaveProperty(id);
  });

  // The published spec (docs IDB-3483): reseller admins, customer admins and location admins for their own
  // locations may use every webhook route; frontline and reseller support logins get 403.
  it("the operation table and types carry the published summaries and who may call each route", () => {
    const published: Record<string, string> = {
      listLocationWebhooks: "List a location's webhooks",
      createLocationWebhook: "Create a location webhook",
      getWebhook: "Read a webhook",
      updateWebhook: "Change a webhook",
      deleteWebhook: "Delete a webhook",
      listWebhookSigningSecrets: "List a webhook's signing secrets",
      createWebhookSigningSecret: "Create a new signing secret",
      getWebhookSigningSecret: "Read a signing secret",
      testWebhook: "Send a test event",
      listWebhookDeliveries: "List a webhook's deliveries",
      getWebhookDelivery: "Read a delivery and its attempts",
      resendWebhookDelivery: "Resend a delivery",
    };
    const ops = OPERATIONS as unknown as Record<string, { summary: string; role: string | null }>;
    for (const [id, summary] of Object.entries(published)) {
      expect(ops[id]!.summary, id).toBe(summary);
      expect(ops[id]!.role, id).toBe("reseller_admin");
    }
    const types = readFileSync(new URL("../../src/generated/openapi.ts", import.meta.url), "utf8");
    expect(types.split("reseller admins, customer admins, and location admins").length - 1).toBe(12);
    expect(types).not.toContain("Needs `calls:write`; frontline logins get 403");
  });
});
