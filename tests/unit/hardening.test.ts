// Review round 3: delivery keys, path arguments, the testing module's strictness, brands, argument types,
// secrets in the fake, required event fields, stale Customers, Retry-After, the write queue.
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { AccountError, InvalidRequestError, WebhookPayloadError, parseAfterCallEvent } from "../../src/index.js";
import { canonicalJson, deliveryKey } from "../../src/webhooks.js";
import { FakeAPI } from "../../src/testing/index.js";
import { UID, fetchFailure, jsonResponse, loginOk, makeClient } from "./mock-fetch.js";
import { person } from "./support.js";
import { readFileSync } from "node:fs";

const sample = () => JSON.parse(readFileSync(new URL("../../examples/after-call-sample.json", import.meta.url), "utf8"));
const BASE = "https://app.intelligence.cloud/api/v1";

/** A client whose every request fails, with a count: nothing may reach it. */
function down() {
  let n = 0;
  const { client } = makeClient(() => {
    n++;
    throw fetchFailure("ECONNREFUSED");
  }, { maxRetries: 0 });
  return { client, count: () => n };
}

// ---------------------------------------------------------------------- 1: delivery keys (RFC 8785)

describe("delivery keys use the RFC 8785 serialisation", () => {
  it.each([
    [1e21, "1e+21"], [1e-7, "1e-7"], [0.000001, "0.000001"], [333333333.33333329, "333333333.3333333"],
    [1e30, "1e+30"], [4.5, "4.5"], [2e-3, "0.002"], [1e-27, "1e-27"], [-0, "0"],
  ])("the number %s is %s", (n, text) => {
    expect(canonicalJson(n)).toBe(text);
  });

  it("raw text forms of one number agree: 1.0, 1E2, -0.0", async () => {
    const key = (n: string) => deliveryKey(`{"alert_id":"a1","n":${n}}`);
    expect(await key("1.0")).toBe(await key("1"));
    expect(await key("1E2")).toBe(await key("100"));
    expect(await key("-0.0")).toBe(await key("0"));
  });

  it("integers beyond 2^53 collapse by rule (the same in every SDK language)", async () => {
    const key = (n: string) => deliveryKey(`{"alert_id":"a1","n":${n}}`);
    expect(await key("9007199254740993")).toBe(await key("9007199254740992"));
  });

  it("keys are sorted by UTF-16 code units and strings keep non-ASCII text", () => {
    expect(canonicalJson({ b: 1, "é": 2, a: 3, "😀": 4, "～": 5 })).toBe('{"a":3,"b":1,"é":2,"😀":4,"～":5}');
    expect(canonicalJson("a\u0001\n\"\\")).toBe('"a\\u0001\\n\\"\\\\"');
  });

  it("refuses a lone surrogate, in a value, a key, raw text or an object", async () => {
    expect(() => canonicalJson("\ud800")).toThrow(WebhookPayloadError);
    expect(() => canonicalJson({ ["\udc00"]: 1 })).toThrow(WebhookPayloadError);
    await expect(deliveryKey('{"alert_id":"a1","t":"\\ud800"}')).rejects.toBeInstanceOf(WebhookPayloadError);
    await expect(deliveryKey({ alert_id: "a1", t: "x\udc00" })).rejects.toBeInstanceOf(WebhookPayloadError);
    await expect(deliveryKey(new Uint8Array([0x7b, 0xff, 0x7d]))).rejects.toBeInstanceOf(WebhookPayloadError); // not UTF-8
  });

  it("refuses a repeated object key, which JSON.parse would hide, and non-finite numbers", async () => {
    await expect(deliveryKey('{"alert_id":"a1","x":1,"x":2}')).rejects.toBeInstanceOf(WebhookPayloadError);
    await expect(deliveryKey('{"alert_id":"a1","o":{"k":1,"\\u006b":2}}')).rejects.toBeInstanceOf(WebhookPayloadError);
    await expect(deliveryKey('{"alert_id":"a1","a":[{"k":1},{"k":2}],"o":{"k":1}}')).resolves.toMatch(/^first_alert:a1:/); // different objects: fine
    expect(() => canonicalJson(Number.NaN)).toThrow(WebhookPayloadError);
    expect(() => canonicalJson(Infinity)).toThrow(WebhookPayloadError);
    await expect(deliveryKey({ alert_id: "a1", n: Infinity })).rejects.toBeInstanceOf(WebhookPayloadError);
    expect(() => parseAfterCallEvent('{"type":"end_of_call_summary","type":"x"}')).toThrow(WebhookPayloadError);
  });
});

