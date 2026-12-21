// Regression tests for the 0.3.0 review: refresh-token reuse, arguments read once, type checks, the
// deadline, unsent failures, the testing module's failure knobs and strictness, First Alert ids, dates.
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { Client, InvalidRequestError } from "../../src/index.js";
import { FakeAPI } from "../../src/testing/index.js";
import { UID, fetchFailure, jsonResponse, makeClient, storeWith, tokenBody } from "./mock-fetch.js";

const BASE = "https://app.intelligence.cloud/api/v1";

/** The first renewal fails with `fail`; returns what was sent to the auth endpoints. */
async function runRefresh(fail: () => Response) {
  const sent: (string | [string, string])[] = [];
  const { client } = makeClient(
    (r) => {
      if (r.path.endsWith("/auth/login")) {
        sent.push("login");
        return jsonResponse(200, tokenBody(9));
      }
      if (r.path.endsWith("/auth/refresh")) {
        sent.push(["refresh", r.body.refresh_token]);
        if (sent.filter((s) => s !== "login").length === 1) return fail();
        return jsonResponse(200, tokenBody(2));
      }
      if (r.headers.authorization === "Bearer A1") return jsonResponse(401, {});
      return jsonResponse(200, { data: { id: UID, role: "frontline_user" } });
    },
    { tokenStore: storeWith({ accessToken: "A1", refreshToken: "R1", expiresAt: Date.now() + 1e6 }) },
  );
  await client.account.getMe();
  return sent;
}

const raise = (code: string) => () => {
  throw fetchFailure(code);
};

// ---------------------------------------------------------------------- B1 + S6: renewal

describe("token renewal", () => {
  it.each([
    ["a 502", () => jsonResponse(502, {})],
    ["a 500", () => jsonResponse(500, {})],
    ["a read timeout", raise("UND_ERR_HEADERS_TIMEOUT")],
    ["a socket closed after sending", raise("UND_ERR_SOCKET")],
    ["a connection reset", raise("ECONNRESET")],
    ["an unknown failure", () => { throw new TypeError("fetch failed"); }],
  ])("a refresh token that may be used is never sent again (%s)", async (_n, fail) => {
    expect(await runRefresh(fail as () => Response)).toEqual([["refresh", "R1"], "login"]);
  });

  it.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", "CERT_HAS_EXPIRED"])(
    "a refresh that never left (%s) is sent again",
    async (code) => {
      expect(await runRefresh(raise(code))).toEqual([["refresh", "R1"], ["refresh", "R1"]]);
    },
  );

  it("an unreadable answer to a refresh means sign in again", async () => {
    const bad = () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 200 });
    expect(await runRefresh(bad)).toEqual([["refresh", "R1"], "login"]);
  });

  it("a 429 on a refresh waits and sends the same token again", async () => {
    let n = 0;
    const sent = await runRefresh(() => (++n, jsonResponse(429, {}, { "retry-after": "2" })));
    expect(sent).toEqual([["refresh", "R1"], ["refresh", "R1"]]);
  });

  it.each([
    ["a 502", { status: 502 }],
    ["a 503", { status: 503 }],
    ["a read timeout", { network: "read_timeout" }],
    ["a write timeout", { network: "write_timeout" }],
    ["an unreadable answer", { network: "undecodable" }],
  ] as const)("the fake catches refresh token reuse (%s)", async (_n, failure) => {
    const when = "status" in failure ? ({ afterProcessing: true } as const) : {}; // a gateway error after the token was rotated
    const api = new FakeAPI({ role: "user" });
    api.seedCalls(1);
    const me = api.client();
    await me.conversations.calls();
    api.expireAccessTokens();
    api.failNext({ ...failure, ...when, path: "/auth/refresh" });
    await me.conversations.calls(); // renewal fails after the platform used the token: the client signs in
    const kinds = api.authLog.map(([k]) => k);
    expect(kinds).not.toContain("refresh_reused");
    expect(kinds.slice(-2)).toEqual(["refresh", "login"]);
  });

  it("a status injected on renewal answers before the token is used, and a 429 is not token use", async () => {
    const api = new FakeAPI({ role: "user" });
    api.seedCalls(1);
    const me = api.client();
    await me.conversations.calls();
    api.expireAccessTokens();
    api.failNext({ status: 429, retryAfter: 1, path: "/auth/refresh" }); // before processing: the token is untouched
    await me.conversations.calls(); // waits, sends the same token again, and it works
    const kinds = api.authLog.map(([k]) => k);
    expect(kinds).not.toContain("refresh_reused");
    expect(kinds.filter((k) => k === "refresh").length).toBe(2); // both attempts are logged, the same token twice
    api.expireAccessTokens();
    api.failNext({ status: 503, path: "/auth/refresh" }); // before processing: nothing used, the client signs in
    await me.conversations.calls();
    expect(api.authLog.map(([k]) => k).slice(-1)).toEqual(["login"]);
    expect(api.authLog.map(([k]) => k).filter((k) => k === "refresh").length).toBe(3); // two before, one more attempt that was refused
    expect(() => api.failNext({ status: 503, afterProcessing: "later" as never })).toThrow();
  });

  it("the fake ends every session when a refresh token is reused", async () => {
    const api = new FakeAPI();
    const t = api._issue("frontline_user", "user.1@example.com");
    const post = (path: string, body: unknown) => api.fetch(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
    const first = await post("/auth/refresh", { refresh_token: t.refresh_token });
    expect(first.status).toBe(200);
    const issued = await first.json();
    expect((await post("/auth/refresh", { refresh_token: t.refresh_token })).status).toBe(401);
    expect(api.authLog).toContainEqual(["refresh_reused", "user.1@example.com"]);
    for (const access of [t.access_token, issued.access_token]) {
      // old and new sessions both end
      expect((await api.fetch(`${BASE}/me`, { headers: { Authorization: `Bearer ${access}` } })).status).toBe(401);
    }
    expect((await post("/auth/refresh", { refresh_token: issued.refresh_token })).status).toBe(401);
  });
});

