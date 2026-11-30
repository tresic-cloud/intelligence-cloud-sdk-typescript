// The developer-review round: the testing module models what a developer needs, lines are checked,
// Member.teams is complete, teams() puts Management last, older deliveries never overwrite newer ones.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { ConnectorSpec, InvalidRequestError, isOlder, parseAfterCallEvent, upsertKey, Deduplicator } from "../../src/index.js";
import { FakeAPI } from "../../src/testing/index.js";

const fixtures = new URL("./fixtures/", import.meta.url);
const SAMPLE = JSON.parse(readFileSync(new URL("../../examples/after-call-sample.json", import.meta.url), "utf8"));
const EAST = { name: "Riverbend - East", street: "9 Lake St", city: "Springfield", state: "IL", country: "US", zipcode: "62702", vertical: "service-providers" };
const eastConn = () => ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "east.example.com", "example-key");

describe("line_vectors.json", () => {
  const vectors: { value: string; accepted: boolean }[] = JSON.parse(readFileSync(new URL("line_vectors.json", fixtures), "utf8"));
  it("has 19 entries", () => expect(vectors.length).toBe(19));
  it.each(vectors.map((v) => [JSON.stringify(v.value), v] as const))("%s", async (_n, v) => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: false });
    const acc = api.client({ role: "admin" }).accounts;
    const person = { email: "x.line@example.com", firstName: "A", lastName: "B" };
    const attempt = () => acc.addBaseUser(s.customer, person, { team: s.customer.teams[0]!, line: v.value, invite: false });
    api.resetLog();
    if (v.accepted) {
      const m = await attempt();
      expect(m.lines).toEqual([v.value]);
    } else {
      await expect(attempt()).rejects.toBeInstanceOf(InvalidRequestError);
      expect(api.requests.length).toBe(0);
    }
  });

  it.each(["21 10", " 2101", "21-10", "x2101", "", "1".repeat(33), 2101 as never])("every helper that takes a line refuses %j before any request", async (bad) => {
    const api = new FakeAPI();
    const c = api.client({ role: "admin", maxRetries: 0 });
    const person = { email: "x@example.com", firstName: "A", lastName: "B" };
    for (const call of [
      () => c.accounts.addBaseUser("c1", person, { team: "t", line: bad }),
      () => c.accounts.addBaseManager("c1", person, { teams: ["t"], line: bad }),
      () => c.accounts.changeLine("c1", "u1", bad, "2102"),
      () => c.accounts.changeLine("c1", "u1", "2101", bad),
      () => c.accounts.changeLicense("c1", "u1", "base_user", { line: bad }),
    ]) await expect(call()).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.requests.length).toBe(0);
  });
});

