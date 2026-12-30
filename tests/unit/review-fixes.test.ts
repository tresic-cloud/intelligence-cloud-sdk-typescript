// Regression tests for the 0.2.0 review findings: existing people, shared lines, resuming after a
// stop, secrets, masking, connector stops, time zones, notes, monitor-all and app links.
import { format, inspect } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AccountError,
  Client,
  ConflictError,
  ConnectorError,
  ConnectorSpec,
  ConnectorTimeoutError,
  FilterError,
  InvalidRequestError,
  maskName,
  type Customer,
  type Team,
} from "../../src/index.js";
import { FakeAPI, newId as id } from "../../src/testing/index.js";
import { CONN, EAST, EAST_CONN, TEAM, person, sorted, spec } from "./support.js";

/** Fails the write numbered `failAt` (0-based, counted from arming) with a 400, once. */
class Flaky {
  failAt: number | null = null;
  n = 0;
  constructor(readonly api: FakeAPI) {}
  arm(k: number) {
    this.failAt = k;
    this.n = 0;
  }
  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (this.failAt !== null && (init.method ?? "GET") !== "GET" && !path.includes("/auth/")) {
      const hit = this.n === this.failAt;
      this.n++;
      if (hit) {
        this.failAt = null;
        return new Response(JSON.stringify({ error: { code: "X", message: "boom" } }), { status: 400, headers: { "content-type": "application/json" } });
      }
    }
    return this.api.fetch(input, init);
  };
}

function flaky() {
  const api = new FakeAPI();
  const f = new Flaky(api);
  // the fake behind a wrapper that fails one chosen write: a client of our own, since the fake wires its own fetch
  const c = new Client({ email: "admin.0@example.com", password: "pw", fetch: f.fetch, sleep: async () => {}, random: () => 0.5 });
  return { api, f, c };
}

async function base() {
  const api = new FakeAPI();
  const c = api.client();
  return { api, c, cust: await c.accounts.createCustomer(spec()) };
}

const stop = async (p: Promise<unknown>) => (await p.catch((x) => x)) as any;

// ---------------------------------------------------------------------- B1: existing people

describe("existing people", () => {
  it("addBaseUser refuses an existing manager before any write", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    await c.accounts.addBaseUser(cust, person(2), { team: t, line: "202", invite: false });
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
    const start = api.requests.length;
    const e = await stop(c.accounts.addBaseUser(cust, person(9), { team: t, line: "299" }));
    expect(e).toBeInstanceOf(InvalidRequestError);
    expect(e.message).toContain("changeLicense");
    expect(api.writesSince(start)).toEqual([]);
    expect(sorted(api.numbers(m.userId))).toEqual(["201", "202", "900"]);
  });

  it("addBaseManager refuses an existing Base User and addIntegrationUser refuses both", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    const start = api.requests.length;
    await expect(c.accounts.addBaseManager(cust, person(1), { teams: [t], line: "901" })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(c.accounts.addIntegrationUser(cust, person(1))).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writesSince(start)).toEqual([]);
    expect(api.numbers(u.userId)).toEqual(["201"]);
    expect(api.faNumbers(t.locationId)).toEqual(["201"]);
  });

  it("addBaseUser resumes a person it left part way", async () => {
    const { api, f, c } = flaky();
    const cust = await c.accounts.createCustomer(spec());
    f.arm(3); // create, After Call, alert email, then the line mapping fails
    await expect(c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "201", invite: false })).rejects.toBeInstanceOf(AccountError);
    const again = await c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "201", invite: false });
    expect(api.numbers(again.userId)).toEqual(["201"]);
    expect(api.faNumbers(cust.teams[0]!.locationId)).toEqual(["201"]);
  });
});

// ---------------------------------------------------------------------- B2: changeLine

describe("changeLine", () => {
  it("keeps a line another Base User still holds", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const u1 = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    const u2 = await c.accounts.addBaseUser(cust, person(2), { team: t, line: "201", invite: false });
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
    await c.accounts.changeLine(cust, u1.userId, "201", "211");
    expect(api.numbers(u1.userId)).toEqual(["211"]);
    expect(api.numbers(u2.userId)).toEqual(["201"]);
    expect(sorted(api.faNumbers(t.locationId))).toEqual(["201", "211"]);
    expect(sorted(api.ihNumbers(t.locationId))).toEqual(["201", "211"]);
    expect(sorted(api.numbers(m.userId, t.connectorId!))).toEqual(["201", "211"]);
    const start = api.requests.length;
    await c.accounts.changeLine(cust, u1.userId, "201", "211");
    expect(api.writesSince(start)).toEqual([]);
    await c.accounts.changeLine(cust, u2.userId, "201", "212"); // the last holder: 201 is released now
    expect(sorted(api.faNumbers(t.locationId))).toEqual(["211", "212"]);
    expect(sorted(api.numbers(m.userId, t.connectorId!))).toEqual(["211", "212"]);
  });

  it("for a manager touches only their own line", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const u1 = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
    const m2 = await c.accounts.addBaseManager(cust, person(8), { teams: [t], line: "800", invite: false });
    const start = api.requests.length;
    await expect(c.accounts.changeLine(cust, m.userId, "201", "777")).rejects.toBeInstanceOf(InvalidRequestError);
    expect(api.writesSince(start)).toEqual([]);
    await c.accounts.changeLine(cust, m.userId, "900", "901");
    expect(api.numbers(m.userId, cust.management!.connectorId!)).toEqual(["901"]);
    expect(api.numbers(m.userId, t.connectorId!)).toEqual(["201"]);
    expect(api.numbers(m2.userId, t.connectorId!)).toEqual(["201"]);
    expect(api.faNumbers(t.locationId)).toEqual(["201"]);
    expect(api.numbers(u1.userId)).toEqual(["201"]);
  });
});

