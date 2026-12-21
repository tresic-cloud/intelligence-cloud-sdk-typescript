// First Alert on the webhook model (IDB-3510; platform IDB-3067, design Appendix B): the fired rules, the
// restricted body and the recipient in First Alert and After Call events, the personal webhook routes,
// 422 WEBHOOK_OWNER_NOT_ELIGIBLE, and the deprecation of the First Alert configuration's webhook methods.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiKeyNotAllowedError,
  Client,
  FirstAlertEvent,
  InvalidRequestError,
  ValidationError,
  isRestricted,
  parseAfterCallEvent,
  parseFirstAlertEvent,
  upsertKey,
} from "../../src/index.js";
import { canonicalJson, deliveryKey, isUnknownEvent } from "../../src/webhooks.js";
import { FAKE_API_KEY } from "../../src/testing/index.js";
import { jsonResponse, loginOk, makeClient } from "./mock-fetch.js";

const LOC = "0193b6c2-6b29-7a51-b0e4-1c8f3d5e7a02";
const USER = "0193b6c2-8b2f-7a51-b0e4-1c8f3d5e7a03";
const HOOK = "0193f1c2-0a1b-7c2d-8e3f-4a5b6c7d8e90";
const ALERT = "0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const CALL = "0195a1b2-0000-7e5f-8a9b-0c1d2e3f4a5c";
const COMPANY = "41aa0000-0000-7000-8000-000000000001";
const CONNECTOR = "c09d0000-0000-7000-8000-000000000002";
const RULE_1 = "0195a1b2-1111-7e5f-8a9b-0c1d2e3f4a5d";
const RULE_2 = "0195a1b2-2222-7e5f-8a9b-0c1d2e3f4a5e";
const WHSEC = "whsec_" + "A".repeat(43) + "=";

// Design Appendix B: a First Alert event sent to a personal webhook (ids made concrete).
const PERSONAL_FA = {
  version: "1.0",
  type: "first_alert_triggered",
  is_test: false,
  timestamp: "2026-12-18T09:00:00Z",
  recipient: { user_id: USER },
  location: { id: LOC, company_id: COMPANY, connector_id: CONNECTOR },
  alert: {
    id: ALERT,
    status: "open",
    created_at: "2026-12-18T09:00:00Z",
    link: `https://app.partner.example.com/first-alert-copilot/alerts/${ALERT}`,
    rule_name: "Unhappy customer",
    rules: [
      { id: RULE_1, name: "Unhappy customer", priority: "high", matched: ["Sentiment < -40", 'Keyword = "cancel"'] },
      { id: RULE_2, name: "Cancellation", priority: "medium", matched: ['Keyword = "cancel"'] },
    ],
  },
  call: {
    id: CALL,
    caller_name: "Jane Doe",
    caller_number: "+15551234567",
    callee_name: "Front desk",
    callee_number: "201",
    direction: "inbound",
    duration_seconds: 312,
    started_at: "2026-12-18T08:52:10Z",
  },
  sentiment: { label: "negative", score: -55 },
  summary: { subject: "Billing complaint", text: "The caller asked to cancel." },
  keywords: ["cancel", "refund"],
  topics: ["Billing"],
};

// Design Appendix B: the same event for a company whose email content policy is restricted.
const RESTRICTED_FA = {
  version: "1.0",
  type: "first_alert_triggered",
  is_test: false,
  content: "restricted",
  timestamp: "2026-12-18T09:00:00Z",
  recipient: { user_id: USER },
  location: { id: LOC, company_id: COMPANY, connector_id: CONNECTOR },
  alert: {
    id: ALERT,
    status: "open",
    created_at: "2026-12-18T09:00:00Z",
    link: `https://app.partner.example.com/first-alert-copilot/alerts/${ALERT}`,
    rule_name: "Unhappy customer",
    rules: [{ id: RULE_1, name: "Unhappy customer", priority: "high" }],
  },
  call: { id: CALL, direction: "inbound", duration_seconds: 312, started_at: "2026-12-18T08:52:10Z" },
};

const { recipient: _r, ...LOCATION_FA } = PERSONAL_FA;