describe("the testing module", () => {
  it("non-strict lets an unlisted connector type through", async () => {
    const api = new FakeAPI({ strict: false });
    const s = await api.seedCustomer({ people: false });
    const team = await api.client({ role: "admin" }).accounts.addTeam(s.customer, EAST, new ConnectorSpec("nosuchpbx", { host: "pbx.example.com" }, { timeout: 60 }));
    expect(team.connectorStatus).toBe("active");
  });

  it("every request is logged with what answered it", async () => {
    const api = new FakeAPI();
    const me = api.client({ role: "user", maxRetries: 3 });
    await me.account.getMe();
    api.resetLog();
    for (let i = 0; i < 4; i++) api.failNext({ status: 503, path: "/me" });
    await expect(me.account.getMe()).rejects.toBeInstanceOf(sdk.ApiError);
    expect(api.count("GET", "/me")).toBe(4);
    expect(api.requests.map((r) => r.answer)).toEqual([503, 503, 503, 503]);
    api.resetLog();
    api.networkDown();
    await expect(me.account.getMe()).rejects.toBeInstanceOf(sdk.NetworkError);
    expect(new Set(api.requests.map((r) => r.answer))).toEqual(new Set(["network:connect"]));
    expect(api.requests.length).toBe(4);
    api.networkDown(false);
    api.resetLog();
    api.rateLimit(1, 1);
    await me.account.getMe();
    expect(api.requests.map((r) => r.answer)).toEqual([429, 200]);
    api.resetLog();
    api.failWrite(1);
    await expect(api.client({ role: "admin" }).groups.createUserGroup("0193b6c2-6b29-7a51-b0e4-1c8f3d5e7a02", { group_name: "x" })).rejects.toBeInstanceOf(sdk.ValidationError);
    expect(api.requests.at(-1)!.answer).toBe(400);
  });

  it("an undecodable answer is logged as such", async () => {
    const api = new FakeAPI();
    const me = api.client({ role: "user", maxRetries: 0 });
    await me.account.getMe();
    api.resetLog();
    api.failNext({ network: "undecodable", path: "/me" });
    await expect(me.account.getMe()).rejects.toBeInstanceOf(sdk.NetworkError);
    expect(api.requests.map((r) => r.answer)).toEqual(["network:undecodable"]);
  });

  it("signing in as a seeded person follows their license", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer();
    const licenses = Object.fromEntries(s.people.map((p) => [p.email, p.license]));
    expect(licenses["dana.cho@example.com"]).toBe("base_manager");
    expect(licenses["base.user11@example.com"]).toBe("base_user");
    expect(s.people.find((p) => p.email === "base.user11@example.com")).toMatchObject({ teams: [s.customer.teams[0]!.locationId], lines: ["2011"] });
    api.seedCalls(4, { locationId: s.customer.teams[0]!.locationId, recording: true, topics: true });
    const user = api.client({ role: "user", asUser: "base.user11@example.com" });
    const manager = api.client({ role: "user", asUser: s.managers["dana.cho@example.com"] });
    expect((await user.conversations.calls()).length).toBe(2);
    expect((await manager.conversations.calls()).length).toBe(4);
    expect(await user.conversations.alerts()).toEqual([]);
    expect((await manager.conversations.alerts()).length).toBe(2);
    expect((await user.conversations.me()).email).toBe("base.user11@example.com");
    const denied: any = await user.conversations.topics().catch((e) => e); // no Insights Hub for a Base User
    expect(denied).toBeInstanceOf(sdk.ApiError);
    expect(denied.status).toBe(403);
    const topics = await manager.conversations.topics();
    expect(topics.rising[0]!.slug).toBe("service");
    const brief = (await manager.conversations.calls())[0]!;
    const link = await manager.conversations.recordingLink(brief.id);
    expect(link!.url!.startsWith("https://media.example.com/")).toBe(true);
    expect(link!.expiresAt).not.toBeNull();
    const team = (await manager.conversations.teams()).find((t) => t.kind === "team")!;
    const view = await manager.conversations.teamView(team);
    expect(view.briefs.length).toBe(4);
    expect(view.openTasks.length).toBeGreaterThan(0);
    expect(() => api.client({ role: "user", asUser: "nobody@example.com" })).toThrow(InvalidRequestError);
    expect(() => api.client({ role: "admin", asUser: "base.user11@example.com" })).toThrow(InvalidRequestError);
  });

  it("two clients for one login share its sessions", async () => {
    const api = new FakeAPI();
    await api.seedCustomer();
    const a = api.client({ role: "user", asUser: "base.user11@example.com" });
    const b = api.client({ role: "user", asUser: "base.user11@example.com" });
    await a.account.getMe();
    await b.account.getMe();
    expect(new Set(api.authLog.map(([, email]) => email))).toEqual(new Set(["base.user11@example.com"]));
  });

  it.each([
    ["mfa_required", sdk.MfaRequiredError],
    ["password_expired", sdk.PasswordExpiredError],
    ["invalid_credentials", sdk.AuthError],
  ] as const)("sign-in outcome %s", async (outcome, error) => {
    const api = new FakeAPI();
    api.failNext({ signIn: outcome });
    await expect(api.client({ role: "user" }).account.getMe()).rejects.toBeInstanceOf(error);
    expect(() => api.failNext({ signIn: "nope" as never })).toThrow(InvalidRequestError);
    expect(() => api.failNext({ signIn: "mfa_required", status: 500 })).toThrow(InvalidRequestError);
  });
});