// ---------------------------------------------------------------------- B3: resume after a stop

type Ctx = Record<string, any>;

async function writesOf(setup: (c: Client) => Promise<Ctx>, action: (c: Client, x: Ctx) => Promise<unknown>): Promise<number> {
  const { api, c } = flaky();
  const ctx = await setup(c);
  const start = api.requests.length;
  await action(c, ctx);
  return api.writesSince(start).length;
}

/** Fail each write of `action` in turn; the re-run must finish the job, and a third run writes nothing. */
async function resumeEveryStep(
  setup: (c: Client) => Promise<Ctx>,
  action: (c: Client, x: Ctx) => Promise<unknown>,
  check: (api: FakeAPI, x: Ctx) => void,
) {
  const total = await writesOf(setup, action);
  expect(total).toBeGreaterThan(0);
  for (let k = 0; k < total; k++) {
    const { api, f, c } = flaky();
    const ctx = await setup(c);
    f.arm(k);
    const e = await stop(action(c, ctx));
    expect(e, `write ${k} should stop the helper`).toBeInstanceOf(AccountError);
    ctx.error = e;
    await action(c, ctx);
    check(api, ctx);
    const start = api.requests.length;
    await action(c, ctx);
    expect(api.writesSince(start), `write ${k}: the third run wrote`).toEqual([]);
  }
}

describe("resume after a stop", () => {
  it("changeLicense to Base User resumes after any step", async () => {
    await resumeEveryStep(
      async (c) => {
        const cust = await c.accounts.createCustomer(spec());
        const t = cust.teams[0]!;
        const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
        const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
        return { cust, t, u, m };
      },
      (c, x) => c.accounts.changeLicense(x.cust, x.m.userId, "base_user"),
      (api, x) => {
        const { t, m } = x;
        expect(sorted((x.error.result as any).lines)).toEqual(["201", "900"]);
        expect(api._mappings.get(m.userId)).toEqual([{ connector_id: t.connectorId, monitored_numbers: ["900"] }]);
        expect(sorted(api.faNumbers(t.locationId))).toEqual(["201", "900"]);
        expect(api.products(m.userId, t.locationId)).toEqual(new Set(["after-call-copilot", "first-alert-copilot"]));
        expect(api._users.get(m.userId)._locations).toEqual([t.locationId]);
        expect([...api._groups.values()].every((g) => !g.members.includes(m.userId))).toBe(true);
        expect(api.numbers(x.u.userId)).toEqual(["201"]);
      },
    );
  });

  it("changeLicense to Base Manager resumes after any step", async () => {
    await resumeEveryStep(
      async (c) => {
        const cust = await c.accounts.createCustomer(spec());
        const t = cust.teams[0]!;
        const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
        const u2 = await c.accounts.addBaseUser(cust, person(2), { team: t, line: "202", invite: false });
        return { cust, t, u, u2 };
      },
      (c, x) => c.accounts.changeLicense(x.cust, x.u.userId, "base_manager"),
      (api, x) => {
        const { t, u } = x;
        const mg = x.cust.management as Team;
        expect((x.error.result as any).lines).toEqual(["201"]);
        expect((x.error.result as any).teams).toEqual([t.locationId]);
        expect(api.numbers(u.userId, mg.connectorId!)).toEqual(["201"]);
        expect(api.numbers(u.userId, t.connectorId!)).toEqual(["202"]);
        expect(api.faNumbers(t.locationId)).toEqual(["202"]);
        expect(api.ihNumbers(t.locationId)).toEqual(["202"]);
        expect(api.groupMembers(t.locationId, "Customer Threats")).toContain(u.userId);
        expect(api.products(u.userId, mg.locationId)).toEqual(new Set(["after-call-copilot", "first-alert-copilot", "insights-hub"]));
      },
    );
  });

  it("moving a Base User resumes after any step", async () => {
    await resumeEveryStep(
      async (c) => {
        const cust = await c.accounts.createCustomer(spec());
        const t = cust.teams[0]!;
        const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
        const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
        const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t, east], line: "900", invite: false });
        return { cust, t, east, u, m };
      },
      (c, x) => c.accounts.moveUser(x.cust, x.u.userId, { fromTeam: x.t, toTeam: x.east }),
      (api, x) => {
        const { t, east, u, m } = x;
        expect(api._mappings.get(u.userId)).toEqual([{ connector_id: east.connectorId, monitored_numbers: ["201"] }]);
        expect(api.faNumbers(t.locationId)).toEqual([]);
        expect(api.faNumbers(east.locationId)).toEqual(["201"]);
        expect(api.numbers(m.userId, t.connectorId!)).toEqual([]);
        expect(api.numbers(m.userId, east.connectorId!)).toEqual(["201"]);
        expect(api._users.get(u.userId)._locations).toEqual([east.locationId]);
      },
    );
  });

  it("moving a manager resumes after any step", async () => {
    await resumeEveryStep(
      async (c) => {
        const cust = await c.accounts.createCustomer(spec());
        const t = cust.teams[0]!;
        const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
        await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
        await c.accounts.addBaseUser(cust, person(3), { team: east, line: "301", invite: false });
        const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
        return { cust, t, east, m };
      },
      (c, x) => c.accounts.moveUser(x.cust, x.m.userId, { fromTeam: x.t, toTeam: x.east }),
      (api, x) => {
        const { t, east, m } = x;
        const mg = x.cust.management as Team;
        expect(api.numbers(m.userId, mg.connectorId!)).toEqual(["900"]);
        expect(api.numbers(m.userId, t.connectorId!)).toEqual([]);
        expect(api.numbers(m.userId, east.connectorId!)).toEqual(["301"]);
        expect(api.groupMembers(east.locationId, "Upset Customers")).toContain(m.userId);
        expect(api.groupMembers(t.locationId, "Upset Customers")).not.toContain(m.userId);
        expect(sorted(api._users.get(m.userId)._locations)).toEqual(sorted([east.locationId, mg.locationId]));
      },
    );
  });
});