// The shape the parser read before First Alert moved onto the webhook model.
const OLD_FA = { alert_id: ALERT, rule_name: "Customer Threat", location_id: LOC, call_id: CALL, timestamp: "2026-11-02T16:46:12Z" };

const AFTER_CALL = {
  version: "1.0",
  type: "end_of_call_summary",
  is_test: false,
  location_id: LOC,
  timestamp: "2026-11-02T16:46:12Z",
  call: { id: CALL, caller_name: "Morgan Diaz", caller_number: "+15555550142", call_type: "inbound", duration_seconds: 284, call_date: "2026-11-02" },
  summary: { text: "Car not ready.", sentiment: "negative" },
  location: { id: LOC, company_id: COMPANY, connector_id: CONNECTOR },
};

const sha = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");

describe("First Alert events", () => {
  it("parses the personal body: everything read before, plus rules, recipient and content", () => {
    const ev = parseFirstAlertEvent(JSON.stringify(PERSONAL_FA));
    expect([ev.alertId, ev.rule, ev.locationId, ev.callId]).toEqual([ALERT, "Unhappy customer", LOC, CALL]);
    expect(ev.timestamp?.toISOString()).toBe("2026-12-18T09:00:00.000Z");
    expect(ev.isTest).toBe(false);
    expect(ev.raw).toEqual(PERSONAL_FA);
    expect(ev.rules).toEqual([
      { id: RULE_1, name: "Unhappy customer", priority: "high", matched: ["Sentiment < -40", 'Keyword = "cancel"'] },
      { id: RULE_2, name: "Cancellation", priority: "medium", matched: ['Keyword = "cancel"'] },
    ]);
    expect(ev.recipient).toEqual({ userId: USER });
    expect(ev.content).toBe("full");
    expect(ev.restricted).toBe(false);
    expect(isRestricted(ev)).toBe(false);
    // printing still shows only the alert id and time
    expect(String(ev)).toBe(`FirstAlertEvent(alertId='${ALERT}', timestamp='2026-12-18T09:00:00Z')`);
    expect(JSON.stringify(ev)).not.toContain("Jane");
    expect(JSON.stringify(ev)).not.toContain(USER);
  });

  it("parses the restricted body", () => {
    const ev = parseFirstAlertEvent(new TextEncoder().encode(JSON.stringify(RESTRICTED_FA)));
    expect(ev.content).toBe("restricted");
    expect(ev.restricted).toBe(true);
    expect(isRestricted(ev)).toBe(true);
    expect([ev.alertId, ev.rule, ev.callId]).toEqual([ALERT, "Unhappy customer", CALL]);
    expect(ev.rules).toEqual([{ id: RULE_1, name: "Unhappy customer", priority: "high", matched: [] }]);
    expect(ev.recipient).toEqual({ userId: USER });
  });

  it("a location body has no recipient", () => {
    const ev = parseFirstAlertEvent(LOCATION_FA);
    expect(ev.recipient).toBeNull();
    expect(ev.content).toBe("full");
    expect(ev.rules).toHaveLength(2);
    expect(ev.locationId).toBe(LOC);
  });

  it("the old shape parses as before, with the same keys", async () => {
    const ev = parseFirstAlertEvent(JSON.stringify(OLD_FA));
    expect([ev.alertId, ev.rule, ev.locationId, ev.callId]).toEqual([ALERT, "Customer Threat", LOC, CALL]);
    expect(ev.timestamp?.toISOString()).toBe("2026-11-02T16:46:12.000Z");
    expect(ev.rules).toEqual([]);
    expect(ev.recipient).toBeNull();
    expect(ev.content).toBe("full");
    expect(ev.raw).toEqual(OLD_FA);
    expect(await deliveryKey(ev)).toBe(`first_alert:${ALERT}:${sha(OLD_FA)}`);
    expect(upsertKey(JSON.stringify(OLD_FA))).toBe(ALERT);
    // the constructor still takes the fields it took; the new ones default
    const made = new FirstAlertEvent({ alertId: ALERT });
    expect([made.rules, made.recipient, made.content]).toEqual([[], null, "full"]);
  });

  it("skips rule entries that are not objects and reads wrong types as null", () => {
    const body = structuredClone(PERSONAL_FA) as any;
    body.alert.rules = ["not an object", null, { id: 7, name: "", priority: null, matched: ["ok", 3, null] }, { name: "Only a name" }];
    expect(parseFirstAlertEvent(body).rules).toEqual([
      { id: null, name: null, priority: null, matched: ["ok"] },
      { id: null, name: "Only a name", priority: null, matched: [] },
    ]);
    body.alert.rules = { not: "a list" };
    expect(parseFirstAlertEvent(body).rules).toEqual([]);
  });

  it("odd recipient and content values", () => {
    for (const recipient of [{}, { user_id: 5 }, { user_id: "a/b" }, "u", null]) {
      expect(parseFirstAlertEvent({ ...PERSONAL_FA, recipient }).recipient).toBeNull();
    }
    for (const [content, expected] of [[null, "full"], [3, "full"], ["full", "full"], ["restricted", "restricted"], ["summary_only", "summary_only"]] as const) {
      const ev = parseFirstAlertEvent({ ...PERSONAL_FA, content });
      expect(ev.content).toBe(expected);
      expect(ev.restricted).toBe(expected === "restricted");
    }
  });
});

