// 0.5.1: Base Users have First Alert for the alerts assigned to them, and every published operation has a method.
import { describe, expect, it } from "vitest";
import { Client } from "../../src/index.js";
import { FAKE_API_KEY, FakeAPI } from "../../src/testing/index.js";
import { jsonResponse } from "./mock-fetch.js";

async function seeded() {
  const api = new FakeAPI();
  const sc = await api.seedCustomer({ teams: 1 });
  const c = api.client({ role: "admin" });
  const team = sc.customer.teams[0]!;
  const uid = Object.values(sc.baseUsers)[0]!;
  const license = async () => (await c.accounts.listMembers(sc.customer)).find((m) => m.userId === uid)!.license;
  return { api: api as any, team, uid, license, c, cust: sc.customer };
}

describe("Base Users and First Alert", () => {
  it("has After Call and First Alert, in no group", async () => {
    const { api, team, uid, license } = await seeded();
    expect(api._users.get(uid)._products.get(team.locationId)).toEqual(new Set(["after-call-copilot", "first-alert-copilot"]));
    expect([...api._groups.values()].some((g: any) => g.members.includes(uid))).toBe(false);
    expect(await license()).toBe("base_user");
  });
  it("After Call alone is still a Base User", async () => {
    const { api, team, uid, license } = await seeded();
    api._users.get(uid)._products.set(team.locationId, new Set(["after-call-copilot"]));
    expect(await license()).toBe("base_user");
  });
  it("in an alert group they are other", async () => {
    const { api, team, uid, license } = await seeded();
    api._groups.get(team.groups.upsetCustomers!).members.push(uid);
    expect(await license()).toBe("other");
  });
  it("removeUser releases their line", async () => {
    const { api, team, uid, c, cust } = await seeded();
    const line = api._mappings.get(uid)[0].monitored_numbers[0];
    await c.accounts.removeUser(cust, uid);
    expect(JSON.stringify((await c.firstAlert.getFirstAlertConfig(team.locationId)).data)).not.toContain(`"${line}"`);
  });
});

const A = "0193a000-0000-7000-8000-00000000000a", B = "0193a000-0000-7000-8000-00000000000b";
const cases: Array<[string, string, (c: Client) => Promise<unknown>]> = [
  ["GET", `/resellers/${A}`, (c) => c.resellers.getReseller(A)],
  ["POST", `/companies/${A}/users/${B}/products/first-alert-copilot/enable`, (c) => c.products.enableCompanyUserProduct(A, B, "first-alert-copilot")],
  ["POST", `/companies/${A}/users/${B}/products/first-alert-copilot/disable`, (c) => c.products.disableCompanyUserProduct(A, B, "first-alert-copilot")],
  ["GET", "/alerts/assignees", (c) => c.alerts.listAlertHolders()],
  ["PATCH", `/alerts/${A}`, (c) => c.alerts.assignAlert(A, { assignee_user_id: B, expected_assignee_user_id: null })],
  ["GET", `/alerts/${A}/assignees`, (c) => c.alerts.listAlertAssignees(A)],
  ["POST", `/alerts/${A}/status-changes`, (c) => c.alerts.changeAlertStatus(A, { status: "resolved", expected_status: "new", expected_assignee_user_id: null })],
  ["GET", `/alerts/${A}/status-changes`, (c) => c.alerts.listAlertStatusChanges(A)],
  ["GET", `/alerts/${A}/status-changes/${B}`, (c) => c.alerts.getAlertStatusChange(A, B)],
  ["GET", `/alerts/${A}/activity`, (c) => c.alerts.listAlertActivity(A)],
];

describe("new operations", () => {
  it.each(cases)("%s %s", async (method, path, call) => {
    const seen: Array<{ method: string; path: string; body: any }> = [];
    const fetch = async (url: any, init: any) => {
      seen.push({ method: init?.method ?? "GET", path: new URL(String(url)).pathname, body: init?.body });
      return jsonResponse(200, { data: {}, meta: { has_more: false, next_cursor: null } });
    };
    await call(new Client({ apiKey: FAKE_API_KEY, fetch: fetch as any }));
    expect(seen.map((s) => [s.method, s.path])).toEqual([[method, "/api/v1" + path]]);
    if (method === "PATCH") expect(JSON.parse(seen[0]!.body)).toEqual({ assignee_user_id: B, expected_assignee_user_id: null });
  });
});