// ---------------------------------------------------------------------- B2: arguments read once

describe("arguments are read once", () => {
  it("generators", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ teams: 2, people: true });
    const admin = api.client({ role: "admin" });
    const cust = await admin.accounts.getCustomer(s.companyId);
    const gen = function* <T>(xs: T[]) {
      yield* xs;
    };
    const m = await admin.accounts.addBaseManager(cust, { email: "gen.mgr@example.com", firstName: "G", lastName: "M" }, { teams: gen(cust.teams), invite: false });
    expect([...m.teams].sort()).toEqual(cust.teams.map((t) => t.locationId).sort());
    const uid = s.baseUsers["base.user11@example.com"]!;
    const up = await admin.accounts.changeLicense(cust, uid, "base_manager", { teams: gen(cust.teams.slice(0, 1)) as never });
    expect(up.license).toBe("base_manager");
    expect(await admin.accounts.sendInvitations(cust, { userIds: gen([m.userId]) as never })).toEqual([m.userId]);
    await admin.accounts.setAlerts(cust, { customerThreat: { phrases: gen(["example phrase one"]) as never } });
    const rules = [...api._rules.values()].filter((r) => r.name === "Customer Threat");
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.every((r) => JSON.stringify(r.triggers[1].config.keywords) === JSON.stringify(["example phrase one"]))).toBe(true);
  });
});

// ---------------------------------------------------------------------- S1: types

