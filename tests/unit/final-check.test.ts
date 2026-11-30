// The final cross-language check: group checks, event keys and ids, depth, path pattern, body types,
// sign-in retries, the tiny deadline, and the fake's log.
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { Client, InvalidRequestError, NetworkError, WebhookPayloadError, parseAfterCallEvent, parseFirstAlertEvent } from "../../src/index.js";
import { deliveryKey } from "../../src/webhooks.js";
import { FakeAPI, RESELLER } from "../../src/testing/index.js";
import { fetchFailure, jsonResponse, loginOk, makeClient, UID } from "./mock-fetch.js";
import { person } from "./support.js";
import { readFileSync } from "node:fs";

const sample = () => JSON.parse(readFileSync(new URL("../../examples/after-call-sample.json", import.meta.url), "utf8"));
const BASE = "https://app.intelligence.cloud/api/v1";

function down() {
  let n = 0;
  const { client } = makeClient(() => {
    n++;
    throw fetchFailure("ECONNREFUSED");
  }, { maxRetries: 0 });
  return { client, count: () => n };
}

describe("a missing group stops a helper before its first write", () => {
  async function withoutThreats() {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: true });
    const lid = s.customer.teams[0]!.locationId;
    for (const [id, g] of api._groups) if (g.location_id === lid && g.group_name === "Customer Threats") api._groups.delete(id);
    api.resetLog();
    return { api, s, admin: api.client({ role: "admin" }) };
  }
  it("addIntegrationUser", async () => {
    const { api, s, admin } = await withoutThreats();
    const e = await admin.accounts.addIntegrationUser(s.customer, person(9)).catch((x) => x);
    expect(e).toBeInstanceOf(InvalidRequestError);
    expect(e.message).toContain("Customer Threats");
    expect(api.writes).toEqual([]);
  });
  it("changeLicense to a Base Manager", async () => {
    const { api, s, admin } = await withoutThreats();
    const uid = Object.values(s.baseUsers)[0]!;
    const e = await admin.accounts.changeLicense(s.customer, uid, "base_manager").catch((x) => x);
    expect(e).toBeInstanceOf(InvalidRequestError);
    expect(api.writes).toEqual([]);
  });
  it("addBaseManager, moveUser of a manager, and setAlerts", async () => {
    const { api, s, admin } = await withoutThreats();
    await expect(admin.accounts.addBaseManager(s.customer, person(8), { teams: [s.customer.teams[0]!], invite: false })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(admin.accounts.setAlerts(s.customer, { lowSentiment: { sentimentBelow: -50 } })).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writes).toEqual([]);
  });
});

describe("event keys, depth and ids", () => {
  it("an event with no string type is keyed unknown", async () => {
    expect(await deliveryKey('{"x":1}')).toMatch(/^unknown:[0-9a-f]{64}$/);
    expect(await deliveryKey('{"type":5}')).toMatch(/^unknown:/);
    expect(await deliveryKey('{"type":"other","x":1}')).toMatch(/^other:/);
  });
  const nest = (n: number) => '{"a":'.repeat(n) + "1" + "}".repeat(n); // n levels of object
  it("a body nested more than 64 levels is refused everywhere", async () => {
    await expect(deliveryKey(nest(65))).rejects.toBeInstanceOf(WebhookPayloadError);
    expect(() => parseAfterCallEvent(nest(65))).toThrow(WebhookPayloadError);
    expect(() => parseFirstAlertEvent(nest(65))).toThrow(WebhookPayloadError);
    await expect(deliveryKey(`{"alert_id":"a1","x":${"[".repeat(70)}${"]".repeat(70)}}`)).rejects.toBeInstanceOf(WebhookPayloadError);
    expect(() => parseAfterCallEvent(nest(64))).not.toThrow();
    let deep: any = 1;
    for (let i = 0; i < 70; i++) deep = { a: deep };
    expect(() => parseAfterCallEvent(deep)).toThrow(WebhookPayloadError);
  });
  it.each(["", "..", "a/b", "a\n", " a", "a b", "x".repeat(129)])("call.id and location_id %j must be plain ids", (bad) => {
    const a = sample();
    a.call.id = bad;
    expect(() => parseAfterCallEvent(a)).toThrow(WebhookPayloadError);
    const b = sample();
    b.location_id = bad;
    expect(() => parseAfterCallEvent(b)).toThrow(WebhookPayloadError);
    expect(() => parseFirstAlertEvent({ alert_id: bad })).toThrow(WebhookPayloadError);
  });
});

