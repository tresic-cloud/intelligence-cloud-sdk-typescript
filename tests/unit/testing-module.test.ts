// @intelligence-cloud/sdk/testing: the README examples run end to end, the knobs work, and the fake
// refuses requests the published spec does not define.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { AccountError, ConnectorSpec, ConnectorTimeoutError, ConnectorError, NetworkError, RateLimitError, ValidationError, WrongLoginError } from "../../src/index.js";
import { CONNECTOR_OUTCOMES, FakeAPI, type FakeRequest, type SeededCustomer } from "../../src/testing/index.js";

const person = { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" };
const BASE = "https://app.intelligence.cloud/api/v1";
const raw = (api: FakeAPI, method: string, path: string, opts: { body?: unknown; params?: Record<string, string> } = {}) =>
  api.fetch(`${BASE}${path}${opts.params ? "?" + new URLSearchParams(opts.params) : ""}`, { method, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });

describe("the README examples", () => {
  it("account example", async () => {
    const api = new FakeAPI();
    const seeded = await api.seedCustomer();
    const admin = api.client({ role: "admin" });
    const team = seeded.customer.teams[0]!;
    const member = await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" });
    expect(member.license).toBe("base_user");
    expect(api.writes).toContainEqual(["POST", `/companies/${seeded.companyId}/users`]);
    expect(api.faNumbers(team.locationId).at(-1)).toBe("2109");
    const start = api.requests.length;
    await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" });
    expect(api.writesSince(start)).toEqual([]); // safe to re-run
  });

  it("conversation example", async () => {
    const api = new FakeAPI();
    const ids = api.seedCalls(3);
    const me = api.client({ role: "user" });
    const briefs = await me.conversations.calls();
    expect(briefs.map((b) => b.id)).toEqual(ids);
    expect(briefs[0]!.callerNumber!.startsWith("***")).toBe(true);
    expect((await me.conversations.brief(ids[0]!)).keyPoints).toEqual(["Asked about an appointment"]);
    expect((await me.conversations.openTasks()).length).toBe(3);
    expect((await me.conversations.alerts()).length).toBe(2);
    await expect(api.client({ role: "admin" }).conversations.calls()).rejects.toBeInstanceOf(WrongLoginError);
  });

  it("failed, then resumed", async () => {
    const api = new FakeAPI();
    const seeded = await api.seedCustomer();
    const admin = api.client({ role: "admin" });
    const team = seeded.customer.teams[0]!;
    api.failWrite(2); // the second write of the next call fails
    const e = (await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" }).catch((x) => x)) as AccountError<sdk.Member>;
    expect(e).toBeInstanceOf(AccountError);
    expect(e.find(ValidationError)).toBeDefined();
    const again = await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" });
    expect(again.userId).toBe(e.result.userId);
  });

  it("the README testing section runs as written", async () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const section = readme.slice(readme.indexOf("## Testing your code"), readme.indexOf("## Running helpers from more than one process"));
    const code = /```js\n([\s\S]*?)```/.exec(section)![1]!;
    const body = code.replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const names = [...body.matchAll(/async function (test\w+)/g)].map((m) => m[1]!);
    expect(names.length).toBe(3);
    const tests = await new AsyncFunction("assert", "AccountError", "ValidationError", "FakeAPI", `${body}\nreturn { ${names.join(", ")} };`)(assert, AccountError, ValidationError, FakeAPI);
    for (const n of names) await tests[n]();
  });
});

describe("seed data and knobs", () => {
  it("the seeded customer is fictional and complete", async () => {
    const api = new FakeAPI();
    const seeded: SeededCustomer = await api.seedCustomer({ teams: 2 });
    expect(seeded.customer.teams.length).toBe(2);
    expect([...Object.keys(seeded.baseUsers), ...Object.keys(seeded.managers)].every((e) => e.endsWith("@example.com"))).toBe(true);
    expect([Object.keys(seeded.baseUsers).length, Object.keys(seeded.managers).length]).toEqual([4, 1]);
    expect(api.requests).toEqual([]); // the log starts clean
    expect(api.writes).toEqual([]);
    const report = await api.client({ role: "admin" }).accounts.licenseReport(seeded.companyId);
    expect([report.baseUser, report.baseManager, report.teams]).toEqual([4, 1, 2]);
  });

  it.each([...CONNECTOR_OUTCOMES])("connector outcome %s", async (outcome) => {
    const api = new FakeAPI({ connectorOutcome: outcome });
    const seeded = await api.seedCustomer({ people: false }); // seeding always succeeds
    const admin = api.client({ role: "admin" });
    const team = { name: "Riverbend - East", street: "9 Lake St", city: "Springfield", state: "IL", country: "US", zipcode: "62702", vertical: "service-providers" };
    const conn = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend-east.example.com", "example-key", { timeout: 60 });
    if (outcome === "active" || outcome === "connected") {
      expect((await admin.accounts.addTeam(seeded.customer, team, conn)).connectorStatus).toBe(outcome);
    } else {
      const e = (await admin.accounts.addTeam(seeded.customer, team, conn).catch((x) => x)) as AccountError;
      expect(e).toBeInstanceOf(AccountError);
      expect(e.cause).toBeInstanceOf(outcome === "stuck" ? ConnectorTimeoutError : ConnectorError);
      if (outcome === "error") expect(e.cause).not.toBeInstanceOf(ConnectorTimeoutError);
    }
  });

  it("network down and rate limited", async () => {
    const api = new FakeAPI();
    const me = api.client({ role: "user", maxRetries: 1 });
    api.networkDown();
    await expect(me.conversations.calls()).rejects.toBeInstanceOf(NetworkError);
    api.networkDown(false);
    api.rateLimit(5, 120);
    const e = await me.conversations.calls().catch((x) => x);
    expect(e).toBeInstanceOf(RateLimitError);
    expect(e.retryAfter).toBe(120);
    api.rateLimit(0);
    expect(await me.conversations.calls()).toEqual([]);
  });

  it("the request log", async () => {
    const api = new FakeAPI();
    api.seedCalls(1);
    await api.client({ role: "user" }).conversations.calls();
    const last: FakeRequest = api.requests.at(-1)!;
    expect([last.method, last.path, last.operation]).toEqual(["GET", "/calls", "listCalls"]);
    expect(last.query).toHaveProperty("date_from");
    expect(api.count("GET", "/calls")).toBe(1);
  });
});

describe("strictness", () => {
  it("an unknown path is refused, and so is a method the path does not have", async () => {
    const api = new FakeAPI();
    const r = await raw(api, "GET", "/calls/export/all");
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("NOT_FOUND");
    expect((await raw(api, "DELETE", "/companies/x")).status).toBe(404);
  });

  it("an unknown query parameter is refused", async () => {
    const api = new FakeAPI();
    const r = await raw(api, "GET", "/calls", { params: { page_size: "10" } });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toContain("page_size");
  });

  it("a missing required body field is refused", async () => {
    const api = new FakeAPI();
    const r = await raw(api, "POST", "/locations/l1/user-groups", { body: { member_ids: [] } });
    expect(r.status).toBe(422);
    expect((await r.json()).error.message).toContain("group_name");
    expect((await raw(api, "POST", "/auth/login", { body: { email: "a@example.com" } })).status).toBe(422);
  });

  it("strictness can be switched off", async () => {
    const api = new FakeAPI({ strict: false });
    expect((await raw(api, "GET", "/nothing/here")).status).toBe(501);
  });
});

describe("packaging", () => {
  it("the testing module imports the SDK by name, not by path", () => {
    const text = readFileSync(new URL("../../src/testing/index.ts", import.meta.url), "utf8");
    expect(text).toMatch(/from "@intelligence-cloud\/sdk"/);
    expect(text).not.toMatch(/from "\.\.\/(client|core|errors|accounts)/);
  });
});