// ---------------------------------------------------------------------- N4: focused people cases

describe("focused people cases", () => {
  it("promoting onto another team leaves the old one", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
    const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    await c.accounts.addBaseUser(cust, person(2), { team: t, line: "202", invite: false });
    const r = await c.accounts.changeLicense(cust, u.userId, "base_manager", { teams: [east] });
    expect(r.teams).toEqual([east.locationId]);
    expect(api._users.get(u.userId)._locations).not.toContain(t.locationId);
    expect(api.numbers(u.userId)).toEqual(["201"]);
    expect(api.faNumbers(t.locationId)).toEqual(["202"]);
    await c.accounts.addBaseUser(cust, person(3), { team: t, line: "203", invite: false });
    expect(api.numbers(u.userId)).toEqual(["201"]); // not a holder of the old team's lines
  });

  it("demoting a manager of several teams keeps one and notes empty groups", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
    await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    await c.accounts.addBaseUser(cust, person(3), { team: east, line: "301", invite: false });
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t, east], line: "900", invite: false });
    const other = await c.accounts.addBaseManager(cust, person(8), { teams: [t], invite: false });
    const r = await c.accounts.changeLicense(cust, m.userId, "base_user", { teams: [east] });
    expect([r.license, r.lines, r.teams]).toEqual(["base_user", ["900"], [east.locationId]]);
    expect(sorted(api.faNumbers(east.locationId))).toEqual(["301", "900"]);
    expect(api.faNumbers(t.locationId)).toEqual(["201"]);
    expect(api._users.get(m.userId)._locations).toEqual([east.locationId]);
    expect(r.notes.length).toBe(1);
    expect(r.notes[0]).toContain("Riverbend - East");
    expect(r.notes[0]).toContain("Customer Threats");
    const out = await c.accounts.removeUser(cust, other.userId);
    expect(out.notes[0]).toContain("Riverbend - Main has no Base Manager left in Customer Threats, Upset Customers, Low Sentiment Calls");
  });

  it("moving the last manager off a team is noted", async () => {
    const { c, cust } = await base();
    const t = cust.teams[0]!;
    const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], invite: false });
    const r = await c.accounts.moveUser(cust, m.userId, { fromTeam: t, toTeam: east });
    expect(r.notes.some((n) => n.includes("Riverbend - Main has no Base Manager left"))).toBe(true);
  });

  it("the last Base User leaving a team empties its lists", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
    const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t, east], line: "900", invite: false });
    await c.accounts.moveUser(cust, u.userId, { fromTeam: t, toTeam: east });
    await c.accounts.removeUser(cust, u.userId);
    expect(api.faNumbers(t.locationId)).toEqual([]);
    expect(api.faNumbers(east.locationId)).toEqual([]);
    expect(api.numbers(m.userId)).toEqual(["900"]);
  });

  it("re-running every people helper writes nothing", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const east = await c.accounts.addTeam(cust, EAST, EAST_CONN);
    const everyone = async () => {
      await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201" });
      await c.accounts.addBaseUser(cust, person(2), { team: east, line: "301" });
      await c.accounts.addBaseManager(cust, person(9), { teams: [t, east], line: "900", companyReports: true });
      await c.accounts.addIntegrationUser(cust, person(7));
      await c.accounts.syncLines(cust);
      await c.accounts.activateAlerts(cust);
    };
    await everyone();
    const start = api.requests.length;
    await everyone();
    expect(api.writesSince(start)).toEqual([]);
  });
});

