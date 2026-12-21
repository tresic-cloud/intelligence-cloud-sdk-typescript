// 0.3.0 policies: input checks before any request, the retry policy, the error tree, AccountError.find and
// the Deduplicator rule. The error tree table is the same as in the Python SDK.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import {
  AccountError,
  ConflictError,
  ConnectorError,
  ConnectorSpec,
  ConnectorTimeoutError,
  Deduplicator,
  ExtensionMappingError,
  InvalidRequestError,
  MfaRequiredError,
  RateLimitError,
  upsertKey,
  type CustomerSpec,
  type PersonSpec,
  type TeamSpec,
} from "../../src/index.js";
import { classifyFetchFailure } from "../../src/core.js";
import { UID, fetchFailure, jsonResponse, loginOk, makeClient, storeWith, tokenBody } from "./mock-fetch.js";

const SAMPLE = new URL("../../examples/after-call-sample.json", import.meta.url);
const sample = () => JSON.parse(readFileSync(SAMPLE, "utf8"));

// ---------------------------------------------------------------------- the error tree (copy this table)

const ERROR_TREE: [string, string][] = [
  // [class, parent]
  ["ApiError", "IntelligenceCloudError"],
  ["AuthError", "ApiError"],
  ["ApiKeyNotAllowedError", "ApiError"],
  ["MfaRequiredError", "AuthError"],
  ["PasswordExpiredError", "AuthError"],
  ["NotFoundError", "ApiError"],
  ["ConflictError", "ApiError"],
  ["ValidationError", "ApiError"],
  ["RateLimitError", "ApiError"],
  ["NetworkError", "ApiError"],
  ["InvalidRequestError", "IntelligenceCloudError"],
  ["WrongLoginError", "IntelligenceCloudError"],
  ["FrontlineRequiredError", "WrongLoginError"],
  ["ConnectorError", "IntelligenceCloudError"],
  ["ConnectorTimeoutError", "ConnectorError"],
  ["ExtensionMappingError", "IntelligenceCloudError"],
  ["AccountError", "IntelligenceCloudError"],
  ["WebhookPayloadError", "IntelligenceCloudError"],
  ["PayloadTooLargeError", "WebhookPayloadError"],
  ["WebhookSignatureError", "IntelligenceCloudError"],
];

