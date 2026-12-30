// The account layer against the in-memory fake API.
import { beforeEach, describe, expect, it } from "vitest";
import {
  AccountError,
  ConflictError,
  ConnectorError,
  ConnectorSpec,
  ExtensionMappingError,
  InvalidRequestError,
  WrongLoginError,
  type Customer,
} from "../../src/index.js";
import { FakeAPI } from "../../src/testing/index.js";
import {
  ALERT_GROUPS,
  ALERTS,
  CONN,
  COMPANY,
  EAST,
  EAST_CONN,
  MGMT,
  TEAM,
  TEAM_GROUPS,
  THREAT,
  UPSET,
  addCompany,
  addLocation,
  invariants,
  person,
  rule,
  sorted,
  spec,
} from "./support.js";

let api: FakeAPI;
let client: ReturnType<FakeAPI["client"]>;
let customer: Customer;

beforeEach(async () => {
  api = new FakeAPI();
  client = api.client();
});

async function created(): Promise<Customer> {
  return (customer = await client.accounts.createCustomer(spec()));
}


// ---------------------------------------------------------------------- create

describe("create", () => {
  it("follows the setup flow", async () => {
    const cust = await client.accounts.createCustomer(spec());
    const order: [string, RegExp][] = [
      ["POST", /^\/resellers\/[^/]+\/companies$/],
      ["PATCH", /^\/companies\/[^/]+$/],
      ["POST", /^\/companies\/[^/]+\/domains$/],
      ["POST", /^\/companies\/[^/]+\/locations$/],
      ["POST", /^\/locations\/[^/]+\/connectors$/],
      ["POST", /^\/locations\/[^/]+\/user-groups$/],
      ["POST", /^\/locations\/[^/]+\/first-alert\/rules$/],
      ["POST", /^\/locations\/[^/]+\/insights-hub\/setup$/],
    ];
    const seq = api.writesSince();
    let pos = -1;
    for (const [m, pat] of order) {
      const at = seq.findIndex(([mm, pp], i) => mm === m && pat.test(pp) && i > pos);
      expect(at, `${m} ${pat}`).toBeGreaterThan(pos);
      pos = at;
    }
    const company = api._companies.get(cust.companyId);
    expect(company.mfa_enforced).toBe(false);
    expect(company.enabled_products).toEqual(["after-call-copilot", "first-alert-copilot", "insights-hub"]);
    const team = cust.teams[0]!;
    const mgmt = cust.management!;
    expect([team.name, team.kind, mgmt.name, mgmt.kind]).toEqual(["Riverbend - Main", "team", MGMT, "management"]);
    expect(api.count("POST", "/companies/[^/]+/locations")).toBe(2);
    // five groups on the team, the weekly reports group at Management
    expect([...api._groups.values()].filter((g) => g.location_id === team.locationId).map((g) => g.group_name).sort()).toEqual([...TEAM_GROUPS].sort());
    expect([...api._groups.values()].filter((g) => g.location_id === mgmt.locationId).map((g) => g.group_name)).toEqual(["Insights Hub Weekly Reports"]);
    // three rules, switched off, each routed to its group, at the documented levels and priorities
    const [ct, uc, ls] = ["Customer Threat", "Upset Customer", "Low Sentiment"].map((n) => rule(api, team.locationId, n));
    expect([ct.priority, uc.priority, ls.priority]).toEqual(["high", "medium", "low"]);
    expect(ct.triggers).toEqual([
      { trigger_type: "sentiment", config: { operator: "lt", threshold: -20 } },
      { trigger_type: "keyword_match", config: { keywords: THREAT, match_logic: "any" } },
    ]);
    expect(uc.triggers[0].config.threshold).toBe(-20);
    expect(uc.triggers[1].config.keywords).toEqual(UPSET);
    expect(ls.triggers).toEqual([{ trigger_type: "sentiment", config: { operator: "lt", threshold: -40 } }]);
    expect(ct.match_logic).toBe("all");
    expect(uc.match_logic).toBe("all");
    expect(ls.match_logic).toBe("any");
    expect(ct.groups).toEqual([{ id: team.groups.customerThreats }]);
    expect(uc.groups).toEqual([{ id: team.groups.upsetCustomers }]);
    expect(ls.groups).toEqual([{ id: team.groups.lowSentimentCalls }]);
    expect([...api._rules.values()].some((r) => r.enabled)).toBe(false);
    expect([team.rules.customerThreat, team.rules.upsetCustomer, team.rules.lowSentiment]).toEqual([ct.id, uc.id, ls.id]);
    expect(mgmt.rules).toEqual({ customerThreat: null, upsetCustomer: null, lowSentiment: null });
    // connector on each location, named "<location> phone system"
    expect([...api._connectors.values()].map((c) => c.name).sort()).toEqual([`${MGMT} phone system`, "Riverbend - Main phone system"].sort());
    expect(team.connectorStatus).toBe("active");
    expect(mgmt.connectorStatus).toBe("active");
    expect(team.connectorId).not.toBe(mgmt.connectorId);
    expect(api._ihSetup.get(team.locationId).group_access).toEqual([team.groups.insightsHubAccess]);
    expect(cust.ssoTxtRecord).toEqual({ name: "_ic-verify.riverbend.example.com", value: "abc" });
    expect(cust.pending).toEqual([]);
    expect(cust.created).toContain("company");
    const locBody = api.requests.find((x) => x.method === "POST" && x.path.endsWith("/locations"))!.body;
    expect(Object.keys(locBody).sort()).toEqual(["city", "country", "enabled_products", "location_name", "state", "street", "vertical_id", "zipcode"]);
    invariants(api);
  });

  it("a re-run writes nothing", async () => {
    await created();
    const start = api.requests.length;
    const again = await client.accounts.createCustomer(spec({ companyId: customer.companyId }));
    expect(api.writesSince(start)).toEqual([]);
    expect(again.companyId).toBe(customer.companyId);
    expect(again.teams[0]!.locationId).toBe(customer.teams[0]!.locationId);
    expect(again.teams[0]!.rules).toEqual(customer.teams[0]!.rules);
    expect(again.management!.groups).toEqual(customer.management!.groups);
    expect(again.created).toEqual([]);
    expect(again.existing.length).toBeGreaterThan(0);
  });

  it("a re-run switches monitor-all off", async () => {
    await created();
    api._ihConfig.set(customer.teams[0]!.locationId, true);
    api._ihConfig.set(customer.management!.locationId, true);
    await client.accounts.createCustomer(spec());
    expect([...api._ihConfig.values()].some(Boolean)).toBe(false);
  });

  it("without phrases leaves them pending", async () => {
    const cust = await client.accounts.createCustomer(spec({ alerts: null }));
    const team = cust.teams[0]!;
    expect(cust.pending).toEqual(["customerThreat", "upsetCustomer"]);
    expect([...api._rules.values()].map((r) => r.name)).toEqual(["Low Sentiment"]);
    expect([...api._groups.values()].filter((g) => g.location_id === team.locationId).length).toBe(5);
    const changed = await client.accounts.setAlerts(cust, ALERTS);
    expect(changed.length).toBe(2);
    expect(cust.pending).toEqual([]);
    expect(rule(api, team.locationId, "Customer Threat").triggers[1].config.keywords).toEqual(THREAT);
    expect((await client.accounts.getCustomer(cust.companyId)).pending).toEqual([]);
    const start = api.requests.length;
    expect(await client.accounts.setAlerts(cust, ALERTS)).toEqual([]);
    expect(api.writesSince(start)).toEqual([]);
  });

  it("alert levels and phrases change independently", async () => {
    await created();
    const lid = customer.teams[0]!.locationId;
    await client.accounts.setAlerts(customer, { customerThreat: { sentimentBelow: -30 }, lowSentiment: { sentimentBelow: -55 } });
    let ct = rule(api, lid, "Customer Threat");
    expect(ct.triggers[0].config.threshold).toBe(-30);
    expect(ct.triggers[1].config.keywords).toEqual(THREAT);
    expect(rule(api, lid, "Low Sentiment").triggers[0].config.threshold).toBe(-55);
    await client.accounts.setAlerts(customer, { customerThreat: { phrases: ["example new"] } });
    ct = rule(api, lid, "Customer Threat");
    expect(ct.triggers[0].config.threshold).toBe(-30);
    expect(ct.triggers[1].config.keywords).toEqual(["example new"]);
    expect(rule(api, lid, "Upset Customer").triggers[1].config.keywords).toEqual(UPSET);
  });

  it.each([
    ["level 0", { sentimentBelow: 0 }],
    ["level -101", { sentimentBelow: -101 }],
    ["empty phrases", { phrases: [] }],
    ["phrases as one string", { phrases: "one phrase" as unknown as string[] }],
  ])("refuses bad alert settings before any write (%s)", async (_name, bad) => {
    await expect(client.accounts.createCustomer(spec({ alerts: { customerThreat: bad } }))).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(client.accounts.createCustomer(spec({ alerts: { lowSentiment: { phrases: ["x"] } } }))).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writesSince()).toEqual([]);
  });

  it("setAlerts keeps the on/off state", async () => {
    await created();
    const lid = customer.teams[0]!.locationId;
    rule(api, lid, "Customer Threat").enabled = true;
    await client.accounts.setAlerts(customer, { customerThreat: { sentimentBelow: -25 } });
    expect(rule(api, lid, "Customer Threat").enabled).toBe(true);
    expect(rule(api, lid, "Upset Customer").enabled).toBe(false);
  });

  it("an inactive company needs reactivate", async () => {
    await created();
    api._companies.get(customer.companyId).is_active = false;
    await expect(client.accounts.createCustomer(spec())).rejects.toBeInstanceOf(InvalidRequestError);
    await client.accounts.createCustomer(spec({ reactivate: true }));
    expect(api._companies.get(customer.companyId).is_active).toBe(true);
  });

  it("the Management name is reserved", async () => {
    await expect(client.accounts.createCustomer(spec({ team: { ...TEAM, name: MGMT } }))).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writesSince()).toEqual([]);
  });

  it("a user login is refused", async () => {
    api._role = "frontline_user";
    const e = await api.client().accounts.createCustomer(spec()).catch((x) => x);
    expect(e).toBeInstanceOf(WrongLoginError);
    expect(String(e.message)).toContain("administrator");
    expect(api.writesSince()).toEqual([]);
  });
});