// ---------------------------------------------------------------------- S1: nested secrets

describe("secrets", () => {
  const make = () =>
    new ConnectorSpec("examplepbx", {
      auth: { api_key: "NESTED-1" },
      Credentials: "CRED-2",
      pwd: "PWD-3",
      hosts: [{ name: "a", token: "TOK-4" }],
      host: "pbx.example.com",
    });

  /** Every way a developer might print or serialise it. */
  const everyForm = (v: unknown) => [JSON.stringify(v), inspect(v), inspect(v, { depth: null }), inspect(v, { showHidden: true }), format("%s", v), format("%o", v), format("%O", v), format("%j", v), `${(v as any)?.toString?.() ?? ""}`].join("\n");

  it("nested secrets are hidden in JSON, inspect, toString and every nested value; assignment wraps", () => {
    const cs = make();
    const cust = { companyName: "x", admin: person(1), team: EAST, connector: cs };
    const text = [everyForm(cs), everyForm(cust), everyForm(cs.config), everyForm(cs.config.hosts), everyForm((cs.config.hosts as any)[0]), everyForm(cs.config.auth)].join("\n");
    for (const secret of ["NESTED-1", "CRED-2", "PWD-3", "TOK-4"]) expect(text).not.toContain(secret);
    expect(text).toContain("pbx.example.com");
    cs.config = { nested: { client_secret: "LATER-5" } };
    (cs.config as any).extra = { password: "LATER-6" };
    (cs.config as any).list = [{ secret: "LATER-7" }];
    const later = everyForm(cs) + everyForm(cs.config) + everyForm(cust);
    for (const secret of ["LATER-5", "LATER-6", "LATER-7"]) expect(later).not.toContain(secret);
    expect((cs.config.nested as any).client_secret).toBe("LATER-5"); // sent as given
    expect(() => {
      (cs as any).config = "not a mapping";
    }).toThrow(InvalidRequestError);
  });

  it("a key never reaches an error message, even when the API refuses the request", async () => {
    const { api, f, c } = flaky();
    const withKey = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend.example.com", "test-key-in-error");
    f.arm(5); // the first connector create
    const e = await stop(c.accounts.createCustomer(spec({ connector: withKey })));
    expect(e).toBeInstanceOf(AccountError);
    expect(e.step).toBe("connectors");
    expect(everyForm(e) + e.message + String(e.cause)).not.toContain("test-key-in-error");
    expect(JSON.stringify(e.result)).not.toContain("test-key-in-error");
    expect(api._secretsSent.every((s) => s.api_key === "test-key-in-error")).toBe(true); // it was sent to the platform, once per attempt
  });

  it("the connector's config is sent as given", async () => {
    const api = new FakeAPI({ strict: false }); // strict mode knows one connector type only
    const cs = new ConnectorSpec("examplepbx", { host: "pbx.example.com", domain: "d.example", auth: { api_key: "SEND-ME" } });
    await api.client().accounts.createCustomer(spec({ connector: cs, ssoDomain: null }));
    expect(api._secretsSent[0]).toEqual({ host: "pbx.example.com", domain: "d.example", auth: { api_key: "SEND-ME" } });
  });
});

// ---------------------------------------------------------------------- S4: syncLines and "other"

describe("syncLines and other", () => {
  it("never strips a line whose owner reads as other", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const u = await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
    api._groups.get(t.groups.customerThreats!)!.members.push(u.userId); // put in an alert group in the app
    expect((await c.accounts.listMembers(cust)).filter((x) => x.userId === u.userId).map((x) => x.license)).toEqual(["other"]);
    const plan = (await c.accounts.syncLines(cust, { dryRun: true })).teams[t.locationId]!;
    expect(plan.other).toEqual([u.userId]);
    expect(plan.firstAlert).toEqual({ add: [], remove: [] });
    expect(plan.holders).toEqual({});
    await c.accounts.syncLines(cust);
    expect(api.faNumbers(t.locationId)).toEqual(["201"]);
    expect(api.numbers(m.userId, t.connectorId!)).toEqual(["201"]);
  });
});

// ---------------------------------------------------------------------- S5: connector stops