describe("types", () => {
  it("wrong types throw InvalidRequestError and send nothing", async () => {
    let n = 0;
    const { client } = makeClient(() => {
      n++;
      throw fetchFailure("ECONNREFUSED");
    }, { maxRetries: 0 });
    const acc = client.accounts;
    const conv = client.conversations;
    const team = { name: "Main", street: "1 Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" };
    const P = (over: Record<string, unknown> = {}) => ({ email: "x@example.com", firstName: "A", lastName: "B", ...over }) as never;
    const cust = { companyId: "c1", management: null, teams: [{ locationId: "L1", name: "Main" }], pending: [], created: [], existing: [], ssoDomainId: null, ssoTxtRecord: null } as never;
    const t1 = { locationId: "L1", name: "Main" } as never;
    const any = (v: unknown) => v as never;
    const cases: (() => Promise<unknown>)[] = [
      () => acc.addBaseUser("c1", P({ email: 123 }), { team: "t", line: "1" }),
      () => acc.createCustomer({ companyName: any(123), admin: P({ phoneNumber: "+15555550100" }), team }),
      () => acc.createCustomer({ companyName: "Co", admin: P({ phoneNumber: 5555550100 }), team }),
      () => acc.createCustomer({ companyName: "Co", admin: P({ phoneNumber: "+15555550100" }), team, mfaOff: any("yes") }),
      () => acc.createCustomer({ companyName: "Co", admin: P({ phoneNumber: "+15555550100" }), team: { ...team, street: any(1) } }),
      () => acc.addBaseUser(cust, P(), { team: any({ locationId: "L9", name: "Other" }), line: "2101" }),
      () => acc.moveUser("c1", "u1", { fromTeam: t1, toTeam: t1 }),
      () => acc.addBaseUser("c1", P(), { team: "t", line: any({}) }),
      () => acc.addBaseUser("c1", P(), { team: "t", line: any(2101) }),
      () => acc.addBaseUser("c1", P(), { team: "t", line: "2101", invite: any("no") }),
      () => acc.setAlerts("c1", {}),
      () => acc.setConnector("c1", new sdk.ConnectorSpec("netsapiens", { k: "v" }, { name: any(5) })),
      () => acc.removeUser("c1", "u1", { keepLines: any(1) }),
      () => acc.syncLines("c1", { dryRun: any("yes") }),
      () => conv.openTasks({ due: any(20261102) }),
      () => conv.openTasks({ due: "20261102" }),
      () => conv.openTasks({ due: "2026-02-30" }),
      () => conv.openTasks({ due: any({}) }),
      () => Promise.resolve().then(() => conv.reference("..")),
      () => Promise.resolve().then(() => conv.reference("../admin")),
    ];
    for (const [i, run] of cases.entries()) {
      await expect(run(), `case ${i}`).rejects.toBeInstanceOf(InvalidRequestError);
      expect(n, `case ${i} sent a request`).toBe(0);
    }
  });

  it("a due date is a Date or YYYY-MM-DD", async () => {
    const api = new FakeAPI({ role: "user" });
    api.seedCalls(1);
    const conv = api.client().conversations;
    expect(Array.isArray(await conv.openTasks({ due: "2026-11-02" }))).toBe(true);
    expect(Array.isArray(await conv.openTasks({ due: new Date(2026, 10, 2) }))).toBe(true);
  });
});

// ---------------------------------------------------------------------- S4: the deadline

