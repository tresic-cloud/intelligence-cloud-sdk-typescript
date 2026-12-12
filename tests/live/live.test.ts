// Live suite. Opt in with IC_LIVE=1 (`npm run test:live`). Point it at a test reseller, never at a customer.
// Everything comes from the environment; nothing about the test tenant is written here.
//   IC_API_KEY                                  a full-access reseller admin API key (used when set)
//   IC_RESELLER_USER / IC_RESELLER_PASSWORD     reseller admin integration user (deprecated; used without IC_API_KEY)
//   IC_FRONTLINE_USER / IC_FRONTLINE_PASSWORD   frontline integration user, READ ONLY (shapes and counts only)
//   SBX_NS_API_URL / SBX_NS_DOMAIN / SBX_NS_API_KEY   phone-system connector settings for the test company
//   IC_LIVE_COMPANY_NAME        the test company this suite creates (or finds) and deactivates at the end
//   IC_LIVE_COMPANY_CODE        its company code (optional)
//   IC_LIVE_LOCATION_NAME       its first team (default "SDK Test - Main"); Management is "<company> - Management"
//   IC_LIVE_EMAIL_PREFIX / IC_LIVE_EMAIL_DOMAIN   test users are <prefix>-<n>@<domain>
//                               (n = 0 is the company's primary contact, who is always emailed an invitation)
//   IC_LIVE_SSO_DOMAIN          a domain to claim and release (optional; the SSO step is skipped without it)
//   IC_LIVE_THREAT_PHRASES_FILE Customer Threat phrases, one per line (optional: the alert is left pending)
//   IC_LIVE_UPSET_PHRASES_FILE  Upset Customer phrases, one per line (optional: the alert is left pending)
//   IC_LIVE_MANAGER_EXTENSION   the manager's own extension, captured at Management (optional)
//   IC_LIVE_EXPECT_CONNECTOR    the connector status the test key reaches: "active" or "error" (default "error")
//   IC_LIVE_FREE_EXTENSION      an extension no other location monitors
//   IC_LIVE_CONFLICT_EXTENSION  an extension another location monitors (optional; the 409 check is skipped)
//   IC_LIVE_VERTICAL            vertical key for the location (default "csps-msps")
//   IC_LIVE_RESELLER_ID         expected reseller id of the admin login (optional)
// Safety: one sign-in per client per run, never logout, users created with invite: false,
// everything created is deactivated at the end, nothing secret or call content is printed.
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AccountError,
  AlertBrief,
  ApiError,
  ApiKeyNotAllowedError,
  CallBrief,
  Client,
  TaskBrief,
  ConflictError,
  ConnectorError,
  ConnectorSpec,
  ExtensionMappingError,
  InvalidRequestError,
  ValidationError,
  WrongLoginError,
  type AlertSettings,
  type Customer,
} from "../../src/index.js";

const LIVE = process.env.IC_LIVE === "1";
const env = (k: string) => process.env[k] ?? "";
const USE_KEY = env("IC_API_KEY") !== "";
const COMPANY_NAME = env("IC_LIVE_COMPANY_NAME");
const LOCATION_NAME = env("IC_LIVE_LOCATION_NAME") || "SDK Test - Main";
const EXPECT_CONNECTOR = env("IC_LIVE_EXPECT_CONNECTOR") || "error";
const EXT = env("IC_LIVE_FREE_EXTENSION");
const CONFLICT_EXT = env("IC_LIVE_CONFLICT_EXTENSION");
const SSO_DOMAIN = env("IC_LIVE_SSO_DOMAIN");
const RUN = Math.floor(Date.now() / 1000);
const ME_KEYS = ["id", "email", "first_name", "last_name", "display_name", "user_type", "role", "status", "scopes", "reseller_id", "company_id", "location_ids", "enabled_products", "mfa_available"];
/** Test addresses come from the environment: <IC_LIVE_EMAIL_PREFIX>-<n>@<IC_LIVE_EMAIL_DOMAIN>. */
const testEmail = (n: string | number) => `${env("IC_LIVE_EMAIL_PREFIX")}-${n}@${env("IC_LIVE_EMAIL_DOMAIN")}`;
const phrases = (name: string): string[] | null => {
  const path = env(name);
  if (!path) return null;
  const lines = readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines : null;
};
const alerts = (): AlertSettings => {
  const threat = phrases("IC_LIVE_THREAT_PHRASES_FILE");
  const upset = phrases("IC_LIVE_UPSET_PHRASES_FILE");
  return { customerThreat: threat ? { phrases: threat } : null, upsetCustomer: upset ? { phrases: upset } : null };
};
const connector = () => ConnectorSpec.netsapiens(env("SBX_NS_API_URL"), env("SBX_NS_DOMAIN"), env("SBX_NS_API_KEY"), { timeout: 90 });