describe("connector stops", () => {
  it("a timeout stops at the end and a re-run completes", async () => {
    const api = new FakeAPI({ connectorOutcome: "connecting" });
    const c = api.client();
    const slow = ConnectorSpec.netsapiens(CONN.config.api_url as string, CONN.config.domain as string, "test-key-123", { timeout: 0 });
    const err = await stop(c.accounts.createCustomer(spec({ connector: slow })));
    expect(err).toBeInstanceOf(AccountError);
    expect(err.step).toBe("connectors");
    expect(err.cause).toBeInstanceOf(ConnectorTimeoutError);
    expect(err.result.teams[0].rules.lowSentiment).toBeTruthy();
    expect(err.result.management.groups.weeklyReports).toBeTruthy();
    expect(err.result.teams[0].connectorStatus).toBe("connecting");
    api.connectorOutcome = "active"; // applies to new connection attempts, not to the waiting ones
    const normal = ConnectorSpec.netsapiens(CONN.config.api_url as string, CONN.config.domain as string, "test-key-123", { timeout: 60 });
    const done = await c.accounts.createCustomer(spec({ connector: normal, companyId: err.result.companyId }));
    expect(done.teams[0]!.connectorStatus).toBe("active");
    expect(done.management!.connectorStatus).toBe("active");
    expect(api.count("POST", "/locations/[^/]+/connectors/[^/]+/reactivate")).toBe(2); // each waiting one restarted once
  });

  it("connectorOutcome applies to new connectors and settleConnector settles one", async () => {
    const api = new FakeAPI({ connectorOutcome: "stuck" });
    const c = api.client();
    await expect(c.accounts.createCustomer(spec({ connector: ConnectorSpec.netsapiens(CONN.config.api_url as string, CONN.config.domain as string, "test-key-123", { timeout: 30 }) }))).rejects.toBeInstanceOf(AccountError);
    api.connectorOutcome = "active";
    const waiting = [...api._connectors.values()];
    expect(waiting.every((x) => x.status === "connecting")).toBe(true); // not flipped by the knob
    expect(api.settleConnector(waiting[0].id)).toBe(1);
    expect(api.settleConnector(waiting[1].location_id, "error")).toBe(1);
    expect(waiting.map((x) => x.status)).toEqual(["active", "error"]);
  });

  it("addTeam and setConnector stop on a connector error", async () => {
    const { api, c, cust } = await base();
    api.connectorOutcome = "error";
    const e = await stop(c.accounts.addTeam(cust, EAST, EAST_CONN));
    expect(e).toBeInstanceOf(AccountError);
    expect(e.cause).toBeInstanceOf(ConnectorError);
    expect(typeof e.result.locationId).toBe("string");
    expect(e.result.rules.lowSentiment).toBeTruthy();
    const api2 = new FakeAPI({ connectorOutcome: "error" });
    const c2 = api2.client();
    const bare = await c2.accounts.createCustomer(spec({ connector: null, ssoDomain: null }));
    const e2 = await stop(c2.accounts.setConnector(bare, CONN));
    expect(e2.step).toBe("connectors");
    expect(e2.cause.stateReason).toBe("invalid_permissions");
  });
});

// ---------------------------------------------------------------------- N2: monitor-all

describe("monitor-all", () => {
  it("people helpers switch it off on teams they touch", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    api._ihConfig.set(t.locationId, true);
    await c.accounts.addBaseUser(cust, person(1), { team: t, line: "201", invite: false });
    expect(api._ihConfig.get(t.locationId)).toBe(false);
    api._ihConfig.set(t.locationId, true);
    await c.accounts.syncLines(cust, { dryRun: true });
    expect(api._ihConfig.get(t.locationId)).toBe(true); // a dry run writes nothing
    await c.accounts.syncLines(cust);
    expect(api._ihConfig.get(t.locationId)).toBe(false);
  });
});

// ---------------------------------------------------------------------- N5: the fake follows the API

describe("the fake", () => {
  it("refuses a duplicate email", async () => {
    const { c, cust } = await base();
    const body = { email: "dup@example.com", first_name: "A", last_name: "B", role: "frontline_user" as const, auth_method: "password" as const };
    await c.users.createCompanyUser(cust.companyId, body);
    await expect(c.users.createCompanyUser(cust.companyId, body)).rejects.toBeInstanceOf(ConflictError);
  });
});

// ---------------------------------------------------------------------- conversation layer

function userApi() {
  const a = new FakeAPI({ role: "user" });
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const cid = id();
  const aid = id();
  a._callRows = [{ id: cid, call_date: now, caller_name: "+1 555 867 5309", caller_number: "+15558675309", callee_name: "WIRELESS 5558675309", callee_number: "5558675309" }];
  a._alertRows = [{ id: aid, call_id: cid, call_date: now, caller_name: "CALLER 555-867-5309", caller_number: "+15558675309", summary: "billing question", keywords: ["Upset Customer"] }];
  a._callDetails.set(cid, { ...a._callRows[0] });
  return { a, cid, aid };
}