describe("the error tree", () => {
  const cls = (name: string) => (sdk as Record<string, any>)[name];
  // an instance of each class, built the way the SDK builds it
  const make: Record<string, () => Error> = {
    IntelligenceCloudError: () => new sdk.IntelligenceCloudError("x"),
    ApiError: () => new sdk.ApiError(500, null, "x"),
    AuthError: () => new sdk.AuthError(401, null, "x"),
    ApiKeyNotAllowedError: () => new sdk.ApiKeyNotAllowedError(403, "API_KEY_NOT_ALLOWED", "x"),
    MfaRequiredError: () => new sdk.MfaRequiredError(),
    PasswordExpiredError: () => new sdk.PasswordExpiredError(),
    NotFoundError: () => new sdk.NotFoundError(404, null, "x"),
    ConflictError: () => new sdk.ConflictError(409, null, "x"),
    ValidationError: () => new sdk.ValidationError(422, null, "x"),
    RateLimitError: () => new sdk.RateLimitError(429, null, "x", null),
    NetworkError: () => new sdk.NetworkError("transport", "x"),
    InvalidRequestError: () => new sdk.InvalidRequestError("x"),
    WrongLoginError: () => new sdk.WrongLoginError("reseller_admin", "user"),
    FrontlineRequiredError: () => new sdk.FrontlineRequiredError("reseller_admin"),
    ConnectorError: () => new sdk.ConnectorError({ id: "c1" }),
    ConnectorTimeoutError: () => new sdk.ConnectorTimeoutError({ id: "c1" }, 5),
    ExtensionMappingError: () => new sdk.ExtensionMappingError("u1", new Error("x")),
    AccountError: () => new sdk.AccountError("s", [] as string[], new Error("x")),
    WebhookPayloadError: () => new sdk.WebhookPayloadError("x"),
    PayloadTooLargeError: () => new sdk.PayloadTooLargeError("x"),
    WebhookSignatureError: () => new sdk.WebhookSignatureError("no_matching_signature"),
  };

  it.each(ERROR_TREE)("%s is a %s", (name, parent) => {
    const e = make[name]!();
    expect(e).toBeInstanceOf(cls(name));
    expect(e).toBeInstanceOf(cls(parent));
    expect(e).toBeInstanceOf(sdk.IntelligenceCloudError);
    expect(e).toBeInstanceOf(Error);
  });

  it("the table is complete: every exported error class is in it (FilterError is an alias)", () => {
    const exported = Object.keys(sdk).filter((n) => n.endsWith("Error") && typeof (sdk as any)[n] === "function" && n !== "FilterError");
    expect(new Set(exported)).toEqual(new Set([...ERROR_TREE.map(([n]) => n), "IntelligenceCloudError"]));
    expect(sdk.FilterError).toBe(sdk.InvalidRequestError);
  });

  it("ApiError fields", () => {
    const e = new ConflictError(409, "CONFLICT", "server text 5555550142", { requestId: "req-1", serverMessage: "server text 5555550142" });
    expect(e.serverMessage).toBe("server text 5555550142");
    expect([e.status, e.code, e.requestId]).toEqual([409, "CONFLICT", "req-1"]);
    const m = new MfaRequiredError();
    expect(m.code).toBe("mfa_required");
    expect(m.message).toContain("API key");
    const t = new ConnectorTimeoutError({ id: "c1", status: "connecting" }, 600);
    expect(t).toBeInstanceOf(ConnectorError);
    expect([t.connectorId, t.status]).toEqual(["c1", "connecting"]);
    const n = new sdk.NetworkError("timeout", "UND_ERR_HEADERS_TIMEOUT", true);
    expect([n.status, n.code, n.kind, n.requestSent]).toEqual([0, "timeout", "timeout", true]);
    expect(Object.keys(n)).not.toContain("cause");
    expect((n as { cause?: unknown }).cause).toBeUndefined();
  });

  it("AccountError.find", () => {
    const conflict = new ConflictError(409, "CONFLICT", "x", { extensions: ["2101"] });
    const err = new AccountError("line", [] as string[], new ExtensionMappingError("u1", conflict));
    expect(err.find(ConflictError)).toBe(conflict);
    expect(err.find(ExtensionMappingError)!.userId).toBe("u1");
    expect(err.find(sdk.ApiError)).toBe(conflict);
    expect(err.find(RateLimitError)).toBeUndefined();
    expect(new AccountError("s", [] as string[], new InvalidRequestError("bad")).find(ConflictError)).toBeUndefined();
    // a cause that is not an error ends the walk
    expect(new AccountError("s", [] as string[], { cause: "oops" }).find(ConflictError)).toBeUndefined();
  });

  it("AccountError carries the helper's result type", () => {
    const e: AccountError<sdk.Member> = new AccountError("user", { userId: "u" } as sdk.Member, new Error("x"));
    expect(e.result.userId).toBe("u"); // typed: no cast
  });
});

// ---------------------------------------------------------------------- A1: checks before any request

function downClient() {
  let n = 0;
  const { client } = makeClient(
    () => {
      n++;
      throw fetchFailure("ECONNREFUSED");
    },
    { maxRetries: 0 },
  );
  return { client, count: () => n };
}

const person: PersonSpec = { email: "x@example.com", firstName: "A", lastName: "B" };
const teamSpec: TeamSpec = { name: "Riverbend - Main", street: "1 River Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" };
const withPhone: PersonSpec = { ...person, phoneNumber: "+15555550100" };