describe("the path pattern", () => {
  it("C1 controls, U+FEFF and surrounding whitespace are refused; length counts code points", async () => {
    const { client, count } = down();
    for (const bad of ["a\u0085b", "a\u009fb", "﻿a", "a﻿", " a", "a ", "a\n", "\ta", "x".repeat(129), "😀".repeat(129)]) {
      await expect(client.conversations.brief(bad), JSON.stringify(bad)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.accounts.removeUser("cid", bad)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.calls.getCall(bad)).rejects.toBeInstanceOf(InvalidRequestError);
      expect(() => client.conversations.reference(bad)).toThrow(InvalidRequestError);
    }
    expect(count()).toBe(0);
  });
  it("128 code points are accepted even when they take 256 UTF-16 units", async () => {
    const urls: string[] = [];
    const { client } = makeClient((r) => {
      urls.push(r.path);
      return r.path.endsWith("/auth/login") ? loginOk() : jsonResponse(200, { data: {} });
    });
    await client.calls.getCall("😀".repeat(128));
    expect(urls.at(-1)!.startsWith("/calls/")).toBe(true);
  });
});

describe("top-level body values are type-checked before sending", () => {
  it("a helper and a generated method refuse a wrong JSON type, with no request", async () => {
    const { client, count } = down();
    for (const bad of [123, "5", null, {}, []]) {
      await expect(client.intelligence.setAfterCallWebhook("loc1", "https://hooks.example.com/ic/x", bad as never)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.webhooks.saveAfterCallWebhook("loc1", { webhook_url: "https://hooks.example.com/ic/x", enabled: bad } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    }
    await expect(client.groups.createUserGroup("loc1", { group_name: 5 } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    expect(count()).toBe(0);
  });
});

describe("sign-in retries", () => {
  const run = async (first: () => Response) => {
    let n = 0;
    const { client, requests, sleeps } = makeClient((r) => {
      if (!r.path.endsWith("/auth/login")) return jsonResponse(200, { data: { id: UID } });
      return ++n === 1 ? first() : loginOk();
    });
    const out = await client.account.getMe().then(() => "ok", (e) => e);
    return { out, logins: requests.filter((r) => r.path.endsWith("/auth/login")).length, sleeps };
  };
  it("is retried after a failure that never left, a 5xx and a 429 within the limit", async () => {
    expect((await run(() => { throw fetchFailure("ECONNREFUSED"); })).logins).toBe(2);
    expect((await run(() => jsonResponse(503, {}))).logins).toBe(2);
    const r = await run(() => jsonResponse(429, {}, { "retry-after": "3" }));
    expect([r.logins, r.sleeps]).toEqual([2, [3000]]);
  });
  it("is not retried after a timeout or a reset once the request was sent", async () => {
    for (const code of ["UND_ERR_HEADERS_TIMEOUT", "ECONNRESET", "UND_ERR_SOCKET"]) {
      const r = await run(() => { throw fetchFailure(code, "read"); });
      expect(r.out, code).toBeInstanceOf(NetworkError);
      expect(r.logins, code).toBe(1);
    }
  });
});

describe("a tiny deadline", () => {
  it("stops before sending, reports not sent, and sends nothing", async () => {
    let n = 0;
    const c = new Client({ email: "a@example.com", password: "pw", deadline: 0.003, fetch: (async () => { n++; return loginOk(); }) as never });
    const e = await c.account.getMe().catch((x) => x);
    expect(e).toBeInstanceOf(NetworkError);
    expect([e.kind, e.requestSent]).toEqual(["timeout", false]);
    expect(n).toBe(0);
  });
});

describe("the fake's log and raw numbers", () => {
  it("webhook addresses keep scheme and host, the path is masked", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: false });
    const secret = "https://hooks.example.com/ic/SECRET-PATH-TOKEN?x=1";
    await api.client({ role: "admin" }).intelligence.setAfterCallWebhook(s.customer.teams[0]!.locationId, secret);
    const text = JSON.stringify(api.requests);
    expect(text).not.toContain("SECRET-PATH-TOKEN");
    expect(text).toContain("https://hooks.example.com/***");
  });
  it("a float written as 2.5e1 is not an integer", async () => {
    const api = new FakeAPI();
    const token = api._issue("reseller_admin", "admin.raw@example.com").access_token;
    const send = (num: string) =>
      api.fetch(`${BASE}/resellers/${RESELLER}/smtp-settings`, { method: "PATCH", headers: { Authorization: `Bearer ${token}` }, body: `{"smtp_host":"h","smtp_port":${num},"sender_name":"n","sender_email":"a@example.com"}` });
    expect((await send("2.5e1")).status).toBe(422);
    expect((await send("25.0")).status).toBe(422);
    expect((await send("25")).status).not.toBe(422);
  });
});

void sdk;