describe("conversation layer review fixes", () => {
  it("numbers inside names are masked", async () => {
    const { a } = userApi();
    const b = (await a.client().conversations.calls())[0]!;
    expect([b.callerName, b.calleeName, b.calleeNumber]).toEqual(["***5309", "WIRELESS ***5309", "***5309"]);
    const al = (await a.client().conversations.alerts())[0]!;
    expect(al.callerName).toBe("CALLER ***5309");
    expect(maskName("Suite 1200 Desk")).toBe("Suite 1200 Desk"); // four digits are kept
    const full = (await a.client({ maskNumbers: false }).conversations.calls())[0]!;
    expect(full.callerName).toBe("+1 555 867 5309");
  });

  it("alert search matches text and an exact id", async () => {
    const { a, aid } = userApi();
    const conv = a.client().conversations;
    expect((await conv.alert(aid))!.id).toBe(aid); // the spec: search matches an exact lowercase alert id
    expect((await a.client().alerts.listAlerts({ search: "billing" })).items.length).toBe(1);
  });

  it("app links", async () => {
    const { a, cid, aid } = userApi();
    const conv = a.client().conversations;
    const b = (await conv.calls())[0]!;
    const al = (await conv.alerts())[0]!;
    expect(b.link).toBe(`https://app.intelligence.cloud/after-call-copilot/calls/${cid}`);
    expect(al.link).toBe(`https://app.intelligence.cloud/first-alert-copilot/alerts/${aid}`);
    expect(conv.reference(b).link).toBe(b.link);
    expect(conv.reference(al).link).toBe(al.link);
    expect(conv.reference(cid).kind).toBe("call");
    const custom = a.client({ appUrl: "https://portal.example.com/" }).conversations;
    expect(custom.reference(cid).link).toBe(`https://portal.example.com/after-call-copilot/calls/${cid}`);
    expect((await custom.calls())[0]!.link!.startsWith("https://portal.example.com/after-call-copilot/calls/")).toBe(true);
    for (const bad of ["http://portal.example.com", "portal.example.com", ""]) {
      expect(() => new Client({ email: "x@example.com", password: "pw", appUrl: bad })).toThrow(InvalidRequestError);
    }
    expect(inspect(b)).not.toContain("5309");
    expect(inspect(al)).not.toContain("billing");
  });

  it("nothing is logged", async () => {
    const { a } = userApi();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const conv = a.client().conversations;
      await conv.calls();
      await conv.alerts();
      await conv.me();
      await conv.topics().catch(() => {});
    } finally {
      for (const s of spies) {
        expect(s).not.toHaveBeenCalled();
        s.mockRestore();
      }
    }
  });
});

// ---------------------------------------------------------------------- time zones (America/New_York)