function badCalls(c: sdk.Client): (() => Promise<unknown>)[] {
  const now = new Date();
  const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
  const conv = c.conversations;
  const acc = c.accounts;
  const any = (v: unknown) => v as never;
  return [
    () => conv.calls({ since: days(40) }),
    () => conv.calls({ limit: 500 }),
    () => conv.calls({ number: "5555550142", search: "billing" }),
    () => conv.calls({ day: "2026-11-02", since: now }),
    () => conv.calls({ team: "" }),
    () => conv.alerts({ status: "open" }),
    () => conv.alerts({ limit: 0 }),
    () => conv.brief(""),
    () => conv.transcript(any(null)),
    () => conv.recordingLink(""),
    () => conv.callerHistory("5555550142", { limit: 51 }),
    () => conv.callerHistory(""),
    () => conv.openTasks({ due: "tomorrow" }),
    () => conv.alert(""),
    () => conv.teamView(any(null)),
    () => conv.topics({ since: days(60) }),
    () => acc.createCustomer(any("not a spec")),
    () => acc.createCustomer({ companyName: "Riverbend Auto Group", admin: person, team: teamSpec }), // no phone
    () => acc.createCustomer({ companyName: "Riverbend Auto Group", admin: withPhone, team: teamSpec, alerts: { lowSentiment: { sentimentBelow: 0 } } }),
    () => acc.getCustomer(""),
    () => acc.addTeam("company-1", teamSpec, any(null)),
    () => acc.setAlerts("company-1", any(null)),
    () => acc.setConnector("company-1", any("netsapiens")),
    () => acc.addBaseUser("company-1", person, { team: "t", line: "" }),
    () => acc.addBaseUser("company-1", any("x@example.com"), { team: "t", line: "2101" }),
    () => acc.addBaseManager("company-1", person, { teams: [] }),
    () => acc.addIntegrationUser("company-1", { ...person, authMethod: "sso" }),
    () => acc.changeLicense("company-1", "u1", any("manager")),
    () => acc.moveUser("company-1", "u1", { fromTeam: "t", toTeam: "t" }),
    () => acc.changeLine("company-1", "u1", "2101", "2101"),
    () => acc.removeUser("company-1", ""),
    () => acc.listMembers("company-1", { license: any("everyone") }),
    () => acc.sendInvitations("company-1", { userIds: any("u1") }),
    () => acc.activateAlerts(""),
    () => acc.offboardCustomer(any(null)),
  ];
}