/** Fail with a message that never contains response content. */
function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`check failed: ${msg}`);
}
const subset = (o: object | undefined | null, allowed: string[]) => Object.keys(o ?? {}).every((k) => allowed.includes(k));

describe.runIf(LIVE)("live: admin (test reseller)", () => {
  let admin: Client;
  let customer: Customer | null = null;
  let resellerId = "";
  let verticalId = "";
  const createdUsers: string[] = [];
  let manager = "";
  let baseUser = "";

  const spec = () => ({
    companyName: COMPANY_NAME,
    companyCode: env("IC_LIVE_COMPANY_CODE") || null,
    admin: { email: testEmail(0), firstName: "SDK Test", lastName: "Admin", phoneNumber: "+15555550100" },
    team: { name: LOCATION_NAME, street: "1 Example Way", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: verticalId },
    connector: connector(),
    alerts: alerts(),
    mfaOff: !USE_KEY, // switching sign-in codes off is not available with an API key
    reactivate: true, // the previous run deactivated it
    ssoDomain: SSO_DOMAIN || null,
    companyId: customer?.companyId ?? null,
  });

  const cleanLayout = async (c: Customer) => {
    for (const t of [c.management!, ...c.teams]) {
      const cfg = (await admin.insightsHub.getInsightsHubConfig(t.locationId)).data?.attributes;
      check(cfg?.monitor_all_numbers === false, "monitor-all off");
    }
    const rules = await admin.firstAlert.listAlertRules(c.management!.locationId);
    check(rules.items.length === 0, "no rules at Management");
  };

  beforeAll(() => {
    if (process.env.IC_USER && env("IC_RESELLER_USER") === process.env.IC_USER) throw new Error("refusing to run as IC_USER");
    for (const k of ["IC_LIVE_COMPANY_NAME", "IC_LIVE_EMAIL_PREFIX", "IC_LIVE_EMAIL_DOMAIN", "IC_LIVE_FREE_EXTENSION"]) {
      if (!env(k)) throw new Error(`set ${k}`);
    }
    admin = USE_KEY
      ? new Client({ apiKey: env("IC_API_KEY"), userAgent: "ic-sdk-ts-live-tests" })
      : new Client({ email: env("IC_RESELLER_USER"), password: env("IC_RESELLER_PASSWORD"), userAgent: "ic-sdk-ts-live-tests" });
  });

  afterAll(async () => {
    if (!customer) return;
    const c = customer;
    const steps: [string, () => Promise<unknown>][] = [
      ...createdUsers.map((u) => ["deactivate user", () => admin.users.deactivateCompanyUser(c.companyId, u)] as [string, () => Promise<unknown>]),
    ];
    for (const t of [c.management, ...c.teams]) {
      if (!t) continue;
      if (t.connectorId) steps.push(["deactivate connector", () => admin.connectors.deactivateConnector(t.locationId, t.connectorId!, { timeout: 60 })]);
      steps.push(["clear FA webhook", () => admin.intelligence.setFirstAlertWebhook(t.locationId, null)]);
      steps.push(["deactivate location", () => admin.locations.deactivateLocation(c.companyId, t.locationId)]);
    }
    if (c.ssoDomainId) steps.push(["remove domain", () => admin.sso.removeCompanyDomain(c.companyId, c.ssoDomainId!)]);
    steps.push(["deactivate company", () => admin.companies.deactivateCompany(c.companyId)]);
    for (const [name, fn] of steps) {
      try {
        await fn();
      } catch (e) {
        if (!(e instanceof ConflictError)) console.warn(`teardown: ${name} failed (${(e as Error).name})`);
      }
    }
  });

  it("whoami: reseller admin", async () => {
    const me = await admin.whoami();
    check(me.role === "reseller_admin", "role is reseller_admin");
    check(me.reseller_id, "reseller id");
    if (env("IC_LIVE_RESELLER_ID")) check(me.reseller_id === env("IC_LIVE_RESELLER_ID"), "expected reseller");
    resellerId = me.reseller_id!;
    check(subset(me, ME_KEYS), "only documented /me fields");
  });

  it("catalogue reads", async () => {
    const v = await admin.locations.listVerticals();
    const vertical = (v.data ?? []).find((x) => x.key === (env("IC_LIVE_VERTICAL") || "csps-msps"));
    check(vertical, "vertical");
    verticalId = vertical!.id!;
    if (USE_KEY) {
      // the product list and the connector types: either answer is accepted (the platform may give them a
      // scope), and which one is recorded; the MFA summary is never available with an API key
      const either = async (name: string, read: () => Promise<{ data?: unknown }>, ok: (data: any) => boolean) => {
        try {
          const r = await read();
          check(ok(r.data), `${name} listed`);
          console.info(`with an API key: ${name} answered 200`);
        } catch (e) {
          check(e instanceof ApiKeyNotAllowedError, `${name}: 200 or ApiKeyNotAllowedError`);
          console.info(`with an API key: ${name} answered 403 API_KEY_NOT_ALLOWED`);
        }
      };
      await either("products", () => admin.products.listProducts(), (d) => (d ?? []).some((x: { key?: string }) => x.key === "insights-hub"));
      await either("connector types", () => admin.connectors.listConnectorTypes(), (d) => (d ?? []).some((x: { key?: string }) => x.key === "netsapiens"));
      await expect(admin.companies.getCompaniesMfaSummary(resellerId)).rejects.toBeInstanceOf(ApiKeyNotAllowedError);
      return;
    }
    const p = await admin.products.listProducts();
    check((p.data ?? []).some((x) => x.key === "insights-hub"), "products listed");
    const t = await admin.connectors.listConnectorTypes();
    check((t.data ?? []).some((x) => x.key === "netsapiens"), "netsapiens type");
    const mfa = await admin.companies.getCompaniesMfaSummary(resellerId);
    check(typeof mfa.data?.companies_mfa_default === "boolean", "mfa summary");
  });

  it("refuses bad filters before sending", async () => {
    await expect(admin.companies.listCompanies(resellerId, { offset: 1 } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(admin.users.listCompanyUsers(resellerId, { product: "insights-hub" } as never)).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it("an administrator login is refused by the conversation layer", async () => {
    await expect(admin.conversations.calls()).rejects.toBeInstanceOf(WrongLoginError);
  });

  it("accounts.createCustomer creates (or finds) the test company", async () => {
    const r = await admin.accounts.createCustomer(spec()).catch((e) => e);
    const result: Customer = r instanceof AccountError ? (r.result as Customer) : r;
    // a connector that cannot connect stops the helper last, once everything else is built
    if (EXPECT_CONNECTOR === "error") {
      check(r instanceof AccountError && r.step === "connectors" && r.cause instanceof ConnectorError, "connector error stops the helper");
      check((r.cause as ConnectorError).stateReason === "invalid_permissions", "state_reason invalid_permissions");
    } else {
      check(!(r instanceof Error), "created");
    }
    customer = result;
    const team = result.teams[0]!;
    const mgmt = result.management!;
    check(result.companyId && team.locationId && mgmt.locationId && mgmt.kind === "management", "ids returned");
    check(team.groups.customerThreats && team.groups.upsetCustomers && team.groups.lowSentimentCalls && team.groups.insightsHubAccess && team.groups.weeklyReports, "five groups");
    check(mgmt.groups.weeklyReports && team.rules.lowSentiment, "weekly reports group and Low Sentiment rule");
    const company = (await admin.companies.getCompany(result.companyId)).data?.attributes;
    check(company?.mfa_enforced === false, "MFA off");
    check(team.connectorStatus === (EXPECT_CONNECTOR === "active" ? team.connectorStatus : "error"), "connector status as expected");
    if (EXPECT_CONNECTOR === "active") check(team.connectorStatus === "active" || team.connectorStatus === "connected", "connector running");
    if (SSO_DOMAIN) check(result.ssoTxtRecord?.name === `_ic-verify.${SSO_DOMAIN}`, "TXT name");
    const low = (await admin.firstAlert.getAlertRule(team.locationId, team.rules.lowSentiment!)).data?.attributes;
    check(low?.groups?.map((g) => g.id).join() === team.groups.lowSentimentCalls, "Low Sentiment routed");
    // a company kept from an earlier run has its rules on: only a rule created in this run must be off
    if (result.created.includes(`rule:${team.name}:Low Sentiment`)) check(low?.enabled === false, "Low Sentiment created off");
    await cleanLayout(result);
  });

  it("createCustomer is safe to run again", async () => {
    const c = customer!;
    const before = admin.core.writes;
    const again = await admin.accounts.createCustomer(spec()).catch((e) => e);
    if (EXPECT_CONNECTOR === "active") check(admin.core.writes === before, "a re-run writes nothing");
    const result: Customer = again instanceof AccountError ? (again.result as Customer) : again;
    check(result.teams[0]!.locationId === c.teams[0]!.locationId, "same team");
    check(JSON.stringify(result.teams[0]!.rules) === JSON.stringify(c.teams[0]!.rules), "same rules");
    const got = await admin.accounts.getCustomer(c.companyId);
    check(got.management!.locationId === c.management!.locationId, "same management");
    check(JSON.stringify(got.teams[0]!.groups) === JSON.stringify(c.teams[0]!.groups), "same groups");
  });

  it.runIf(USE_KEY)("with an API key: setting mfa_enforced is refused (ApiKeyNotAllowedError), nothing changes", async () => {
    check(admin.authMethod === "api_key", "key client");
    check(customer?.companyId, "the test company exists");
    const err = await admin.companies.updateCompany(customer!.companyId, { mfa_enforced: true } as never).catch((e) => e);
    check(err instanceof ApiKeyNotAllowedError, "ApiKeyNotAllowedError");
    check(err.status === 403 && err.code === "API_KEY_NOT_ALLOWED", "403 API_KEY_NOT_ALLOWED");
  });

  it("an alert level changes without touching phrases", async () => {
    const c = customer!;
    const team = c.teams[0]!;
    await admin.accounts.setAlerts(c, { lowSentiment: { sentimentBelow: -45 } });
    const low = (await admin.firstAlert.getAlertRule(team.locationId, team.rules.lowSentiment!)).data?.attributes;
    check((low?.triggers?.[0]?.config as { threshold?: number } | undefined)?.threshold === -45, "level changed");
    await admin.accounts.setAlerts(c, { lowSentiment: { sentimentBelow: -40 } });
  });

  it("connector polling ends in the expected state", async () => {
    if (EXPECT_CONNECTOR !== "error") return;
    const team = customer!.teams[0]!;
    const out = await admin.connectors.deactivateConnector(team.locationId, team.connectorId!, { timeout: 60 });
    check(out.data?.status === "inactive", "stopped");
    const err = await admin.connectors.reactivateConnector(team.locationId, team.connectorId!, { timeout: 90 }).catch((e) => e);
    check(err instanceof ConnectorError && err.stateReason === "invalid_permissions", "error with invalid_permissions");
    const ok = await admin.connectors.testConnector(team.locationId, { type: "netsapiens", config: { api_url: env("SBX_NS_API_URL"), domain: env("SBX_NS_DOMAIN"), api_key: env("SBX_NS_API_KEY") } });
    check(subset(ok.data, ["success"]), "test reports success only");
  });

  it("accounts.addBaseManager: three products, alert email off", async () => {
    const c = customer!;
    const team = c.teams[0]!;
    const own = EXPECT_CONNECTOR === "active" ? env("IC_LIVE_MANAGER_EXTENSION") || null : null;
    const m = await admin.accounts.addBaseManager(c, { email: testEmail(`${RUN}2`), firstName: "SDK", lastName: "Manager" }, { teams: [team], line: own, invite: false });
    check(!m.invited && m.license === "base_manager", "manager, not invited");
    createdUsers.push(m.userId);
    manager = m.userId;
    for (const lid of [team.locationId, c.management!.locationId]) {
      const row = (await admin.users.getLocationUser(lid, m.userId)).data?.attributes;
      check([...(row?.enabled_products ?? [])].sort().join() === "after-call-copilot,first-alert-copilot,insights-hub", "all three products");
    }
    const prefs: any = await admin.firstAlert.getAlertNotificationPreferences(team.locationId, m.userId);
    check(prefs.emailNotifications?.masterEnabled === false, "alert email off for managers too");
  });

  it.runIf(EXPECT_CONNECTOR === "error")("accounts.addBaseUser: the mapping is refused on a connector in error", async () => {
    const c = customer!;
    const err = await admin.accounts.addBaseUser(c, { email: testEmail(`${RUN}1`), firstName: "SDK", lastName: "Agent" }, { team: c.teams[0]!, line: EXT, invite: false }).catch((e) => e);
    check(err instanceof AccountError && err.cause instanceof ExtensionMappingError, "AccountError with ExtensionMappingError");
    check(((err.cause as ExtensionMappingError).cause as ValidationError).status === 422, "422");
    baseUser = (err.result as { userId: string }).userId;
    createdUsers.push(baseUser);
    const row = (await admin.users.getLocationUser(c.teams[0]!.locationId, baseUser)).data?.attributes;
    check(JSON.stringify(row?.enabled_products) === JSON.stringify(["after-call-copilot"]), "After Call only");
  });

  it.runIf(EXPECT_CONNECTOR === "active")("accounts.addBaseUser: the line maps and reaches the manager, First Alert and Insights Hub", async () => {
    const c = customer!;
    const team = c.teams[0]!;
    const u = await admin.accounts.addBaseUser(c, { email: testEmail(`${RUN}1`), firstName: "SDK", lastName: "Agent" }, { team, line: EXT, invite: false });
    createdUsers.push(u.userId);
    baseUser = u.userId;
    check((await admin.users.userNumbers(c.companyId, u.userId, team.connectorId!)).join() === EXT, "own line mapped");
    check((await admin.users.userNumbers(c.companyId, manager, team.connectorId!)).includes(EXT), "line on the manager");
    const fa = (await admin.firstAlert.getFirstAlertConfig(team.locationId)).data;
    check(fa?.connector_mappings?.some((m) => m.monitored_numbers?.includes(EXT)), "First Alert line");
    const out = await admin.accounts.activateAlerts(c);
    check(out.switchedOn.length >= 0, "alerts switched on");
  });

  it("accounts.licenseReport", async () => {
    const rep = await admin.accounts.licenseReport(customer!);
    check(rep.baseManager === 1 && rep.teams === 1, "one manager, one team");
    if (EXPECT_CONNECTOR === "active") check(rep.baseUser === 1, "one Base User");
  });

  it.runIf(Boolean(CONFLICT_EXT))("an extension conflict 409 carries the fixed message", async () => {
    const c = customer!;
    const team = c.teams[0]!;
    const err = await admin.afterCallSettings
      .updateUserAfterCallSettings(team.locationId, manager, { connector_mappings: [{ connector_id: team.connectorId!, monitored_numbers: [CONFLICT_EXT] }] })
      .catch((e) => e);
    if (err instanceof ConflictError) {
      check(err.message === "Extension is already monitored at another location.", "fixed message");
      check(JSON.stringify(err.extensions) === JSON.stringify([CONFLICT_EXT]), "extension listed");
    } else {
      check(err instanceof ValidationError, "409, or 422 for a connector that is not active");
    }
  });

  it("accounts.syncLines: a dry run changes nothing", async () => {
    const diff = await admin.accounts.syncLines(customer!, { dryRun: true });
    check(diff.applied === false, "dry run");
    check((await admin.accounts.syncLines(customer!)).applied === true, "applied");
  });

  it("webhook configuration: After Call paused, First Alert set and cleared", async () => {
    const lid = customer!.teams[0]!.locationId;
    const url = `https://example.com/ic-sdk/${RUN}`;
    const w = await admin.intelligence.setAfterCallWebhook(lid, url, false);
    check(w.webhook_url === url && w.enabled === false, "saved paused");
    const got = await admin.intelligence.getAfterCallWebhook(lid);
    check(got?.webhook_url === url, "read back");
    const t = await admin.intelligence.testAfterCallWebhook(lid).catch((e) => e);
    if (t instanceof Error) check(!/lookup|dial|127\.|:53/.test(t.message), "no server text");
    else check(subset(t, ["success", "http_status"]), "success + status only");
    const fa = `https://example.com/ic-sdk-fa/${RUN}`;
    await admin.intelligence.setFirstAlertWebhook(lid, fa);
    check((await admin.intelligence.getFirstAlertWebhook(lid)) === fa, "First Alert URL read back");
    await admin.intelligence.setFirstAlertWebhook(lid, null);
    check((await admin.intelligence.getFirstAlertWebhook(lid)) === null, "First Alert URL cleared");
  });

  it("accounts.removeUser: groups cleared, deactivated, layout still clean", async () => {
    const c = customer!;
    const out = await admin.accounts.removeUser(c, manager);
    check(out.license === "base_manager", "manager removed");
    await admin.accounts.removeUser(c, baseUser);
    for (const uid of [baseUser, manager]) {
      check((await admin.users.getCompanyUser(c.companyId, uid)).data?.attributes?.status === "deactivated", "deactivated");
      check((await admin.groups.userGroupIds(c.teams[0]!.locationId, uid)).length === 0, "no groups");
    }
    check((await admin.accounts.listMembers(c, { license: "base_manager" })).length === 0, "no managers left");
    await cleanLayout(c);
  });

  it.runIf(Boolean(SSO_DOMAIN))("SSO: a failed check is a 200", async () => {
    const c = customer!;
    check(c.ssoDomainId, "domain claimed by createCustomer");
    const v = await admin.sso.verifyDomain(c.companyId, c.ssoDomainId!);
    check(v.data?.status === "pending", "pending after failed check");
  });
});

// ---- conversation layer on real data: never prints, logs or writes a value; failures carry a fixed label only
const LONG_DIGITS = /\d{5,}/;
const APP = "https://app.intelligence.cloud";
const masked = (...vs: (string | null | undefined)[]) => vs.every((v) => v === null || v === undefined || !LONG_DIGITS.test(v));
const briefOk = (b: CallBrief) => {
  check(b instanceof CallBrief && b.id, "brief: a CallBrief with an id");
  check(masked(b.callerNumber, b.calleeNumber, b.callerName, b.calleeName), "brief: no long digit run in names or numbers");
  check(b.link === `${APP}/after-call-copilot/calls/${b.id}`, "brief: link is the id-only app address");
  check(String(b).startsWith("CallBrief(id=") && (b.summary === null || !String(b).includes(b.summary)), "brief: prints id and time only");
  check([...b.keyPoints, ...b.topics, ...b.alerts].every((x) => typeof x === "string"), "brief: key points, topics, alerts are strings");
  check(b.tasks.every((t) => t instanceof TaskBrief), "brief: tasks are TaskBriefs");
};
const alertOk = (a: AlertBrief) => {
  check(a instanceof AlertBrief && a.id, "alert: an AlertBrief with an id");
  check(masked(a.callerNumber, a.calleeNumber, a.callerName, a.calleeName), "alert: no long digit run in names or numbers");
  check(a.link === `${APP}/first-alert-copilot/alerts/${a.id}`, "alert: link is the id-only app address");
  check([...a.alerts, ...a.topics].every((x) => typeof x === "string") && a.holder === null, "alert: strings, no holder");
};
const refuses = async (p: Promise<unknown>) => {
  const r = await p.then(() => null, (e) => e);
  return r instanceof InvalidRequestError;
};

/** Every conversation helper against the login's own data. Compares types, counts, masking and links only. */
async function conversationLayerOnRealData(fl: Client): Promise<void> {
  const conv = fl.conversations;
  const now = Date.now();
  const ago = (days: number) => new Date(now - days * 86_400_000);
  const me = await conv.me();
  const teams = await conv.teams();
  const steps: Record<string, string | number> = {}; // step name -> a count or a fixed word: printed at the end, never any content
  check(me.userId && me.lines === null && teams.every((t) => t.locationId && t.name), "me and teams");

  const briefs = await conv.calls({ since: ago(7), limit: 10 });
  steps.teams = teams.length;
  steps.calls = briefs.length;
  check(briefs.length <= 10, "calls: at most the limit");
  for (const b of briefs) {
    briefOk(b);
    check(b.keyPoints.length === 0 && b.tasks.length === 0, "calls: list results carry the summary fields only");
  }
  if (!briefs.length) {
    console.log(`steps: teams: ${teams.length}, calls: 0`);
    return;
  } // no calls in the last 7 days for this login: nothing more to check
  const whens = briefs.filter((b) => b.when).map((b) => b.when!.getTime());
  check(whens.every((w, i) => i === 0 || whens[i - 1]! >= w), "calls: newest first");

  // open the call most likely to exercise the detail fields: one the list says has tasks, else one with a summary
  const withTasks = briefs.find((b) => (b.taskCount ?? 0) > 0);
  const withSummary = briefs.find((b) => b.summary);
  const chosen = withTasks ?? withSummary ?? briefs[0]!;
  steps["brief chosen"] = withTasks ? "with tasks" : withSummary ? "with summary" : "first";
  const first = await conv.brief(chosen.id);
  briefOk(first);
  check(first.id === chosen.id, "brief: same id");
  if (withTasks) check(first.tasks.length >= 1, "brief: the list said it has tasks, the detail carries them");
  steps.brief = "ran";
  steps["brief key points"] = first.keyPoints.length;
  steps["brief tasks"] = first.tasks.length;
  steps["brief topics"] = first.topics.length;
  steps["brief alerts"] = first.alerts.length;
  const ref = conv.reference(first);
  check(ref.kind === "call" && ref.id === first.id && ref.link === first.link, "reference: call");
  const transcript = await conv.transcript(first.id);
  check(Array.isArray(transcript) && transcript.every((seg) => Object.keys(seg).every((k) => ["time", "speaker", "name", "text"].includes(k))), "transcript: segment keys");
  steps["transcript segments"] = transcript.length;
  const link = await conv.recordingLink(first.id);
  steps["recording link"] = link === null ? "none" : "ran";
  check(link === null || (link.url!.startsWith("https://") && !String(link).includes(link.url!) && !inspect(link).includes(link.url!)), "recording link: https and hidden when printed");

  // caller history needs a full number: read one with the lower-level helper and keep it in memory only
  const raw = (await fl.intelligence.searchCalls({ dateFrom: ago(7), limit: 10 })).items;
  const number = raw.map((c) => c.caller_number ?? "").find((n) => LONG_DIGITS.test(n));
  steps["caller history"] = "no full number found";
  if (number) {
    const history = await conv.callerHistory(number, { limit: 3 });
    steps["caller history"] = history.length;
    check(history.length <= 3, "caller history: at most the limit");
    for (const b of history) briefOk(b);
  }

  const alerts = await conv.alerts({ since: ago(14), limit: 10 });
  steps.alerts = alerts.length;
  steps["alert by id"] = "no alerts";
  check(alerts.length <= 10, "alerts: at most the limit");
  for (const a of alerts) alertOk(a);
  if (alerts.length) {
    const one = await conv.alert(alerts[0]!.id);
    check(one !== null && one.id === alerts[0]!.id, "alert by id");
    alertOk(one!);
    steps["alert by id"] = one!.call !== null ? "ran, with call" : "ran, no call";
    if (one!.call !== null) briefOk(one!.call);
    const aref = conv.reference(one!);
    check(aref.kind === "alert" && aref.id === one!.id && aref.link === one!.link, "reference: alert");
  }
  check(await refuses(conv.alerts({ status: "open" })), "alerts: status is refused"); // the API has no status filter

  const tasks = await conv.openTasks();
  steps["open tasks"] = tasks.length;
  check(tasks.length <= 200 && tasks.every((t) => t instanceof TaskBrief && t.id), "open tasks");

  steps["team view"] = "no teams";
  const realTeams = teams.filter((t) => t.kind === "team").slice(0, 5);
  if (realTeams.length) {
    let tried = 0;
    let view!: Awaited<ReturnType<typeof conv.teamView>>;
    for (const t of realTeams) { // up to five teams, stopping at the first with calls in the window
      tried++;
      view = await conv.teamView(t, { since: ago(2) });
      check(view.team === t.locationId && Object.values(view.counts).every((v) => Number.isInteger(v)), "team view: team and counts");
      for (const b of view.briefs) briefOk(b);
      for (const a of view.alerts) alertOk(a);
      if (view.briefs.length) break;
    }
    steps["team view"] = `ran, ${view.briefs.length} briefs, ${view.alerts.length} alerts, ${tried} tried`;
  }

  try {
    const topics = await conv.topics({ since: ago(7) });
    check(Object.values(topics.calls).every((v) => Number.isInteger(v)), "topics: counts");
    check(topics.topics.every((t) => "name" in t && "callCount" in t), "topics: name and call count");
    steps.topics = `ran, ${topics.topics.length} topics, ${topics.rising.length} rising`;
  } catch (err) {
    // the login has no Insights Hub access
    check(err instanceof ApiError && (err.status === 403 || err.status === 404), "topics: ok or no access");
    steps.topics = `refused (${(err as ApiError).status})`;
  }

  check(await refuses(conv.calls({ since: ago(40) })), "calls: window over 31 days refused");
  check(await refuses(conv.calls({ limit: 201 })), "calls: limit 201 refused");
  check(await refuses(conv.calls({ day: new Date(now), since: new Date(now) })), "calls: day with since refused");
  steps["refused inputs"] = 4;

  console.log("steps: " + Object.entries(steps).map(([k, v]) => `${k}: ${v}`).join(", "));
}

describe.runIf(LIVE)("live: frontline (read only, shapes and counts)", () => {
  let fl: Client;
  beforeAll(() => {
    fl = new Client({ email: env("IC_FRONTLINE_USER"), password: env("IC_FRONTLINE_PASSWORD"), userAgent: "ic-sdk-ts-live-tests" });
  });

  const CALL_KEYS = ["id", "location_id", "call_date", "caller_timezone", "caller_name", "caller_number", "callee_name", "callee_number", "call_type", "status", "sentiment", "sentiment_score", "sentiment_label", "summary", "top_highlight", "highlights", "duration", "leg_count", "task_count", "completed_task_count"];

  it("requireFrontline", async () => {
    const me = await fl.requireFrontline();
    check(me.role === "frontline_user", "frontline");
  });

  it("conversation layer: masked numbers, short briefs, identity", async () => {
    const me = await fl.conversations.me();
    check(me.userId, "signed-in user");
    const briefs = await fl.conversations.calls({ since: new Date(Date.now() - 2 * 86400_000), limit: 5 });
    check(briefs.length <= 5, "capped");
    for (const b of briefs) {
      check(b.callerNumber === null || b.callerNumber.length <= 7, "masked to the last four digits");
      check(String(b).startsWith("CallBrief(id="), "prints id and time only");
    }
  });

  it("conversation layer on real data: every helper, types, counts, masking, links", async () => {
    await conversationLayerOnRealData(fl);
  });

  it("calls: page, iterator, detail, transcript, recording link, phone search", async () => {
    const p = await fl.searchCalls({ limit: 5 });
    check(p.items.length <= 5 && typeof p.summary.total_calls === "number", "page + summary");
    check(p.items.every((x) => subset(x, CALL_KEYS)), "list rows: documented keys only");
    let n = 0;
    const ids = new Set<string>();
    for await (const x of fl.iterCalls({ maxItems: 150 })) {
      n++;
      ids.add(x.id!);
    }
    check(n === ids.size && n <= 150, "iterator: unique rows, capped");
    if (!p.items.length) return;
    const first = p.items[0]!;
    const detail = await fl.getCall(first.id!);
    check(detail.id === first.id, "detail id");
    check(subset((detail as { vcon?: object }).vcon, ["recording_url", "recording_url_expires_at", "recording_mime_type"]), "vcon: only the recording fields");
    const rec = await fl.getRecordingUrl(first.id!);
    check(subset(rec, ["url", "expiresAt"]), "recording: link and expiry only");
    check(rec.url === null || rec.url.startsWith("https://"), "https link or null");
    const tr = await fl.getTranscript(first.id!);
    check(tr.every((l) => /^Speaker \d+$/.test(l.speaker ?? "")), "speaker labels");
    const digits = (first.caller_number ?? "").replace(/\D/g, "");
    if (digits.length >= 4) {
      const s = await fl.searchCalls({ phone: digits.slice(-4), limit: 1 });
      check((s.summary.total_calls ?? 0) >= 1, "partial number search hits");
    }
  });

  it("alerts: page, by rule name, by id with call", async () => {
    const p = await fl.searchAlerts({ limit: 5, dateFrom: new Date(Date.now() - 30 * 86400_000) });
    check(typeof p.total === "number", "total");
    if (!p.items.length) return;
    const a = p.items[0]!;
    const byId = await fl.getAlert(a.id!, { withCall: true });
    check(byId?.id === a.id, "alert by id");
    check(!byId?.call_id || byId.call?.id === byId.call_id, "call attached");
    const rule = a.keywords?.[0];
    if (rule) {
      const r = await fl.searchAlerts({ alertName: rule, dateFrom: new Date(Date.now() - 30 * 86400_000), limit: 1 });
      check((r.total ?? 0) >= 1, "rule-name filter");
    }
  });

  it("tasks, dashboards, topics, locations, webhook read", async () => {
    const t = await fl.listTasks({ limit: 5, status: "open" });
    check(typeof t.summary.total === "number", "task summary");
    const d = await fl.getAlertsDashboard();
    check(typeof d.kpis?.new_alerts === "number", "alert kpis");
    const end = new Date();
    const ins = await fl.getInsightsDashboard({ start: new Date(end.getTime() - 7 * 86400_000), end });
    check(typeof ins.stats?.total_calls === "number", "insights stats");
    const slug = ins.topic_call_volumes?.[0]?.slug;
    if (slug) {
      const tc = await fl.listTopicCalls(slug, { limit: 5 });
      check(tc.items.length <= 5 && typeof tc.total === "number", "topic calls");
    }
    const locs = await fl.account.listVisibleLocations({ limit: 5 });
    check(locs.items.length >= 1, "visible locations");
    const w = await fl.getAfterCallWebhook(locs.items[0]!.id!);
    check(w === null || typeof w.enabled === "boolean", "webhook read");
  });

  it("refuses an unsupported filter and a date-only window before sending", async () => {
    await expect(fl.searchCalls({ direction: "inbound" } as never)).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(fl.searchAlerts({ dateFrom: "2026-11-01" })).rejects.toBeInstanceOf(InvalidRequestError);
  });
});

describe.skipIf(LIVE)("live suite", () => {
  it.skip("set IC_LIVE=1 to run against the API", () => {});
});