describe("time zone: America/New_York", () => {
  const original = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "America/New_York";
    // the check that the zone really changed: July is EDT (UTC-4), January is EST (UTC-5)
    expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(240);
    expect(new Date(2026, 0, 15).getTimezoneOffset()).toBe(300);
  });
  afterAll(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  afterEach(() => vi.useRealTimers());

  const conv = () => new FakeAPI({ role: "user" }).client().conversations;

  it.each([
    ["2026-07-01", 240],
    ["2026-01-15", 300],
  ])("a day window uses that date's own offset (%s)", (day, offset) => {
    const [start, end] = conv().window(day, null, null);
    expect(start.getTimezoneOffset()).toBe(offset);
    expect([start.getHours(), start.getMinutes()]).toEqual([0, 0]);
    expect(end.getTime()).toBe(start.getTime() + 86_400_000 - 1000);
  });

  it("a day window across a clock change", () => {
    const c = conv();
    const [s1, e1] = c.window("2026-03-08", null, null); // clocks go forward: a 23-hour day
    expect([e1.getHours(), e1.getMinutes(), e1.getSeconds()]).toEqual([23, 59, 59]);
    expect(e1.getTime() - s1.getTime()).toBe(23 * 3_600_000 - 1000);
    const [s2, e2] = c.window("2026-11-01", null, null); // clocks go back: a 25-hour day
    expect([e2.getHours(), e2.getMinutes(), e2.getSeconds()]).toEqual([23, 59, 59]);
    expect(e2.getTime() - s2.getTime()).toBe(25 * 3_600_000 - 1000);
    // a Date picks its local calendar day
    expect(c.window(new Date(2026, 2, 8, 15, 30), null, null)[0].getTime()).toBe(s1.getTime());
  });

  it("today is worked out per date, across the change", async () => {
    // the day before and the day of the spring change, then the day of the autumn change and the day after
    const cases: [string, string][] = [
      ["2026-03-07T12:00:00-05:00", "2026-03-07T05:00:00Z"],
      ["2026-03-08T12:00:00-04:00", "2026-03-08T05:00:00Z"],
      ["2026-03-09T12:00:00-04:00", "2026-03-09T04:00:00Z"],
      ["2026-11-01T12:00:00-05:00", "2026-11-01T04:00:00Z"],
      ["2026-11-02T12:00:00-05:00", "2026-11-02T05:00:00Z"],
    ];
    for (const [now, midnight] of cases) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(now));
      const api = new FakeAPI({ role: "user" });
      await api.client().conversations.calls();
      expect(api.requests.at(-1)!.query.date_from, now).toBe(midnight);
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------- a running connector may report "connected"

describe("connected", () => {
  it("a connector that reports connected is running", async () => {
    const api = new FakeAPI({ connectorOutcome: "connected" });
    const c = api.client();
    const cust = await c.accounts.createCustomer(spec({ connector: CONN }));
    expect(cust.teams[0]!.connectorStatus).toBe("connected");
    expect(cust.management!.connectorStatus).toBe("connected");
    const before = api.writesSince().length;
    const again = await c.accounts.createCustomer(spec({ connector: CONN, companyId: cust.companyId }));
    expect(api.writesSince().length).toBe(before); // nothing written on the re-run
    const user = await c.accounts.addBaseUser(again, person(1), { team: again.teams[0]!, line: "201", invite: false });
    expect(user.lines).toEqual(["201"]);
  });
});

// ---------------------------------------------------------------------- names

// the 0.1.x packaging word, assembled so that no source file spells it
const OLD_WORD = new RegExp(["se", "at"].join(""), "i");

describe("names", () => {
  it("FilterError is an alias of InvalidRequestError", () => {
    expect(FilterError).toBe(InvalidRequestError);
    expect(new InvalidRequestError("x")).toBeInstanceOf(FilterError);
  });

  it("the pieces named in the contract are exported", async () => {
    const mod = await import("../../src/index.js");
    for (const name of ["AccountError", "InvalidRequestError", "FilterError", "ConnectorTimeoutError", "ConnectorError", "WrongLoginError", "ConnectorSpec", "Accounts", "Conversations"]) {
      expect(mod, name).toHaveProperty(name);
    }
    const removed = ["Workflows", "WorkflowError", "upsetCustomerRule", "customerThreatRule", "THREAT_PHRASES_MISSING", "MANAGER_ALERTS_GROUP", "isFrontline", "isManager", "isIntegration", "ALL_PRODUCTS"];
    for (const name of removed) expect(mod, name).not.toHaveProperty(name);
    expect(Object.keys(mod).filter((k) => OLD_WORD.test(k))).toEqual([]); // nothing from the 0.1.x workflows survives
    const c = new mod.Client({ email: "a@example.com", password: "pw" }) as any;
    const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(c));
    expect([...Object.keys(c), ...proto].filter((k) => OLD_WORD.test(k) || /workflow/i.test(k))).toEqual([]);
    for (const name of ["addFrontlineUser", "addManager", "changeUserExtension", "listFrontlineUsers", "listManagers", "listIntegrationUsers", "syncNumbers", "offboardCustomer", "addIntegrationUser", "removeUser"]) {
      expect(c[name], name).toBeUndefined();
    }
    expect(c.accounts).toBeDefined();
    expect(c.conversations).toBeDefined();
    expect(c.searchCalls).toBeTypeOf("function"); // read shortcuts stay
    expect(mod.SDK_VERSION).toBe("0.5.1");
  });
});

// keep the imports honest
void TEAM;
void (null as unknown as Customer);

// ---------------------------------------------------------------------- review round 2

describe("helpers run one at a time", () => {
  it("parallel addBaseUser calls keep every line, with a failing call in the middle", async () => {
    const { api, f, c, cust } = await (async () => {
      const x = flaky();
      return { ...x, cust: await x.c.accounts.createCustomer(spec()) };
    })();
    const t = cust.teams[0]!;
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
    // the third call fails on its first write; the others must still finish
    const calls = [1, 2, 3, 4].map((n) => c.accounts.addBaseUser(cust, person(n), { team: t, line: String(200 + n), invite: false }));
    f.arm(14); // some write inside the run; whichever call it hits stops, the rest go on
    const rs = await Promise.allSettled(calls);
    expect(rs.filter((r) => r.status === "rejected").length).toBe(1);
    // run the failed one again; now every line is present everywhere
    for (const [i, r] of rs.entries()) {
      if (r.status === "rejected") await c.accounts.addBaseUser(cust, person(i + 1), { team: t, line: String(201 + i), invite: false });
    }
    const all = ["201", "202", "203", "204"];
    expect(sorted(api.faNumbers(t.locationId))).toEqual(all);
    expect(sorted(api.ihNumbers(t.locationId))).toEqual(all);
    expect(sorted(api.numbers(m.userId, t.connectorId!))).toEqual(all);
  });

  it("parallel calls all succeed and lose nothing", async () => {
    const { api, c, cust } = await base();
    const t = cust.teams[0]!;
    const m = await c.accounts.addBaseManager(cust, person(9), { teams: [t], line: "900", invite: false });
    const rs = await Promise.allSettled([1, 2, 3, 4].map((n) => c.accounts.addBaseUser(cust, person(n), { team: t, line: String(200 + n) })));
    expect(rs.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    const all = ["201", "202", "203", "204"];
    expect(sorted(api.faNumbers(t.locationId))).toEqual(all);
    expect(sorted(api.ihNumbers(t.locationId))).toEqual(all);
    expect(sorted(api.numbers(m.userId, t.connectorId!))).toEqual(all);
  });

  it("a rejected helper does not fail the next one", async () => {
    const { c, cust } = await base();
    const t = cust.teams[0]!;
    const bad = c.accounts.addBaseUser(cust, person(1), { team: t, line: "" });
    const good = c.accounts.addBaseUser(cust, person(2), { team: t, line: "202", invite: false });
    await expect(bad).rejects.toBeInstanceOf(InvalidRequestError);
    expect((await good).lines).toEqual(["202"]);
  });
});

describe("user create without a usable body", () => {
  /** A client whose user create is answered 201 with an empty body, whether or not the fake performed it. */
  const emptyCreateClient = (api: FakeAPI, perform: boolean) =>
    new Client({
      email: "admin.9@example.com",
      password: "pw",
      sleep: async () => {},
      random: () => 0.5,
      fetch: async (input, init) => {
        const isCreate = (init?.method ?? "GET") === "POST" && /\/companies\/[^/]+\/users$/.test(new URL(String(input)).pathname);
        if (!isCreate) return api.fetch(input, init);
        if (perform) await api.fetch(input, init);
        return new Response("", { status: 201 });
      },
    });

  it("finds the user by email and carries on", async () => {
    const { api, cust } = await base();
    const c = emptyCreateClient(api, true);
    const u = await c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "201", invite: false });
    expect(api.numbers(u.userId)).toEqual(["201"]);
  });

  it("raises AccountError when the user cannot be found", async () => {
    const { api, cust } = await base();
    const c = emptyCreateClient(api, false);
    const e = await stop(c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "201", invite: false }));
    expect(e).toBeInstanceOf(AccountError);
    expect(e.step).toBe("user");
  });
});

