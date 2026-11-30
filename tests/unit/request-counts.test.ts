// Pins how many requests the common helpers make, measured against the fake (sign-in not counted). The
// README's "How many requests" table quotes these numbers: change both together.
import { describe, expect, it } from "vitest";
import { ConnectorSpec, type CustomerSpec } from "../../src/index.js";
import { FakeAPI } from "../../src/testing/index.js";

// helper -> [1-team customer, 10-team customer]; each measured with a fresh client, so GET /me is included.
// Same table as the Python SDK's request-count test. A Customer object costs one live read of the company's
// location list; a team a helper touches has its groups and rules listed live unless this call just read it.
const EXPECTED: Record<string, [number | null, number]> = {
  create_customer: [34, 34],
  "add_team (2nd team)": [null, 23],
  "add_team (10th team)": [null, 23],
  "create_customer, re-run": [18, 18],
  add_base_user: [36, 90],
  "add_base_manager (every team)": [32, 158],
  "activate_alerts (Customer)": [15, 105],
  "set_alerts (both phrase alerts, Customer)": [8, 62],
  "activate_alerts (company id)": [21, 120],
  "sync_lines (Customer)": [11, 65],
  "sync_lines (company id)": [19, 100],
  "license_report (Customer)": [8, 35],
  "license_report (company id)": [16, 70],
  "calls (one page)": [2, 2],
  brief: [3, 3],
};

const spec = (): CustomerSpec => ({
  companyName: "Riverbend Auto Group",
  admin: { email: "pat.lee@example.com", firstName: "Pat", lastName: "Lee", phoneNumber: "+15555550100" },
  team: { name: "Riverbend - Main", street: "100 River Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" },
  connector: ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend1.example.com", "example-key"),
  mfaOff: true,
});

type Acc = ReturnType<FakeAPI["client"]>["accounts"];
type Seeded = Awaited<ReturnType<FakeAPI["seedCustomer"]>>;

async function measure(teams: number): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  let api = new FakeAPI();
  let start = api.requests.length;
  const cust = await api.client({ role: "admin" }).accounts.createCustomer(spec());
  out.create_customer = api.requests.length - start;
  out["add_team (2nd team)"] = out["add_team (10th team)"] = null;
  for (let i = 1; i < teams; i++) {
    start = api.requests.length;
    await api.client({ role: "admin" }).accounts.addTeam(
      cust,
      { name: `Riverbend - Team ${i + 1}`, street: `${100 + i} River Rd`, city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" },
      ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", `riverbend${i + 1}.example.com`, "example-key"),
    );
    if (i === 1) out["add_team (2nd team)"] = api.requests.length - start;
    if (i === 9) out["add_team (10th team)"] = api.requests.length - start;
  }
  start = api.requests.length;
  await api.client({ role: "admin" }).accounts.createCustomer({ ...spec(), companyId: cust.companyId });
  out["create_customer, re-run"] = api.requests.length - start;

  api = new FakeAPI();
  const seeded = await api.seedCustomer({ teams }); // two Base Users per team and one manager on every team
  start = api.requests.length;
  // by company id, as most callers store it: the layout is read first
  await api.client({ role: "admin" }).accounts.addBaseUser(seeded.companyId, { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" }, { team: seeded.customer.teams[0]!.locationId, line: "2999" });
  out.add_base_user = api.requests.length - start;
  start = api.requests.length;
  await api.client({ role: "admin" }).accounts.addBaseManager(seeded.customer, { email: "lee.park@example.com", firstName: "Lee", lastName: "Park" }, { teams: [...seeded.customer.teams], line: "2002" });
  out["add_base_manager (every team)"] = api.requests.length - start;
  const ids = api.seedCalls(3);
  start = api.requests.length;
  await api.client({ role: "user" }).conversations.calls();
  out["calls (one page)"] = api.requests.length - start;
  start = api.requests.length;
  await api.client({ role: "user" }).conversations.brief(ids[0]!);
  out.brief = api.requests.length - start;
  // company-id rows on a fresh customer, so the first run's writes are counted
  for (const [name, run] of [
    // each on a freshly seeded customer: two Base Users per team, one manager, alert rules off
    ["activate_alerts (Customer)", (a: Acc, s: Seeded) => a.activateAlerts(s.customer)],
    ["activate_alerts (company id)", (a: Acc, s: Seeded) => a.activateAlerts(s.companyId)],
    ["set_alerts (both phrase alerts, Customer)", (a: Acc, s: Seeded) => a.setAlerts(s.customer, { customerThreat: { phrases: ["example phrase one"] }, upsetCustomer: { phrases: ["example phrase two"] } })],
    ["sync_lines (Customer)", (a: Acc, s: Seeded) => a.syncLines(s.customer)],
    ["sync_lines (company id)", (a: Acc, s: Seeded) => a.syncLines(s.companyId)],
    ["license_report (Customer)", (a: Acc, s: Seeded) => a.licenseReport(s.customer)],
    ["license_report (company id)", (a: Acc, s: Seeded) => a.licenseReport(s.companyId)],
  ] as const) {
    const fresh = new FakeAPI();
    const s = await fresh.seedCustomer({ teams });
    const before = fresh.requests.length;
    await run(fresh.client({ role: "admin" }).accounts, s);
    out[name] = fresh.requests.length - before;
  }
  return out;
}

describe("request counts", () => {
  it.each([[0, 1], [1, 10]] as const)("column %i (%i team(s)) is pinned", async (col, teams) => {
    const got = await measure(teams);
    const want = Object.fromEntries(Object.entries(EXPECTED).map(([k, v]) => [k, v[col]]));
    expect(got).toEqual(want);
  });
});

// A ten-team customer end to end with a Customer object: create, nine addTeam, both phrase alerts, one manager
// per team, three Base Users per team, activate. The same total as the Python SDK's test.
const TEN_TEAM_SETUP = 2497; // about 8.3 minutes at the published 5 requests a second

describe("ten-team setup", () => {
  it("makes the pinned number of requests", async () => {
    const api = new FakeAPI();
    const acc = api.client({ role: "admin" }).accounts;
    const cust = await acc.createCustomer(spec());
    for (let i = 1; i < 10; i++) {
      await acc.addTeam(
        cust,
        { name: `Riverbend - Team ${i + 1}`, street: `${100 + i} River Rd`, city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" },
        ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", `riverbend${i + 1}.example.com`, "example-key"),
      );
    }
    await acc.setAlerts(cust, { customerThreat: { phrases: ["example phrase one"] }, upsetCustomer: { phrases: ["example phrase two"] } });
    for (const [i, t] of cust.teams.entries()) {
      await acc.addBaseManager(cust, { email: `manager${i}@example.com`, firstName: "Team", lastName: `Manager ${i}` }, { teams: [t], line: `20${String(i).padStart(2, "0")}`, invite: false });
      for (let j = 0; j < 3; j++) {
        await acc.addBaseUser(cust, { email: `user${i}${j}@example.com`, firstName: "Base", lastName: `User ${i}${j}` }, { team: t, line: `3${String(i).padStart(2, "0")}${j}`, invite: false });
      }
    }
    await acc.activateAlerts(cust);
    expect(api.requests.length).toBe(TEN_TEAM_SETUP);
  });
});