describe("the deadline", () => {
  const clockPair = () => {
    const c = { now: 0 };
    return { c, clock: () => c.now, sleep: async (ms: number) => void (c.now += ms) };
  };

  it("caps retry waits and fails without sleeping first", async () => {
    const { c, clock, sleep } = clockPair();
    const { client } = makeClient((r) => (r.path.endsWith("/auth/login") ? jsonResponse(200, tokenBody(1)) : jsonResponse(429, { error: { code: "RATE_LIMITED" } }, { "retry-after": "30" })), { sleep, clock, deadline: 40 });
    const e = await client.account.getMe().catch((x) => x);
    expect(e).toBeInstanceOf(sdk.RateLimitError);
    expect(c.now).toBe(30_000); // one wait fit; the second would pass the deadline
    expect(e.retryAfter).toBe(30);
  });

  it("stops network retries with a timeout", async () => {
    const { c, clock, sleep } = clockPair();
    const { client } = makeClient(
      () => {
        c.now += 25_000; // each attempt takes 25 s before failing
        throw fetchFailure("ECONNREFUSED");
      },
      { sleep, clock, deadline: 60, timeout: 30, maxRetries: 10 },
    );
    const e = await client.account.getMe().catch((x) => x);
    expect(e).toBeInstanceOf(sdk.NetworkError);
    expect(e.kind).toBe("timeout");
    expect(c.now).toBeLessThanOrEqual((60 + 25) * 1000);
  });

  it("aborts an attempt that hangs after the timeout", async () => {
    const { client } = makeClient(
      () => new Promise<Response>(() => {}), // never answers
      { timeout: 0.05, maxRetries: 0 },
    );
    const t0 = Date.now();
    // the fetch mock ignores the abort signal; wire it: a fetch that rejects when aborted
    const hang = new Client({
      email: "a@example.com",
      password: "pw",
      timeout: 0.05,
      maxRetries: 0,
      fetch: ((_u: unknown, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as never,
    });
    const e = await hang.account.getMe().catch((x) => x);
    expect(e).toBeInstanceOf(sdk.NetworkError);
    expect([e.kind, e.requestSent]).toEqual(["timeout", true]);
    expect(Date.now() - t0).toBeLessThan(2000);
    void client;
  });

  it("is checked", () => {
    for (const bad of [0, -1, true, "120"]) {
      expect(() => new Client({ email: "a@example.com", password: "pw", deadline: bad as never })).toThrow(InvalidRequestError);
    }
    for (const bad of [0, -5, "30"]) {
      expect(() => new Client({ email: "a@example.com", password: "pw", timeout: bad as never })).toThrow(InvalidRequestError);
    }
  });
});

// ---------------------------------------------------------------------- S5b + S5c: knobs and strictness

describe("the testing module's knobs and strictness", () => {
  it("failNext covers each failure the SDK distinguishes", async () => {
    const api = new FakeAPI({ role: "user" });
    api.seedCalls(1);
    const me = api.client();
    api.failNext({ status: 503, method: "GET", path: "/calls" });
    expect((await me.conversations.calls()).length).toBe(1); // a 5xx on a read is retried
    api.failNext({ network: "read_timeout", path: "/calls" });
    expect((await me.conversations.calls()).length).toBe(1); // so is a timeout
    api.failNext({ network: "undecodable", path: "/calls" });
    const e = await me.conversations.calls().catch((x) => x);
    expect(e).toBeInstanceOf(sdk.NetworkError);
    expect(e.kind).toBe("decoding"); // an unreadable answer is not retried
    api.failNext({ network: "connect" });
    expect((await me.conversations.calls()).length).toBe(1);
    expect(() => api.failNext({})).toThrow();
    expect(() => api.failNext({ network: "dns" as never })).toThrow();
  });

  it("strict mode checks values", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: false });
    const lid = s.customer.teams[0]!.locationId;
    const call = (method: string, path: string, body: unknown, params?: Record<string, string>) =>
      api.fetch(`${BASE}${path}${params ? "?" + new URLSearchParams(params) : ""}`, { method, body: body === null ? undefined : JSON.stringify(body) });
    const cases: [string, string, unknown, Record<string, string> | undefined, number][] = [
      ["PATCH", `/locations/${lid}/insights-hub/config`, { monitor_all_numbers: "yes" }, undefined, 422],
      ["PATCH", `/locations/${lid}/insights-hub/config`, { monitor_all_numbers: false, zzz: 1 }, undefined, 422],
      ["POST", `/locations/${lid}/user-groups`, { group_name: 5 }, undefined, 422],
      ["GET", "/calls", null, { limit: "500" }, 400],
      ["GET", "/calls", null, { status: "bogus" }, 400],
      ["GET", "/calls", null, { location_id: "not-a-uuid" }, 400],
      ["GET", "/calls", null, { date_from: "2026-11-01T00:00:00" }, 400],
      ["GET", "/calls", null, { multi_leg: "yes" }, 400],
    ];
    for (const [method, path, body, params, status] of cases) {
      const r = await call(method, path, body, params);
      const text = await r.text();
      expect(r.status, `${method} ${path} ${text}`).toBe(status);
      expect(JSON.parse(text).error.code).toBe("VALIDATION_ERROR");
    }
  });
});

// ---------------------------------------------------------------------- N1 / N3 / N5

describe("links, alerts and the fake's surface", () => {
  it("links carry only plain ids", async () => {
    const api = new FakeAPI({ role: "user" });
    api._callRows.push({ id: "../x", call_date: new Date().toISOString().replace(/\.\d+Z$/, "Z") });
    const b = (await api.client().conversations.calls())[0]!;
    expect([b.id, b.link]).toEqual(["../x", null]);
  });

  it("the fake's surface is small, and fetch and role are checked", () => {
    const api = new FakeAPI();
    expect(() => api.client({ fetch: (() => {}) as never } as never)).toThrow(InvalidRequestError);
    expect(() => api.client({ role: "superuser" as never })).toThrow(InvalidRequestError);
    // public members of the class: methods on the prototype and the documented properties
    const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(api)).filter((n) => !n.startsWith("_") && n !== "constructor");
    const own = Object.keys(api).filter((n) => !n.startsWith("_") && n !== "fetch"); // fetch is the client's wiring (internal)
    const allowed = [
      "client", "newApiKey", "seedCustomer", "seedCalls", "settleConnector", "failNext", "failWrite", "networkDown", "rateLimit", "expireAccessTokens", "writes", "writesSince",
      "count", "resetLog", "authLog", "products", "numbers", "faNumbers", "ihNumbers", "groupMembers", "requests", "connectorOutcome", "toJSON",
    ];
    for (const n of [...proto, ...own]) expect(allowed, `${n} is not in the supported surface`).toContain(n);
    for (const n of allowed) expect([...proto, ...own], `${n} is missing`).toContain(n);
  });
});