// ---------------------------------------------------------------------- company matching

describe("company matching", () => {
  it("a same name with another contact is refused before any write", async () => {
    addCompany(api, COMPANY, "someone.else@example.com");
    const e = await client.accounts.createCustomer(spec()).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect(e.code).toBe("company_name_conflict");
    expect(String(e.message)).toContain("companyId");
    expect(api.writesSince()).toEqual([]);
  });

  it("the same name and contact is reused", async () => {
    const cid = addCompany(api, COMPANY, "PAT@example.com ");
    const cust = await client.accounts.createCustomer(spec());
    expect(cust.companyId).toBe(cid);
    expect(cust.existing).toContain("company");
    expect(api.count("POST", "/resellers/[^/]+/companies")).toBe(0);
    expect(api._companies.get(cid).enabled_products).toEqual(["after-call-copilot", "first-alert-copilot", "insights-hub"]);
  });

  it("an explicit company id wins", async () => {
    addCompany(api, COMPANY, "other@example.com");
    const mine = addCompany(api, COMPANY + " (East)", "pat@example.com");
    expect((await client.accounts.createCustomer(spec({ companyId: mine }))).companyId).toBe(mine);
  });
});

// ---------------------------------------------------------------------- connectors

describe("connectors", () => {
  it("the spec hides secrets", () => {
    const cs = new ConnectorSpec("examplepbx", { host: "pbx.example.com", client_secret: "S3CRET", API_TOKEN: "T0KEN", password: "PW" });
    const text = String(cs) + JSON.stringify(cs) + JSON.stringify(cs.config) + String(cs.config) + String(CONN) + JSON.stringify(CONN);
    for (const secret of ["S3CRET", "T0KEN", "PW", "test-key-123"]) expect(text).not.toContain(secret);
    expect(text).toContain("pbx.example.com");
    expect(cs.config.client_secret).toBe("S3CRET");
  });

  it("a type no list names reaches the request, with no type-list read first", async () => {
    api = new FakeAPI({ strict: false });
    const c = api.client();
    await c.accounts.createCustomer(spec({ connector: new ConnectorSpec("brandnewpbx", { host: "pbx.example.com", domain: "d.example", api_key: "K" }) }));
    expect(api.requests.some((r) => r.path.includes("connector-types"))).toBe(false);
    expect(new Set([...api._connectors.values()].map((x) => x.type))).toEqual(new Set(["brandnewpbx"]));
  });

  it("another connector type from type and config", async () => {
    const other = new ConnectorSpec("examplepbx", { host: "pbx.example.com", domain: "rb.example", api_token: "T0KEN-SECRET" });
    api = new FakeAPI({ strict: false }); // the spec lists one connector type; strict mode would refuse this one
    const c = api.client();
    const cust = await c.accounts.createCustomer(spec({ connector: other }));
    expect(new Set([...api._connectors.values()].map((x) => x.type))).toEqual(new Set(["examplepbx"]));
    expect([...api._connectors.values()].every((x) => x.config.host === "pbx.example.com")).toBe(true);
    expect(api._secretsSent[0]).toEqual({ host: "pbx.example.com", domain: "rb.example", api_token: "T0KEN-SECRET" });
    expect(JSON.stringify(cust)).not.toContain("T0KEN-SECRET");
    const start = api.requests.length;
    await c.accounts.createCustomer(spec({ connector: other, companyId: cust.companyId }));
    expect(api.writesSince(start)).toEqual([]);
  });

  it("a type the platform does not know is its to refuse (strict fake: 422), with no key in the message", async () => {
    const bad = new ConnectorSpec("nosuchpbx", { api_key: "K-SECRET" });
    const e = await client.accounts.createCustomer(spec({ connector: bad })).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(String(e.message) + String(e.cause?.message)).not.toContain("K-SECRET");
    expect(api.requests.some((r) => r.path.includes("connector-types"))).toBe(false);
    expect(api._connectors.size).toBe(0);
  });

  async function createWithConnectorStop(c: ReturnType<FakeAPI["client"]>, s: ReturnType<typeof spec>) {
    // createCustomer builds everything, then stops at "connectors" when a connector is not active
    const e = await c.accounts.createCustomer(s).catch((x) => x);
    expect(e).toBeInstanceOf(AccountError);
    expect(e.step).toBe("connectors");
    expect(Array.isArray((e.result as Customer).teams)).toBe(true);
    return e as AccountError;
  }

  it("a connector error is recorded and a fixed key repairs it", async () => {
    api.connectorOutcome = "error";
    const c = api.client();
    const err = await createWithConnectorStop(c, spec({ ssoDomain: null }));
    expect(err.cause).toBeInstanceOf(ConnectorError);
    expect((err.cause as ConnectorError).stateReason).toBe("invalid_permissions");
    expect(err.message).not.toContain("test-key-123");
    const first = err.result as Customer;
    expect(first.teams[0]!.connectorStatus).toBe("error");
    expect(first.teams[0]!.connectorStateReason).toBe("invalid_permissions");
    expect(first.teams[0]!.rules.lowSentiment).toBeTruthy(); // the rest is still built
    api.connectorOutcome = "active";
    const fixed = ConnectorSpec.netsapiens(CONN.config.api_url as string, CONN.config.domain as string, "NEW-KEY");
    const again = await c.accounts.createCustomer(spec({ connector: fixed, companyId: first.companyId, ssoDomain: null }));
    expect(again.teams[0]!.connectorId).toBe(first.teams[0]!.connectorId);
    expect(again.teams[0]!.connectorStatus).toBe("active");
    expect(api._connectors.get(first.teams[0]!.connectorId!)._key).toBe("NEW-KEY");
    expect(api.count("POST", "/locations/[^/]+/connectors")).toBe(2); // never a second one per location
  });

  it("the same domain under another name is reused", async () => {
    await created();
    const renamed = ConnectorSpec.netsapiens(CONN.config.api_url as string, (CONN.config.domain as string).toUpperCase(), "KEY", { name: "Phones" });
    const again = await client.accounts.createCustomer(spec({ connector: renamed, companyId: customer.companyId }));
    expect(again.teams[0]!.connectorId).toBe(customer.teams[0]!.connectorId);
    expect(api.count("POST", "/locations/[^/]+/connectors")).toBe(2);
    expect(api._connectors.get(customer.teams[0]!.connectorId!).name).toBe("Phones");
  });

  it("setConnector attaches one later and refuses an active one", async () => {
    const cust = await client.accounts.createCustomer(spec({ connector: null, ssoDomain: null }));
    expect(cust.teams[0]!.connectorId).toBeNull();
    expect(api._connectors.size).toBe(0);
    const teams = await client.accounts.setConnector(cust, CONN);
    expect(teams.map((t) => t.kind)).toEqual(["team", "management"]);
    expect(teams.every((t) => t.connectorStatus === "active")).toBe(true);
    const start = api.requests.length;
    await client.accounts.setConnector(cust, CONN);
    expect(api.writesSince(start)).toEqual([]);
    await expect(client.accounts.setConnector(cust, EAST_CONN)).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writesSince(start)).toEqual([]);
  });
});