describe("account results and members", () => {
  it("Member.teams lists every team of the person", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer({ people: false });
    const acc = api.client({ role: "admin" }).accounts;
    const east = await acc.addTeam(s.customer, EAST, eastConn());
    const person = { email: "lee.park@example.com", firstName: "Lee", lastName: "Park" };
    const first = await acc.addBaseManager(s.customer, person, { teams: [s.customer.teams[0]!], invite: false });
    expect(first.teams).toEqual([s.customer.teams[0]!.locationId]);
    const again = await acc.addBaseManager(s.customer, person, { teams: [east], invite: false });
    const listed = (await acc.listMembers(s.customer)).find((m) => m.userId === again.userId)!;
    expect([...again.teams].sort()).toEqual([...listed.teams].sort());
    expect([...again.teams].sort()).toEqual([s.customer.teams[0]!.locationId, east.locationId].sort());
  });

  it("the typed result names exist and match", async () => {
    const api = new FakeAPI();
    const s = await api.seedCustomer();
    const acc = api.client({ role: "admin" }).accounts;
    const act: sdk.AlertActivation = await acc.activateAlerts(s.customer);
    expect(Object.keys(act).sort()).toEqual(["noManager", "switchedOn"]);
    const rep: sdk.LicenseReport = await acc.licenseReport(s.customer);
    expect(Object.keys(rep).sort()).toEqual(["baseManager", "baseUser", "integration", "members", "other", "teams"]);
    const sync: sdk.LineSyncReport = await acc.syncLines(s.customer, { dryRun: true });
    const t: sdk.TeamLines = sync.teams[s.customer.teams[0]!.locationId]!;
    expect(Object.keys(t).sort()).toEqual(["firstAlert", "holders", "insightsHub", "lines", "other", "team"]);
    const d: sdk.LineDiff = t.firstAlert;
    expect(Object.keys(d).sort()).toEqual(["add", "remove"]);
    const rem: sdk.RemovalSummary = await acc.removeUser(s.customer, s.baseUsers["base.user12@example.com"]!);
    expect(Object.keys(rem).sort()).toEqual(["deactivated", "license", "notes", "releasedLines", "userId"]);
    const off: sdk.OffboardSummary = await acc.offboardCustomer(s.customer);
    expect(Object.keys(off).sort()).toEqual(["companyDeactivated", "connectorsDeactivated", "firstAlertWebhooksCleared", "integrationUsersDeactivated", "webhooksPaused"]);
  });
});

describe("conversations.teams() and out-of-order deliveries", () => {
  it("teams first, in name order, then Management", async () => {
    const api = new FakeAPI();
    await api.seedCustomer({ teams: 2 });
    const teams = await api.client({ role: "user", asUser: "dana.cho@example.com" }).conversations.teams();
    expect(teams.map((t) => t.kind)).toEqual(["team", "team", "management"]);
    expect(teams.slice(0, 2).map((t) => t.name)).toEqual(teams.slice(0, 2).map((t) => t.name).sort());
  });

  it("an older retry never overwrites newer data", async () => {
    const dedup = new Deduplicator();
    const store = new Map<string, any>();
    let fail = true;
    const receive = async (body: unknown): Promise<number> => {
      const raw = JSON.stringify(body);
      const ev = parseAfterCallEvent(raw);
      if (await dedup.seen(ev)) return 204;
      try {
        if (fail) {
          fail = false;
          throw new Error("store down");
        }
        const key = upsertKey(ev);
        if (store.has(key) && isOlder(ev, store.get(key))) {
          await dedup.remember(ev);
          return 204;
        }
        store.set(key, ev);
      } catch {
        return 503;
      }
      await dedup.remember(ev);
      return 204;
    };
    const v1 = structuredClone(SAMPLE);
    v1.summary.text = "first summary";
    v1.timestamp = "2026-11-02T16:46:12Z";
    const v2 = structuredClone(SAMPLE);
    v2.summary.text = "newer summary";
    v2.timestamp = "2026-11-02T16:50:00Z";
    expect(await receive(v1)).toBe(503);
    expect(await receive(v2)).toBe(204);
    expect(await receive(v1)).toBe(204); // the sender retries v1: older, so not stored
    expect([...store.values()][0].summary.text).toBe("newer summary");
    const same = structuredClone(v2);
    same.summary.text = "same timestamp, later arrival";
    expect(await receive(same)).toBe(204);
    expect([...store.values()][0].summary.text).toBe("same timestamp, later arrival");
    expect(isOlder(v1, null as never)).toBe(false);
    expect(isOlder({ alert_id: "fa-1" }, v2)).toBe(false);
    expect(isOlder("2026-11-02T16:46:12Z", "2026-11-02T16:46:12.000001Z")).toBe(true);
    expect(isOlder(new Date("2026-11-02T16:46:12Z"), "2026-11-02T16:46:12Z")).toBe(false);
  });
});