// ---------------------------------------------------------------------- 2: path arguments

describe("path arguments", () => {
  const bad = ["..", ".", "", "a/b", "a\\b", "a?x", "a#x", "a%2e", "a b", "a\tb", "a\u0000b", "x".repeat(129)];

  it("a generated method refuses them before any request", async () => {
    const { client, count } = down();
    for (const v of bad) {
      const pending = client.users.deactivateCompanyUser("cid", v); // async: it rejects, it does not throw
      pending.catch(() => undefined);
      expect(pending, v).toBeInstanceOf(Promise);
      await expect(client.users.deactivateCompanyUser("cid", v), JSON.stringify(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.calls.getCall(v)).rejects.toBeInstanceOf(InvalidRequestError);
    }
    expect(count()).toBe(0);
  });

  it("an intelligence helper, an accounts helper and a conversations helper too", async () => {
    const { client, count } = down();
    for (const v of bad) {
      await expect(client.intelligence.getCall(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.intelligence.getTranscript(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.intelligence.listTopicCalls(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.accounts.removeUser("cid", v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.accounts.getCustomer(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.accounts.removeUser(v, "u1")).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.conversations.brief(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.conversations.transcript(v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.conversations.alert(v)).rejects.toBeInstanceOf(InvalidRequestError);
    }
    expect(count()).toBe(0);
  });

  it("a plain id still goes through, URL-safe", async () => {
    const urls: string[] = [];
    const { client } = makeClient((r) => {
      urls.push(r.method + " " + r.path);
      return r.path.endsWith("/auth/login") ? loginOk() : jsonResponse(200, { data: {} });
    });
    await client.calls.getCall("0193b6d0-1e2f-7a3b-8c4d-5e6f7a8b9c01");
    expect(urls.at(-1)).toBe("GET /calls/0193b6d0-1e2f-7a3b-8c4d-5e6f7a8b9c01");
  });
});

// ---------------------------------------------------------------------- 3 + 9: the fake

describe("the testing module", () => {
  const call = (api: FakeAPI, method: string, path: string, params?: Record<string, string>, body?: unknown) =>
    api.fetch(`${BASE}${path}${params ? "?" + new URLSearchParams(params) : ""}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });

  it.each([
    ["/calls", { limit: "+5" }], ["/calls", { limit: "5_0" }], ["/calls", { limit: "05" }], ["/calls", { limit: " 5" }], ["/calls", { limit: "5.0" }],
    ["/calls", { company_id: "0123456789abcdef0123456789abcdef" }], ["/calls", { company_id: "{01234567-89ab-cdef-0123-456789abcdef}" }],
    ["/calls", { date_from: "2026-11-01T10:00Z" }], ["/calls", { date_from: "2026-11-01 10:00:00+00:00" }], ["/calls", { date_from: "2026-11-01T10:00:00+0000" }],
    ["/calls", { date_from: "2026-02-30T10:00:00Z" }], ["/calls", { date_from: "2026-11-01T25:00:00Z" }], ["/calls", { date_from: "2026-11-01T10:00:00+25:00" }],
    ["/tasks", { due_on: "2026-02-30" }], ["/tasks", { due_on: "2026-1-5" }], ["/tasks", { due_on: "20261105" }],
  ])("refuses %s %j", async (path, params) => {
    const r = await call(new FakeAPI(), "GET", path, params as Record<string, string>);
    expect(r.status).toBe(400);
  });

  it.each([
    ["/calls", { limit: "5" }], ["/calls", { company_id: "01234567-89ab-cdef-0123-456789abcdef" }],
    ["/calls", { date_from: "2026-11-01T10:00:00Z" }], ["/calls", { date_from: "2026-11-01T10:00:00.123+05:30" }], ["/tasks", { due_on: "2026-02-28" }], ["/tasks", { due_on: "2028-02-29" }],
  ])("accepts %s %j past the format check", async (path, params) => {
    const r = await call(new FakeAPI(), "GET", path, params as Record<string, string>);
    expect([400, 401].includes(r.status) ? r.status : 0).not.toBe(400); // 401: no sign-in, but the values were not refused
  });

  it("the request log and every printed form hide keys and passwords, at any depth", async () => {
    const api = new FakeAPI({ strict: false }); // strict mode knows only one connector type; this one nests a password
    const s = await api.seedCustomer({ people: false });
    const admin = api.client({ role: "admin" });
    const team = { name: "Riverbend - West", street: "1 Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" };
    await admin.accounts.addTeam(s.customer, team, sdk.ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend9.example.com", "KEY-SHOULD-NOT-SHOW"));
    await admin.accounts.addTeam(s.customer, { ...team, name: "Riverbend - North" }, new sdk.ConnectorSpec("examplepbx", { host: "h", domain: "d2", auth: { deep: { password: "PASSWORD-SHOULD-NOT-SHOW" } } }));
    const forms = [JSON.stringify(api.requests), inspect(api.requests, { depth: null }), inspect(api, { depth: null }), JSON.stringify(api), inspect(api.requests.map((r) => r.body), { depth: null })].join("\n");
    expect(forms).not.toContain("KEY-SHOULD-NOT-SHOW");
    expect(forms).not.toContain("PASSWORD-SHOULD-NOT-SHOW");
    const created = api.requests.filter((r) => r.operation === "createConnector");
    expect(created.length).toBeGreaterThanOrEqual(2);
    expect(created[0]!.body.config.api_key).toBe("***");
    expect(created[0]!.body.config.domain).toBe("riverbend9.example.com");
  });
});

// ---------------------------------------------------------------------- 5: brands across copies

describe("error brands", () => {
  const b = (n: string) => Symbol.for(`intelligence-cloud.error.${n}`);
  it("an error from another copy of the classes passes instanceof, and the tree is honoured", () => {
    const base = { [b("IntelligenceCloudError")]: true };
    const api = Object.create(base, { [b("ApiError")]: { value: true } });
    const notFound = Object.create(Object.create(api, { [b("NotFoundError")]: { value: true } }));
    expect(notFound instanceof sdk.NotFoundError).toBe(true);
    expect(notFound instanceof sdk.ApiError).toBe(true);
    expect(notFound instanceof sdk.IntelligenceCloudError).toBe(true);
    expect(notFound instanceof sdk.ConflictError).toBe(false);
    expect(notFound instanceof sdk.InvalidRequestError).toBe(false);
    expect({} instanceof sdk.IntelligenceCloudError).toBe(false);
    expect((null as unknown) instanceof sdk.ApiError).toBe(false);
    expect(new sdk.NotFoundError(404, null, "x") instanceof sdk.ApiError).toBe(true);
    expect(new sdk.NotFoundError(404, null, "x") instanceof sdk.ConflictError).toBe(false);
    expect(new sdk.InvalidRequestError("x") instanceof sdk.FilterError).toBe(true);
  });
});

// ---------------------------------------------------------------------- 8: argument types

describe("wrong-typed arguments", () => {
  it("never reach the network", async () => {
    const { client, count } = down();
    const conv = client.conversations;
    const weird = [Number.NaN, Infinity, true, {}, { toString: () => "5555550142" }, new Date(Number.NaN), 5555550142, ["a"]];
    for (const v of weird) {
      await expect(conv.callerHistory(v as never), String(typeof v)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(conv.calls({ search: v as never })).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(conv.calls({ number: v as never })).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.intelligence.searchCalls({ phone: v as never })).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.accounts.addBaseUser("c1", person(1), { team: v as never, line: "2101" })).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.accounts.addBaseUser("c1", person(1), { team: "t", line: v as never })).rejects.toBeInstanceOf(InvalidRequestError);
    }
    await expect(client.accounts.addBaseUser("c1", person(1), { team: { locationId: 5 } as never, line: "2101" })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(conv.calls({ search: "x".repeat(201) })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(client.accounts.addBaseUser("c1", { ...person(1), firstName: "x".repeat(300) }, { team: "t", line: "2101" })).rejects.toBeInstanceOf(InvalidRequestError);
    expect(count()).toBe(0);
  });
});

// ---------------------------------------------------------------------- 10: required event fields

describe("parseAfterCallEvent refuses what the published event marks required", () => {
  const mutate = (f: (e: any) => void) => {
    const e = sample();
    f(e);
    return e;
  };
  it.each([
    ["no is_test", (e: any) => delete e.is_test],
    ["is_test as a string", (e: any) => (e.is_test = "yes")],
    ["no version", (e: any) => delete e.version],
    ["version as a number", (e: any) => (e.version = 1)],
    ["no location_id", (e: any) => delete e.location_id],
    ["no timestamp", (e: any) => delete e.timestamp],
    ["no call", (e: any) => delete e.call],
    ["call as a list", (e: any) => (e.call = [])],
    ["no location", (e: any) => delete e.location],
    ["no call.id", (e: any) => delete e.call.id],
    ["call.id as a number", (e: any) => (e.call.id = 5)],
    ["no call_type", (e: any) => delete e.call.call_type],
    ["duration as a string", (e: any) => (e.call.duration_seconds = "184")],
    ["duration with a fraction", (e: any) => (e.call.duration_seconds = 1.5)],
    ["no call_date", (e: any) => delete e.call.call_date],
  ])("refuses %s", (_n, f) => {
    expect(() => parseAfterCallEvent(mutate(f))).toThrow(WebhookPayloadError);
  });
  it("accepts a timestamp or call_date string that is not a date (the schema only says string)", () => {
    expect(() => parseAfterCallEvent(mutate((e) => (e.timestamp = "yesterday")))).not.toThrow();
    expect(() => parseAfterCallEvent(mutate((e) => (e.call.call_date = "2026-02-30")))).not.toThrow();
  });
  it("accepts the sample, and an event without a summary or a platform", () => {
    expect(() => parseAfterCallEvent(sample())).not.toThrow();
    expect(() => parseAfterCallEvent(mutate((e) => { delete e.summary; delete e.call.platform; }))).not.toThrow();
  });
});

// ---------------------------------------------------------------------- 11: a stale Customer

describe("a passed Customer can be stale", () => {
  it("a team added elsewhere is picked up, and the object is updated in place", async () => {
    const api = new FakeAPI();
    const seeded = await api.seedCustomer({ people: false });
    const stale = seeded.customer;
    const first = stale.teams[0]!;
    const other = api.client({ role: "admin" });
    await other.accounts.addTeam(stale.companyId, { name: "Riverbend - East", street: "9 Lake St", city: "Springfield", state: "IL", country: "US", zipcode: "62702", vertical: "service-providers" }, sdk.ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend-east.example.com", "k"));
    expect(stale.teams.length).toBe(1);
    const out = await api.client({ role: "admin" }).accounts.activateAlerts(stale);
    expect(stale.teams.length).toBe(2);
    expect(stale.teams[0]).toBe(first); // same object, updated in place
    expect(out.switchedOn.length).toBe(2); // each team's Low Sentiment rule (the phrase alerts are still pending)
    expect(api._rules.size).toBe(2);
    expect([...api._rules.values()].every((r) => r.enabled)).toBe(true);
  });

  it("a team stopped elsewhere leaves the object", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ teams: 2, people: false });
    api._locations.get(s.customer.teams[1]!.locationId).is_active = false;
    await api.client({ role: "admin" }).accounts.licenseReport(s.customer);
    expect(s.customer.teams.length).toBe(1);
  });

  it("a Customer carrying a location of another company is refused, before any write", async () => {
    const api = new FakeAPI();
    const a = await api.seedCustomer({ people: false });
    const b = { ...a.customer, teams: [{ ...a.customer.teams[0]!, locationId: "00000000-0000-4000-8000-0000000000ff" }] };
    api.resetLog();
    await expect(api.client({ role: "admin" }).accounts.activateAlerts(b)).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writes).toEqual([]);
  });

  it("group and rule ids come from a live listing, not from the object", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: false });
    const t = s.customer.teams[0]!;
    const real = { ...t.groups };
    t.groups.upsetCustomers = "bogus-group";
    t.groups.customerThreats = "bogus-group-2";
    const admin = api.client({ role: "admin" });
    const m = await admin.accounts.addBaseManager(s.customer, person(7), { teams: [t], line: "2201", invite: false });
    expect(api.groupMembers(t.locationId, "Upset Customers")).toContain(m.userId);
    expect(api.groupMembers(t.locationId, "Customer Threats")).toContain(m.userId);
    expect(t.groups).toEqual(real); // the object is corrected too
  });
});

// ---------------------------------------------------------------------- 12: Retry-After

describe("Retry-After", () => {
  const waits = async (value: string | null) => {
    let n = 0;
    const { client, sleeps } = makeClient((r) => {
      if (r.path.endsWith("/auth/login")) return loginOk();
      return ++n === 1 ? jsonResponse(429, {}, value === null ? {} : { "retry-after": value }) : jsonResponse(200, { data: { id: UID } });
    });
    await client.account.getMe();
    return sleeps;
  };
  it("plain decimal seconds are used", async () => {
    expect(await waits("5")).toEqual([5000]);
    expect(await waits("5.5")).toEqual([5500]);
    expect(await waits("0")).toEqual([0]);
  });
  it.each(["1e2", "+5", "-5", "5s", "0x10", "Wed, 21 Oct 2026 07:28:00 GMT", "Infinity", "NaN", ".5", "5.", "1234567890"])("%j is treated as absent (backoff)", async (v) => {
    const s = await waits(v);
    expect(s).toEqual([625]); // 0.5 s + 0.25 * 0.5 s with random 0.5
  });
});

// ---------------------------------------------------------------------- 13: the write queue

describe("the write queue", () => {
  it("a bad argument is refused at once, not after earlier helpers finish", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let gated = false;
    const c = new sdk.Client({
      email: "admin.0@example.com",
      password: "pw",
      sleep: async () => {},
      fetch: async (input, init) => {
        if (!gated && (init?.method ?? "GET") === "POST" && String(input).endsWith("/users")) {
          gated = true;
          await gate; // the first helper's write waits here
        }
        return api.fetch(input, init);
      },
    });
    const first = c.accounts.addBaseUser(s.customer, person(1), { team: s.customer.teams[0]!, line: "2101", invite: false });
    await new Promise((r) => setTimeout(r, 20));
    const started = Date.now();
    const bad = await c.accounts.addBaseUser(s.customer, person(2), { team: s.customer.teams[0]!, line: "" }).catch((e) => e);
    expect(bad).toBeInstanceOf(InvalidRequestError);
    expect(Date.now() - started).toBeLessThan(500); // not waiting for `first`
    release();
    expect((await first).lines).toEqual(["2101"]);
  });
});

void AccountError;