// ---------------------------------------------------------------------- teams

describe("teams", () => {
  it("addTeam copies the first team's alerts", async () => {
    await created();
    await client.accounts.setAlerts(customer, { upsetCustomer: { sentimentBelow: -35 } });
    const east = await client.accounts.addTeam(customer, EAST, EAST_CONN);
    expect(east.kind).toBe("team");
    expect(east.connectorStatus).toBe("active");
    expect(customer.teams.length).toBe(2);
    expect(rule(api, east.locationId, "Customer Threat").triggers[1].config.keywords).toEqual(THREAT);
    expect(rule(api, east.locationId, "Upset Customer").triggers[0].config.threshold).toBe(-35);
    expect([...api._rules.values()].filter((r) => r.location_id === east.locationId).some((r) => r.enabled)).toBe(false);
    expect([...api._groups.values()].filter((g) => g.location_id === east.locationId).length).toBe(5);
    const start = api.requests.length;
    const again = await client.accounts.addTeam(customer.companyId, EAST, EAST_CONN);
    expect(again.locationId).toBe(east.locationId);
    expect(api.writesSince(start)).toEqual([]);
    await expect(client.accounts.addTeam(customer, EAST, null as never)).rejects.toBeInstanceOf(InvalidRequestError);
    const other = await client.accounts.addTeam(customer, { ...EAST, name: "Riverbend - West" }, EAST_CONN, { alerts: { lowSentiment: { sentimentBelow: -60 } } });
    expect(rule(api, other.locationId, "Low Sentiment").triggers[0].config.threshold).toBe(-60);
    invariants(api);
  });

  it("getCustomer reads the layout", async () => {
    await created();
    await client.accounts.addTeam(customer, EAST, EAST_CONN);
    const got = await client.accounts.getCustomer(customer.companyId);
    expect(got.management).toEqual(customer.management);
    expect(got.teams.map((t) => t.locationId)).toEqual(customer.teams.map((t) => t.locationId));
    expect(got.teams[0]!.groups).toEqual(customer.teams[0]!.groups);
    expect(got.teams[0]!.rules).toEqual(customer.teams[0]!.rules);
    expect(got.pending).toEqual([]);
    expect(got.ssoDomainId).toBe("dom-1");
  });

  it("an old layout is reported with what is missing", async () => {
    const cid = addCompany(api, COMPANY, "pat@example.com");
    const lid = addLocation(api, cid, "Riverbend - Main");
    api._groups.set("old-group", { id: "old-group", location_id: lid, group_name: "Manager Alerts", members: [] });
    const got = await client.accounts.getCustomer(cid);
    expect(got.pending).toContain("management location");
    expect(got.pending).toContain("customerThreat");
    expect(got.pending).toContain("Riverbend - Main: group Customer Threats");
    expect(got.pending).toContain("Riverbend - Main: rule Low Sentiment");
  });
});