describe("After Call events", () => {
  it("a personal event carries recipient", () => {
    const ev = parseAfterCallEvent(JSON.stringify({ ...AFTER_CALL, recipient: { user_id: USER } }));
    if (isUnknownEvent(ev)) throw new Error("unexpected");
    expect(ev.recipient).toEqual({ user_id: USER });
    expect(ev.content).toBeUndefined();
    expect(isRestricted(ev)).toBe(false);
  });

  it("a restricted event", () => {
    const { summary: _s, ...rest } = AFTER_CALL;
    const { caller_name: _n, caller_number: _c, ...call } = AFTER_CALL.call;
    const ev = parseAfterCallEvent({ ...rest, call, content: "restricted", recipient: { user_id: USER } });
    if (isUnknownEvent(ev)) throw new Error("unexpected");
    expect(ev.content).toBe("restricted");
    expect(isRestricted(ev)).toBe(true);
    expect(ev.summary).toBeUndefined();
    expect(ev.call.caller_name).toBeUndefined();
  });

  it("a location event and its key are unchanged", async () => {
    const ev = parseAfterCallEvent(AFTER_CALL);
    if (isUnknownEvent(ev)) throw new Error("unexpected");
    expect(ev).toEqual(AFTER_CALL);
    expect("recipient" in ev).toBe(false);
    expect(await deliveryKey(ev)).toBe(`end_of_call_summary:${LOC}:${CALL}:${sha(AFTER_CALL)}`);
  });
});

// ---------------------------------------------------------------- personal webhook routes

const userHook = (extra: Record<string, unknown> = {}) => ({
  id: HOOK,
  owner: { type: "user", user_id: USER },
  url: "https://hooks.example.com/me/abc",
  events: ["first_alert_triggered"],
  enabled: true,
  receiver_drops_duplicates: false,
  signing_secret_last4: "Qx9a",
  created_at: "2026-12-21T09:00:00Z",
  updated_at: "2026-12-21T09:00:00Z",
  ...extra,
});

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

function keyClient(handler: (r: Sent) => Response) {
  const sent: Sent[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const r: Sent = { method: init.method ?? "GET", path: new URL(String(input)).pathname.replace(/^\/api\/v1/, ""), body: init.body ? JSON.parse(String(init.body)) : undefined };
    sent.push(r);
    return handler(r);
  };
  const c = new Client({ apiKey: FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, random: () => 0.5 });
  return { c, sent };
}

const refuse = () =>
  jsonResponse(422, { error: { code: "WEBHOOK_OWNER_NOT_ELIGIBLE", message: "Personal webhooks are available to frontline users only.", request_id: "rq" } });