describe("checks before any request", () => {
  it("bad input throws InvalidRequestError and sends nothing, sign-in included", async () => {
    const { client, count } = downClient();
    const cases = badCalls(client);
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const [i, run] of cases.entries()) {
      await expect(run(), `case ${i}`).rejects.toBeInstanceOf(InvalidRequestError);
      expect(count(), `case ${i} sent a request`).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------- A2: the retry policy

describe("the retry policy", () => {
  it("sign-in retries a 503 and a network failure", async () => {
    let n = 0;
    const { client, sleeps } = makeClient((r) => {
      if (r.path.endsWith("/auth/login")) {
        n++;
        if (n === 1) return jsonResponse(503, { error: { code: "UNAVAILABLE" } });
        if (n === 2) throw fetchFailure("ECONNREFUSED");
        return loginOk();
      }
      return jsonResponse(200, { data: { id: UID, role: "frontline_user" } });
    });
    await client.account.getMe();
    expect(n).toBe(3);
    expect(sleeps.length).toBe(2);
  });

  it("a sign-in 429 longer than the wait fails at once", async () => {
    const { client, sleeps, requests } = makeClient(() => jsonResponse(429, { error: { code: "RATE_LIMITED" } }, { "retry-after": "120" }));
    const e = await client.account.getMe().catch((x) => x);
    expect(e).toBeInstanceOf(RateLimitError);
    expect(sleeps).toEqual([]);
    expect(e.retryAfter).toBe(120);
    expect(requests.length).toBe(1);
  });

  it("a sign-in 429 within the wait waits Retry-After once", async () => {
    let n = 0;
    const { client, sleeps } = makeClient((r) => {
      if (r.path.endsWith("/auth/login")) return ++n === 1 ? jsonResponse(429, {}, { "retry-after": "5" }) : loginOk();
      return jsonResponse(200, { data: { id: UID, role: "frontline_user" } });
    });
    await client.account.getMe();
    expect(sleeps).toEqual([5000]);
  });

  it("reads retry a 5xx up to maxRetries and creates do not", async () => {
    const { client, requests, sleeps } = makeClient((r) => (r.path.endsWith("/auth/login") ? loginOk() : jsonResponse(503, { error: { code: "UNAVAILABLE" } })), { maxRetries: 3 });
    const e = await client.account.getMe().catch((x) => x);
    expect(e.status).toBe(503);
    expect(requests.filter((r) => r.path.endsWith("/me")).length).toBe(4);
    expect(sleeps.length).toBe(3);
    expect(sleeps.every((s) => s <= 8000 * 1.5)).toBe(true);
    await expect(
      client.companies.createCompany(UID, { company_name: "Riverbend Auto Group", primary_admin_contact_name: "A", primary_admin_contact_email: "a@example.com", primary_admin_contact_phone: "+15555550100" } as never),
    ).rejects.toMatchObject({ status: 503 });
    expect(requests.filter((r) => r.method === "POST" && r.path.endsWith("/companies")).length).toBe(1);
  });

  it("user create retries with the same idempotency key", async () => {
    const keys: string[] = [];
    const { client } = makeClient((r) => {
      if (r.path.endsWith("/auth/login")) return loginOk();
      keys.push(r.headers["idempotency-key"]!);
      return keys.length === 1 ? jsonResponse(503, {}) : jsonResponse(201, { data: { type: "company_user", attributes: { id: UID } } });
    });
    await client.users.createCompanyUser(UID, { email: "a@example.com", first_name: "A", last_name: "B", role: "frontline_user", auth_method: "password" });
    expect(keys.length).toBe(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("renewal retries only a request that never left", async () => {
    const sent: string[] = [];
    const { client } = makeClient(
      (r) => {
        if (r.path.endsWith("/auth/login")) {
          sent.push("login");
          return jsonResponse(200, tokenBody(9));
        }
        if (r.path.endsWith("/auth/refresh")) {
          sent.push("refresh");
          const n = sent.filter((s) => s === "refresh").length;
          if (n === 1) throw fetchFailure("ECONNREFUSED"); // never reached the server: retried
          if (n === 2) throw fetchFailure("UND_ERR_HEADERS_TIMEOUT"); // may have been used: not sent again
          return jsonResponse(200, tokenBody(2));
        }
        if (r.headers.authorization === "Bearer A1") return jsonResponse(401, {});
        return jsonResponse(200, { data: { id: UID, role: "frontline_user" } });
      },
      { tokenStore: storeWith({ accessToken: "A1", refreshToken: "R1", expiresAt: Date.now() + 1e6 }) },
    );
    await client.account.getMe();
    expect(sent).toEqual(["refresh", "refresh", "login"]);
  });
});

describe("what a failed fetch means (sent or not)", () => {
  const code = (c: string, syscall = "connect") => fetchFailure(c, syscall);
  it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"])("%s never left", (c) => {
    expect(classifyFetchFailure(code(c)).sent).toBe(false);
  });
  it.each(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT", "SOMETHING_ELSE"])("%s may have left", (c) => {
    expect(classifyFetchFailure(code(c, "read")).sent).toBe(true);
  });
  it.each(["EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND"])("%s on an established socket (syscall read or write) may have left", (c) => {
    expect(classifyFetchFailure(code(c, "read")).sent).toBe(true);
    expect(classifyFetchFailure(code(c, "write")).sent).toBe(true);
    expect(classifyFetchFailure(Object.assign(new Error("x"), { code: c })).sent).toBe(true); // no syscall: unsure, so may have left
  });
  it("no code, an abort, or a mix of codes may have left; an all-refused aggregate never left", () => {
    expect(classifyFetchFailure(new TypeError("fetch failed")).sent).toBe(true);
    expect(classifyFetchFailure(Object.assign(new Error("x"), { name: "AbortError" })).sent).toBe(true);
    expect(classifyFetchFailure(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new AggregateError([code("ECONNREFUSED").cause, code("ECONNREFUSED").cause]), { code: "ECONNREFUSED", syscall: "connect" }) })).sent).toBe(false);
    expect(classifyFetchFailure(Object.assign(new TypeError("fetch failed"), { cause: new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED", syscall: "connect" }), Object.assign(new Error("b"), { code: "ECONNRESET", syscall: "read" })]) })).sent).toBe(true);
  });
  it("the kind: timeouts are timeouts, the rest transport", () => {
    expect(classifyFetchFailure(code("UND_ERR_CONNECT_TIMEOUT")).kind).toBe("timeout");
    expect(classifyFetchFailure(code("UND_ERR_HEADERS_TIMEOUT")).kind).toBe("timeout");
    expect(classifyFetchFailure(code("ECONNREFUSED")).kind).toBe("transport");
    expect(classifyFetchFailure(new Error("x"), true).kind).toBe("timeout");
  });
});

// ---------------------------------------------------------------------- C: the Deduplicator

describe("the Deduplicator", () => {
  it("the rule", async () => {
    const body = sample();
    const d = new Deduplicator();
    const raw = JSON.stringify(body);
    expect(await d.seen(raw)).toBe(false);
    expect(await d.seen(raw)).toBe(false); // seen() only checks: nothing is recorded until remember()
    await d.remember(raw);
    expect(await d.seen(raw)).toBe(true); // identical re-delivery
    expect(await d.seen(sdk.parseAfterCallEvent(raw))).toBe(true); // the same delivery, parsed
    expect(await d.seen(JSON.stringify(body, null, 2))).toBe(true); // formatting does not matter
    expect(await d.seen("﻿" + raw)).toBe(true);
    expect(await d.seen(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(raw)]))).toBe(true); // a BOM
    const newer = JSON.parse(raw);
    newer.summary.text = "Updated summary.";
    expect(await d.seen(newer)).toBe(false); // same call, newer data: never dropped
    expect(upsertKey(newer)).toBe(body.call.id);
    expect(d.upsertKey(raw)).toBe(body.call.id);
    expect(Deduplicator.upsertKey(raw)).toBe(body.call.id);
    const other = JSON.parse(raw);
    other.call.id = "0193b6d0-0000-7a3b-8c4d-000000000002";
    expect(await d.seen(other)).toBe(false); // different call
    const alert = { alert_id: "0193b6e1-1e2f-7a3b-8c4d-5e6f7a8b9c02", rule_name: "Upset Customer" };
    await d.remember(alert);
    expect(await d.seen(JSON.stringify(alert))).toBe(true);
    expect(upsertKey(alert)).toBe(alert.alert_id);
  });

  it("an id alone is refused, and isDuplicate is gone", async () => {
    const d = new Deduplicator();
    for (const bare of [sample().call.id, "0193b6e1-alert"]) {
      const e = await d.seen(bare).catch((x) => x);
      expect(e).toBeInstanceOf(InvalidRequestError);
      expect(e.message).toContain("seen(event)");
      await expect(d.remember(bare)).rejects.toBeInstanceOf(InvalidRequestError);
    }
    expect("isDuplicate" in d).toBe(false);
    expect((d as any).isDuplicate).toBeUndefined();
  });

  it("a failed store is processed again on retry", async () => {
    // the receiver pattern: if seen answer 2xx; upsert; remember; 2xx. A storage failure answers 5xx unremembered.
    const d = new Deduplicator();
    const stored = new Map<string, unknown>();
    let failNext = true;
    const receive = async (body: string): Promise<number> => {
      const ev = sdk.parseAfterCallEvent(body) as sdk.AfterCallSummaryEvent;
      if (await d.seen(ev)) return 204;
      try {
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
        stored.set(upsertKey(ev), ev);
      } catch {
        return 503;
      }
      await d.remember(ev);
      return 204;
    };
    const raw = readFileSync(SAMPLE, "utf8");
    expect(await receive(raw)).toBe(503);
    expect(stored.size).toBe(0); // the store failed: not remembered
    expect(await receive(raw)).toBe(204);
    expect(stored.size).toBe(1); // the sender's retry is processed
    const first = [...stored.values()][0];
    expect(await receive(raw)).toBe(204);
    expect([...stored.values()][0]).toBe(first); // exact re-delivery skipped
    const newer = JSON.parse(raw);
    newer.summary.text = "The refund was approved.";
    expect(await receive(JSON.stringify(newer))).toBe(204);
    expect(([...stored.values()][0] as sdk.AfterCallSummaryEvent).summary?.text).toBe("The refund was approved."); // newer data replaces
  });

  it("uses a shared store", async () => {
    const keys = new Set<string>();
    const store = { has: (k: string) => keys.has(k), add: (k: string) => void keys.add(k) };
    const a = new Deduplicator({ store });
    const b = new Deduplicator({ store });
    const raw = readFileSync(SAMPLE, "utf8");
    await a.remember(raw);
    expect(await b.seen(raw)).toBe(true);
  });

  // keys taken from the Python SDK (Deduplicator keys, same events): the same text in both languages
  const VECTORS: [string, unknown, string][] = [
    ["the sample event", "sample", "end_of_call_summary:11111111-2222-4333-8444-555555555555:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:f7e345a339c5fb9f90854fbb400b7b9a480660a285eabc151f9aa5399b6153b2"],
    ["a newer delivery with non-ASCII text", "v2", "end_of_call_summary:11111111-2222-4333-8444-555555555555:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:4ac3ac2f581050394e7578d110d04fb141ad9b4af74f922afd7ba18bbd4a9e64"],
    ["a First Alert event with nested data", "fa", "first_alert:fa_123-x:c233355902773337795d94911185cd1931b45843ada683cd1ded355c3754b147"],
  ];
  it.each(VECTORS)("cross-language key: %s", async (_name, which, expected) => {
    const base = sample();
    const v2 = JSON.parse(JSON.stringify(base));
    v2.summary.text = "Résumé: the refund of €45 was approved — “thanks”.";
    const fa = { alert_id: "fa_123-x", rule_name: "Upset Customer", location_id: "loc-1", call_id: "c-9", timestamp: "2026-11-02T16:46:12Z", extra: { b: [3, 1, { z: true, a: null }], a: "ü" } };
    const event = which === "sample" ? base : which === "v2" ? v2 : fa;
    const { deliveryKey } = await import("../../src/webhooks.js");
    expect(await deliveryKey(event as never)).toBe(expected);
    expect(await deliveryKey(JSON.stringify(event) as never)).toBe(expected); // raw body: the same key
  });

  it("First Alert ids must be plain", () => {
    for (const payload of [{ alert_id: ".." }, { alert_id: "../../admin?x=1#" }, { alert_id: 5, alert: { id: "evil" } }, { alert_id: "a".repeat(129) }, { alert: { id: "a b" } }]) {
      expect(() => sdk.parseFirstAlertEvent(payload)).toThrow(sdk.WebhookPayloadError);
    }
    expect(sdk.parseFirstAlertEvent({ alert_id: "fa_123-x" }).alertId).toBe("fa_123-x");
  });
});

void ConnectorSpec;
void (null as unknown as CustomerSpec);