// ---------------------------------------------------------------------- people

describe("people", () => {
  it("addBaseUser", async () => {
    await created();
    const team = customer.teams[0]!;
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], line: "2001", invite: false });
    const start = api.requests.length;
    const bu = await client.accounts.addBaseUser(customer, person(1), { team, line: "2101" });
    const writes = api.writesSince(start);
    expect(writes[0]![1].endsWith("/users")).toBe(true);
    expect(writes.at(-1)![1].endsWith(`/${bu.userId}/resend-invitation`)).toBe(true);
    const create = api.requests.find((x) => x.method === "POST" && x.path.endsWith("/users") && x.body.email === "user1@example.com")!.body;
    expect(create.send_invitation).toBe(false);
    expect(create.location_ids).toEqual([team.locationId]);
    expect(api.products(bu.userId, team.locationId)).toEqual(new Set(["after-call-copilot", "first-alert-copilot"]));
    expect(api._mappings.get(bu.userId)).toEqual([{ connector_id: team.connectorId, monitored_numbers: ["2101"] }]);
    expect(api.faNumbers(team.locationId)).toEqual(["2101"]);
    expect(api.ihNumbers(team.locationId)).toEqual(["2101"]);
    expect(api.numbers(mgr.userId, team.connectorId!)).toEqual(["2101"]);
    expect(api._emailPrefs.get(`${team.locationId}:${bu.userId}`)!.masterEnabled).toBe(false);
    expect([bu.created, bu.invited, bu.license]).toEqual([true, true, "base_user"]);
    expect(api._invitations).toEqual([bu.userId]);
    const s2 = api.requests.length;
    const again = await client.accounts.addBaseUser(customer, person(1), { team, line: "2101" });
    expect(again.userId).toBe(bu.userId);
    expect([again.created, again.invited]).toEqual([false, false]);
    expect(api.writesSince(s2)).toEqual([]);
    invariants(api);
  });

  it("addBaseManager", async () => {
    await created();
    const team = customer.teams[0]!;
    const mgmt = customer.management!;
    await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    await client.accounts.addBaseUser(customer, person(3), { team, line: "2103", invite: false });
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], line: "2001", companyReports: true });
    expect(sorted(mgr.lines)).toEqual(["2001", "2101", "2103"]);
    expect(mgr.license).toBe("base_manager");
    expect(mgr.invited).toBe(true);
    expect(api.numbers(mgr.userId, mgmt.connectorId!)).toEqual(["2001"]);
    expect(sorted(api.numbers(mgr.userId, team.connectorId!))).toEqual(["2101", "2103"]);
    for (const lid of [team.locationId, mgmt.locationId]) {
      expect(api.products(mgr.userId, lid)).toEqual(new Set(["after-call-copilot", "first-alert-copilot", "insights-hub"]));
    }
    for (const name of TEAM_GROUPS) expect(api.groupMembers(team.locationId, name)).toContain(mgr.userId);
    expect(api.groupMembers(mgmt.locationId, "Insights Hub Weekly Reports")).toContain(mgr.userId);
    expect([...api.faNumbers(team.locationId), ...api.ihNumbers(team.locationId)]).not.toContain("2001");
    expect(api._emailPrefs.get(`${team.locationId}:${mgr.userId}`)!.masterEnabled).toBe(false);
    const other = await client.accounts.addBaseManager(customer, person(4), { teams: [team] });
    expect(api.groupMembers(mgmt.locationId, "Insights Hub Weekly Reports")).not.toContain(other.userId);
    // the options object is required: a bare list of teams is refused (and is a type error)
    // @ts-expect-error teams belong in the options object
    await expect(client.accounts.addBaseManager(customer, person(5), [team])).rejects.toBeInstanceOf(InvalidRequestError);
    invariants(api);
  });

  it("activateAlerts does not need a manager", async () => {
    await created();
    const team = customer.teams[0]!;
    let out = await client.accounts.activateAlerts(customer); // a team with no manager: alerts go on, and it is reported
    expect(out.switchedOn.length).toBe(3);
    expect(out.noManager[0]!.missing).toEqual(ALERT_GROUPS);
    expect([...api._rules.values()].every((r) => r.enabled)).toBe(true);
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], invite: false });
    const upset = api._groups.get(team.groups.upsetCustomers!);
    upset.members = upset.members.filter((m: string) => m !== mgr.userId);
    out = await client.accounts.activateAlerts(customer);
    expect(out.switchedOn).toEqual([]);
    expect(out.noManager[0]!.missing).toEqual(["Upset Customers"]);
    upset.members.push(mgr.userId);
    expect(await client.accounts.activateAlerts(customer)).toEqual({ switchedOn: [], noManager: [] });
    const start = api.requests.length;
    expect((await client.accounts.activateAlerts(customer)).switchedOn).toEqual([]);
    expect(api.writesSince(start)).toEqual([]);
  });

  it("a mapping failure raises AccountError and a re-run continues", async () => {
    api.connectorOutcome = "error";
    const c = api.client();
    const stop = (await c.accounts.createCustomer(spec({ ssoDomain: null })).catch((x) => x)) as AccountError;
    expect(stop.step).toBe("connectors");
    const cust = stop.result as Customer;
    const err = (await c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "2101" }).catch((x) => x)) as AccountError;
    expect(err).toBeInstanceOf(AccountError);
    expect(err.step).toBe("line");
    expect(err.cause).toBeInstanceOf(ExtensionMappingError);
    expect(api._users.has((err.result as any).userId)).toBe(true);
    expect(api._invitations).toEqual([]);
    expect(api._faConfig.get(cust.teams[0]!.locationId)).toBeUndefined();
    api._connectors.get(cust.teams[0]!.connectorId!).status = "active"; // the connector is fixed
    const again = await c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "2101" });
    expect(again.userId).toBe((err.result as any).userId);
    expect(again.created).toBe(false);
    expect(again.invited).toBe(true);
  });

  it("an integration user", async () => {
    await created();
    const team = customer.teams[0]!;
    const a = await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], invite: false });
    const integ = await client.accounts.addIntegrationUser(customer, person(9), { invite: false });
    expect(api._users.get(integ.userId).department).toBe("integration");
    expect(integ.lines).toEqual(["2101"]);
    expect(api._emailPrefs.get(`${team.locationId}:${integ.userId}`)!.masterEnabled).toBe(false);
    await client.accounts.addBaseUser(customer, person(3), { team, line: "2103", invite: false });
    expect(sorted(api.numbers(integ.userId))).toEqual(["2101", "2103"]);
    const by = await client.accounts.licenseReport(customer);
    expect([by.baseUser, by.baseManager, by.integration, by.other, by.teams]).toEqual([2, 1, 1, 0, 1]);
    const out = await client.accounts.removeUser(customer, integ.userId);
    expect(out.license).toBe("integration");
    expect(out.releasedLines).toEqual([]);
    expect(sorted(api.numbers(mgr.userId, team.connectorId!))).toEqual(["2101", "2103"]);
    expect(a.userId).toBeTruthy();
    await expect(client.accounts.addIntegrationUser(customer, { ...person(8), authMethod: "sso" })).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("removeUser releases only a line no one else holds", async () => {
    await created();
    const team = customer.teams[0]!;
    const a = await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    await client.accounts.addBaseUser(customer, person(3), { team, line: "2103", invite: false });
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], line: "2001", invite: false });
    let out = await client.accounts.removeUser(customer, a.userId);
    expect(out.releasedLines).toEqual(["2101"]);
    expect(out.deactivated).toBe(true);
    expect(api._users.get(a.userId).status).toBe("deactivated");
    expect(api._mappings.get(a.userId)).toEqual([]);
    expect(api.numbers(mgr.userId, team.connectorId!)).toEqual(["2103"]);
    expect(api.faNumbers(team.locationId)).toEqual(["2103"]);
    expect(api.ihNumbers(team.locationId)).toEqual(["2103"]);
    const start = api.requests.length;
    await client.accounts.removeUser(customer, a.userId);
    expect(api.writesSince(start)).toEqual([]);
    out = await client.accounts.removeUser(customer, mgr.userId);
    expect(out.license).toBe("base_manager");
    expect(out.releasedLines).toEqual([]);
    expect(api.faNumbers(team.locationId)).toEqual(["2103"]);
    expect([...api._groups.values()].every((g) => !g.members.includes(mgr.userId))).toBe(true);
  });

  it("removeUser with keepLines", async () => {
    await created();
    const team = customer.teams[0]!;
    const a = await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    await client.accounts.removeUser(customer, a.userId, { keepLines: true });
    expect(api.faNumbers(team.locationId)).toEqual(["2101"]);
  });

  it("syncLines", async () => {
    await created();
    const team = customer.teams[0]!;
    await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], line: "2001", invite: false });
    await client.firstAlert.setMonitoredNumbers(team.locationId, team.connectorId!, ["2199"]);
    await client.users.setNumbers(customer.companyId, mgr.userId, team.connectorId!, ["2199"]);
    let start = api.requests.length;
    const diff = await client.accounts.syncLines(customer, { dryRun: true });
    expect(api.writesSince(start)).toEqual([]);
    expect(diff.applied).toBe(false);
    const d = diff.teams[team.locationId]!;
    expect(d.firstAlert).toEqual({ add: ["2101"], remove: ["2199"] });
    expect(d.insightsHub).toEqual({ add: [], remove: [] });
    expect(d.holders[mgr.userId]).toEqual({ add: ["2101"], remove: ["2199"] });
    expect((await client.accounts.syncLines(customer)).applied).toBe(true);
    expect(api.faNumbers(team.locationId)).toEqual(["2101"]);
    expect(api.numbers(mgr.userId, team.connectorId!)).toEqual(["2101"]);
    expect(api.numbers(mgr.userId, customer.management!.connectorId!)).toEqual(["2001"]); // own line kept
    start = api.requests.length;
    await client.accounts.syncLines(customer);
    expect(api.writesSince(start)).toEqual([]);
  });

  it("sendInvitations", async () => {
    await created();
    const team = customer.teams[0]!;
    const a = await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    const b = await client.accounts.addBaseUser(customer, person(3), { team, line: "2103" });
    expect(api._invitations).toEqual([b.userId]);
    expect(await client.accounts.sendInvitations(customer)).toEqual([a.userId]);
    expect(await client.accounts.sendInvitations(customer)).toEqual([]);
    expect(await client.accounts.sendInvitations(customer, { userIds: [b.userId] })).toEqual([b.userId]);
  });

  it("offboardCustomer", async () => {
    await created();
    const team = customer.teams[0]!;
    await client.accounts.addBaseUser(customer, person(1), { team, line: "2101", invite: false });
    const mgr = await client.accounts.addBaseManager(customer, person(2), { teams: [team], invite: false });
    const integ = await client.accounts.addIntegrationUser(customer, person(9), { invite: false });
    await client.intelligence.setAfterCallWebhook(team.locationId, "https://hooks.example.com/ic/" + "x".repeat(32));
    await client.intelligence.setFirstAlertWebhook(team.locationId, "https://hooks.example.com/fa/" + "y".repeat(32));
    const start = api.requests.length;
    const out = await client.accounts.offboardCustomer(customer);
    const kinds = api.writesSince(start).map(([, p]) =>
      p.includes("automation") ? "hook" : p.includes("first-alert/config") ? "fa" : p.includes("/connectors/") ? "conn" : p.includes("/users/") ? "user" : p.includes("/deactivate") ? "company" : "?",
    );
    expect(kinds).toEqual(["hook", "fa", "conn", "conn", "user", "company"]);
    expect(api._afterCallHooks.get(team.locationId).enabled).toBe(false);
    expect(api._faConfig.get(team.locationId).webhook_url).toBeNull();
    expect(api.faNumbers(team.locationId)).toEqual(["2101"]);
    expect([...api._connectors.values()].every((c) => c.status === "inactive")).toBe(true);
    expect(out.integrationUsersDeactivated).toEqual([integ.userId]);
    expect(api._users.get(mgr.userId).status).not.toBe("deactivated");
    expect(api._companies.get(customer.companyId).is_active).toBe(false);
    const s2 = api.requests.length;
    const again = await client.accounts.offboardCustomer(customer);
    expect(again.companyDeactivated).toBe(false);
    expect(again.connectorsDeactivated).toEqual([]);
    expect(api.writesSince(s2)).toEqual([]);
  });
});