describe("personal webhooks", () => {
  it("an admin lists and creates a person's webhooks", async () => {
    const { c, sent } = keyClient((r) =>
      r.method === "GET"
        ? jsonResponse(200, { data: [userHook({ internal_note: "x" })] })
        : jsonResponse(201, { data: userHook({ url: (r.body as any).url, signing_secret: WHSEC }) }, { location: `/api/v1/webhooks/${HOOK}` }),
    );
    const list = await c.webhooks.listUserWebhooks(LOC, USER);
    expect(sent[0]).toMatchObject({ method: "GET", path: `/locations/${LOC}/users/${USER}/webhooks` });
    expect(list.data).toEqual([userHook()]); // an undocumented field is dropped
    const made = await c.webhooks.createUserWebhook(LOC, USER, { url: "https://hooks.example.com/me/new", events: ["first_alert_triggered"] });
    expect(sent[1]).toEqual({ method: "POST", path: `/locations/${LOC}/users/${USER}/webhooks`, body: { url: "https://hooks.example.com/me/new", events: ["first_alert_triggered"] } });
    expect(made.data?.signing_secret).toBe(WHSEC);
    expect(made.data?.owner).toEqual({ type: "user", user_id: USER });
  });

  it("a signed-in person lists and creates their own", async () => {
    const { client, requests } = makeClient((r) => {
      if (r.path === "/auth/login") return loginOk();
      if (r.method === "GET") return jsonResponse(200, { data: [userHook()] });
      return jsonResponse(201, { data: userHook({ events: ["end_of_call_summary"], signing_secret: WHSEC }) });
    }, { quietDeprecations: true });
    const mine = await client.webhooks.listMyWebhooks();
    const get = requests.find((r) => r.path === "/me/webhooks" && r.method === "GET")!;
    expect(get.headers.authorization).toBe("Bearer A1");
    expect(mine.data?.[0]?.owner?.type).toBe("user");
    const made = await client.webhooks.createMyWebhook({ url: "https://hooks.example.com/me/mine", events: ["end_of_call_summary"], receiver_drops_duplicates: true });
    const post = requests.find((r) => r.path === "/me/webhooks" && r.method === "POST")!;
    expect(post.body).toEqual({ url: "https://hooks.example.com/me/mine", events: ["end_of_call_summary"], receiver_drops_duplicates: true });
    expect(made.data?.signing_secret).toBe(WHSEC);
  });

  it("refuses /me/webhooks with an API key before sending", async () => {
    const { c, sent } = keyClient(() => jsonResponse(200, { data: [] }));
    const list = await c.webhooks.listMyWebhooks().catch((e) => e);
    expect(list).toBeInstanceOf(ApiKeyNotAllowedError);
    expect(list.operation).toBe("GET /me/webhooks");
    const made = await c.webhooks.createMyWebhook({ url: "https://hooks.example.com/x", events: ["first_alert_triggered"] }).catch((e) => e);
    expect(made).toBeInstanceOf(ApiKeyNotAllowedError);
    expect(made.operation).toBe("POST /me/webhooks");
    expect(sent).toEqual([]);
  });

  it("checks ids before sending", async () => {
    const { c, sent } = keyClient(() => jsonResponse(200, { data: [] }));
    await expect(c.webhooks.listUserWebhooks(LOC, "../x")).rejects.toBeInstanceOf(InvalidRequestError);
    expect(sent).toEqual([]);
  });

  it("422 WEBHOOK_OWNER_NOT_ELIGIBLE is a ValidationError with its code, and a create is sent once", async () => {
    const { c, sent } = keyClient(refuse);
    const e = await c.webhooks.createUserWebhook(LOC, USER, { url: "https://hooks.example.com/a", events: ["first_alert_triggered"] }).catch((x) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect([e.status, e.code, e.requestId]).toEqual([422, "WEBHOOK_OWNER_NOT_ELIGIBLE", "rq"]);
    expect(sent).toHaveLength(1);
    const { client } = makeClient((r) => (r.path === "/auth/login" ? loginOk() : refuse()), { quietDeprecations: true });
    const e2 = await client.webhooks.createMyWebhook({ url: "https://hooks.example.com/a", events: ["first_alert_triggered"] }).catch((x) => x);
    expect(e2).toBeInstanceOf(ValidationError);
    expect(e2.code).toBe("WEBHOOK_OWNER_NOT_ELIGIBLE");
  });
});

// ---------------------------------------------------------------- deprecated First Alert webhook methods

type Warn = [string, { type: string; code: string }];

afterEach(() => {
  vi.restoreAllMocks();
});

async function freshFa() {
  vi.resetModules();
  const sdk = await import("../../src/index.js");
  const testing = await import("../../src/testing/index.js");
  const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const sent: string[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    sent.push(`${init.method ?? "GET"} ${path}`);
    const body = path.endsWith("/test-webhook")
      ? { data: { success: true, status_code: 204 } }
      : { data: { webhook_url: "https://hooks.example.com/fa", connector_mappings: [] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new sdk.Client({ apiKey: testing.FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {} });
  const warnings = () => (spy.mock.calls as unknown as Warn[]).filter((w) => w[1]?.code === "IC_FIRST_ALERT_WEBHOOK");
  return { client, sent, warnings };
}

describe("the First Alert configuration's webhook methods warn at run time", () => {
  it.each([
    ["client.intelligence.getFirstAlertWebhook", (c: any) => c.intelligence.getFirstAlertWebhook(LOC), "client.webhooks.listLocationWebhooks"],
    ["client.intelligence.setFirstAlertWebhook", (c: any) => c.intelligence.setFirstAlertWebhook(LOC, "https://hooks.example.com/fa2"), "client.webhooks.createLocationWebhook"],
    ["client.intelligence.testFirstAlertWebhook", (c: any) => c.intelligence.testFirstAlertWebhook(LOC), "client.webhooks.testWebhook"],
    ["client.getFirstAlertWebhook", (c: any) => c.getFirstAlertWebhook(LOC), "client.webhooks.listLocationWebhooks"],
    ["client.setFirstAlertWebhook", (c: any) => c.setFirstAlertWebhook(LOC, null), "client.webhooks.createLocationWebhook"],
    ["client.testFirstAlertWebhook", (c: any) => c.testFirstAlertWebhook(LOC), "client.webhooks.testWebhook"],
    ["client.firstAlert.testFirstAlertWebhook", (c: any) => c.firstAlert.testFirstAlertWebhook(LOC, { url: "https://hooks.example.com/fa" }), "client.webhooks.testWebhook"],
    ["client.firstAlert.setWebhookUrl", (c: any) => c.firstAlert.setWebhookUrl(LOC, "https://hooks.example.com/fa2"), "client.webhooks.createLocationWebhook"],
  ])("%s still works and warns once", async (name, run, replacement) => {
    const { client, sent, warnings } = await freshFa();
    await run(client);
    await run(client);
    expect(sent.every((s) => s.includes("/first-alert/config"))).toBe(true);
    const w = warnings();
    expect(w).toHaveLength(1); // once per method per process, and nothing for what it calls underneath
    expect(w[0]![0]).toContain(`${name} is deprecated`);
    expect(w[0]![0]).toContain(replacement);
    expect(w[0]![0]).toContain("first_alert_triggered");
    expect(w[0]![0]).toContain("no sooner than 90 days after the notice");
    expect(w[0]![0]).not.toContain("5 April 2027");
    expect(w[0]![1]).toEqual({ type: "DeprecationWarning", code: "IC_FIRST_ALERT_WEBHOOK" });
  });

  it("the monitored-number helpers and the configuration read do not warn", async () => {
    const { client, warnings } = await freshFa();
    await client.firstAlert.getFirstAlertConfig(LOC);
    await client.firstAlert.addMonitoredNumbers(LOC, CONNECTOR, ["2101"]);
    expect(warnings()).toEqual([]);
  });

  it("quietDeprecations silences them", async () => {
    vi.resetModules();
    const sdk = await import("../../src/index.js");
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const fetchFn = async () => new Response(JSON.stringify({ data: { webhook_url: null, connector_mappings: [] } }), { status: 200, headers: { "content-type": "application/json" } });
    const c = new sdk.Client({ apiKey: FAKE_API_KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, quietDeprecations: true });
    await c.intelligence.getFirstAlertWebhook(LOC);
    expect((spy.mock.calls as unknown as Warn[]).filter((w) => w[1]?.code === "IC_FIRST_ALERT_WEBHOOK")).toEqual([]);
  });
});