describe("unsafe config keys and the build hazard", () => {
  it("refuses __proto__, constructor and prototype at any depth", () => {
    expect(() => new ConnectorSpec("netsapiens", JSON.parse('{"__proto__":{},"api_url":"u","domain":"d","api_key":"K"}'))).toThrow(InvalidRequestError);
    expect(() => new ConnectorSpec("netsapiens", { a: { constructor: 1 } })).toThrow(InvalidRequestError);
    expect(() => new ConnectorSpec("netsapiens", { a: [{ prototype: 1 }] })).toThrow(InvalidRequestError);
    const cs = new ConnectorSpec("netsapiens", { api_url: "u", domain: "d", api_key: "K" });
    expect(() => {
      (cs.config as any).constructor = 1;
    }).toThrow(InvalidRequestError);
    expect(inspect(cs)).not.toContain("K'");
  });

  it("a look-alike carrying the brand is accepted as a ConnectorSpec, a plain object is not", async () => {
    const api = new FakeAPI();
    const real = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "d.example", "k");
    const lookAlike = { [Symbol.for("intelligence-cloud.ConnectorSpec")]: true, type: real.type, config: real.config, name: undefined, timeout: 600 };
    const cust = await api.client().accounts.createCustomer(spec({ connector: lookAlike as unknown as ConnectorSpec, ssoDomain: null }));
    expect(cust.teams[0]!.connectorStatus).toBe("active");
    await expect(api.client().accounts.createCustomer(spec({ connector: { type: "netsapiens", config: {} } as never }))).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("reference accepts brand-carrying look-alikes of briefs and events", async () => {
    const conv = new FakeAPI({ role: "user" }).client().conversations;
    expect(conv.reference({ [Symbol.for("intelligence-cloud.CallBrief")]: true, id: "c1" } as never)).toMatchObject({ kind: "call", id: "c1" });
    expect(conv.reference({ [Symbol.for("intelligence-cloud.AlertBrief")]: true, id: "a1" } as never)).toMatchObject({ kind: "alert", id: "a1" });
    expect(conv.reference({ [Symbol.for("intelligence-cloud.FirstAlertEvent")]: true, alertId: "a2" } as never)).toMatchObject({ kind: "alert", id: "a2" });
  });
});

describe("a date-time without a zone is UTC", () => {
  const original = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "America/New_York";
    expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(240);
  });
  afterAll(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  it("reads call_date without an offset as UTC", async () => {
    const { a } = userApi();
    a._callRows = [{ id: id(), call_date: "2026-11-02T16:41:07", caller_number: "+15555550142" }];
    const b = (await a.client().conversations.calls())[0]!;
    expect(b.when!.toISOString()).toBe("2026-11-02T16:41:07.000Z");
  });
});