// ---------------------------------------------------------------------- the acceptance scenario

describe("acceptance", () => {
  it("create, re-run, add team, add people, change license both ways, move, change line, remove, activate, report, offboard", async () => {
    const acc = client.accounts;
    const cust = await acc.createCustomer(spec());
    const main = cust.teams[0]!;
    const mgmt = cust.management!;
    invariants(api);
    // re-run: no writes
    let start = api.requests.length;
    await acc.createCustomer(spec({ companyId: cust.companyId }));
    expect(api.writesSince(start)).toEqual([]);
    // add team
    const east = await acc.addTeam(cust, EAST, EAST_CONN);
    expect(cust.teams.map((t) => t.name)).toEqual(["Riverbend - Main", "Riverbend - East"]);
    invariants(api);
    // add people
    const ana = await acc.addBaseUser(cust, person(1), { team: main, line: "2101" });
    const ben = await acc.addBaseUser(cust, person(3), { team: main, line: "2103" });
    const cy = await acc.addBaseUser(cust, person(5), { team: east, line: "3101" });
    const dee = await acc.addBaseManager(cust, person(2), { teams: [main, east], line: "2001", companyReports: true });
    expect(sorted(api.numbers(dee.userId))).toEqual(["2001", "2101", "2103", "3101"]);
    invariants(api);
    // change license: Base User -> Base Manager (own line moves to Management)
    const up = await acc.changeLicense(cust, ben.userId, "base_manager", { teams: [main] });
    expect(up.license).toBe("base_manager");
    expect(api.numbers(ben.userId, mgmt.connectorId!)).toEqual(["2103"]);
    expect(api.numbers(ben.userId, main.connectorId!)).toEqual(["2101"]);
    expect([...api.faNumbers(main.locationId), ...api.ihNumbers(main.locationId)]).not.toContain("2103");
    expect(api.numbers(dee.userId, main.connectorId!)).toEqual(["2101"]);
    expect(api.groupMembers(main.locationId, "Customer Threats")).toContain(ben.userId);
    start = api.requests.length;
    await acc.changeLicense(cust, ben.userId, "base_manager", { teams: [main] });
    expect(api.writesSince(start)).toEqual([]);
    // change license: Base Manager -> Base User (keeps one team and their own line)
    const down = await acc.changeLicense(cust, ben.userId, "base_user", { teams: [main] });
    expect(down.license).toBe("base_user");
    expect(down.lines).toEqual(["2103"]);
    expect(api._mappings.get(ben.userId)).toEqual([{ connector_id: main.connectorId, monitored_numbers: ["2103"] }]);
    expect(api.products(ben.userId, main.locationId)).toEqual(new Set(["after-call-copilot", "first-alert-copilot"]));
    expect(api._users.get(ben.userId)._locations).not.toContain(mgmt.locationId);
    expect([...api._groups.values()].every((g) => !g.members.includes(ben.userId))).toBe(true);
    expect(sorted(api.faNumbers(main.locationId))).toEqual(["2101", "2103"]);
    expect(sorted(api.numbers(dee.userId, main.connectorId!))).toEqual(["2101", "2103"]);
    invariants(api);
    // move a Base User to another team
    const moved = await acc.moveUser(cust, ana.userId, { fromTeam: main, toTeam: east });
    expect(moved.teams).toEqual([east.locationId]);
    expect(moved.notes[0]).toContain("Call history stays with Riverbend - Main");
    expect(api._mappings.get(ana.userId)).toEqual([{ connector_id: east.connectorId, monitored_numbers: ["2101"] }]);
    expect(api.faNumbers(main.locationId)).toEqual(["2103"]);
    expect(sorted(api.faNumbers(east.locationId))).toEqual(["2101", "3101"]);
    expect(sorted(api.numbers(dee.userId, east.connectorId!))).toEqual(["2101", "3101"]);
    start = api.requests.length;
    await acc.moveUser(cust, ana.userId, { fromTeam: main, toTeam: east });
    expect(api.writesSince(start)).toEqual([]);
    // move: swap one of a Base Manager's teams
    const eve = await acc.addBaseManager(cust, person(6), { teams: [main], invite: false });
    await acc.moveUser(cust, eve.userId, { fromTeam: main, toTeam: east });
    expect(api.groupMembers(east.locationId, "Upset Customers")).toContain(eve.userId);
    expect(api.groupMembers(main.locationId, "Upset Customers")).not.toContain(eve.userId);
    expect(api.numbers(eve.userId, main.connectorId!)).toEqual([]);
    expect(sorted(api.numbers(eve.userId, east.connectorId!))).toEqual(["2101", "3101"]);
    // change line
    await acc.changeLine(cust, cy.userId, "3101", "3109");
    expect(api.numbers(cy.userId)).toEqual(["3109"]);
    expect(api.faNumbers(east.locationId)).not.toContain("3101");
    expect(api.faNumbers(east.locationId)).toContain("3109");
    expect(api.ihNumbers(east.locationId)).toContain("3109");
    expect(api.numbers(dee.userId, east.connectorId!)).toContain("3109");
    expect(api.numbers(dee.userId)).not.toContain("3101");
    start = api.requests.length;
    await acc.changeLine(cust, cy.userId, "3101", "3109");
    expect(api.writesSince(start)).toEqual([]);
    // remove
    const out = await acc.removeUser(cust, cy.userId);
    expect(out.releasedLines).toEqual(["3109"]);
    expect(api.numbers(dee.userId)).not.toContain("3109");
    // activate
    const act = await acc.activateAlerts(cust);
    expect(act.switchedOn.length).toBe(6);
    expect(act.noManager).toEqual([]);
    expect([...api._rules.values()].every((r) => r.enabled)).toBe(true);
    // report
    const rep = await acc.licenseReport(cust);
    expect([rep.baseUser, rep.baseManager, rep.integration, rep.other, rep.teams]).toEqual([2, 2, 0, 0, 2]);
    expect(new Set((await acc.listMembers(cust, { license: "base_manager" })).map((m) => m.userId))).toEqual(new Set([dee.userId, eve.userId]));
    expect(new Set((await acc.listMembers(cust, { team: east })).map((m) => m.userId))).toEqual(new Set([ana.userId, dee.userId, eve.userId]));
    // nothing drifted along the way
    const plan = await acc.syncLines(cust, { dryRun: true });
    expect(Object.values(plan.teams).every((d) => !Object.keys(d.holders).length && !d.firstAlert.add.length && !d.firstAlert.remove.length)).toBe(true);
    invariants(api);
    // offboard
    const off = await acc.offboardCustomer(cust.companyId);
    expect(off.companyDeactivated).toBe(true);
    expect(off.connectorsDeactivated.length).toBe(3);
    invariants(api);
  });
});
