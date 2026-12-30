// The account layer: create and maintain a customer on Base User and Base Manager licenses.
//
// A customer is one company with teams and a Management location. "Team" is the packaging word; in
// the API each team is a location.
//
// - Every team has five groups (Customer Threats, Upset Customers, Low Sentiment Calls, Insights Hub
//   Access, Insights Hub Weekly Reports), three alert rules (Customer Threat, Upset Customer, Low
//   Sentiment), each routed to its group, and its own connector to the phone system.
// - `<Company> - Management` holds the managers' own lines and the company-wide weekly reports
//   group. It has no alert rules.
// - A Base User has After Call on their own line at one team.
// - A Base Manager has all three products, is on Management (own line there) and on each team they
//   run, holds those teams' lines and is in their alert, Insights Hub and weekly reports groups.
// - An integration user reads data for another system: tagged `department: "integration"`.
//
// Every helper finds what exists before it writes, so running it again with the same input writes
// nothing. Lists that the API replaces in full are read, merged and written back. A helper that stops
// part-way throws AccountError with the step it reached and the result so far. Alert email is off
// for every person the helpers create, and Insights Hub "monitor all numbers" stays off.
import type { Client } from "./client.js";
import { RUNNING } from "./client.js";
import {
  AccountError,
  ApiError,
  ApiKeyNotAllowedError,
  ConflictError,
  ConnectorError,
  ConnectorTimeoutError,
  ExtensionMappingError,
  IntelligenceCloudError,
  InvalidRequestError,
  NotFoundError,
  ValidationError,
  WrongLoginError,
} from "./errors.js";
import { makeConnectors } from "./generated/resources.js";

let mfaOffWarned = false;
function warnMfaOffDeprecated(quiet: boolean): void {
  if (quiet || mfaOffWarned) return;
  mfaOffWarned = true;
  const text = "mfaOff is deprecated and will be removed with password sign-in.";
  const p = (globalThis as { process?: { emitWarning?: (m: string, o: { type: string; code: string }) => void } }).process;
  if (p && typeof p.emitWarning === "function") p.emitWarning(text, { type: "DeprecationWarning", code: "IC_MFA_OFF" });
  else if (typeof console !== "undefined") console.warn(`DeprecationWarning: ${text}`);
}
import { ConnectorSpec, isConnectorSpec, isSecretName, plainConfig } from "./secrets.js";
import { isUuid, mergeMappings, pathArg } from "./util.js";

export { ConnectorSpec } from "./secrets.js";

export const PRODUCT_KEYS = ["after-call-copilot", "first-alert-copilot", "insights-hub"] as const;
const AFTER_CALL = "after-call-copilot";
const FIRST_ALERT = "first-alert-copilot";
const BASE_USER_PRODUCTS = [AFTER_CALL, FIRST_ALERT] as const;
const INSIGHTS_HUB = "insights-hub";
const INTEGRATION_DEPARTMENT = "integration";
const COMPANY_NAME_CONFLICT = "company_name_conflict";
const MANAGEMENT_SUFFIX = " - Management";

type Row = any;
type Rec = Record<string, any>;

// ---------------------------------------------------------------------- vocabulary

type GroupField = "customerThreats" | "upsetCustomers" | "lowSentimentCalls" | "insightsHubAccess" | "weeklyReports";
type RuleField = "customerThreat" | "upsetCustomer" | "lowSentiment";

// Team.groups field -> group name. Management has only weeklyReports.
const TEAM_GROUPS: Record<GroupField, string> = {
  customerThreats: "Customer Threats",
  upsetCustomers: "Upset Customers",
  lowSentimentCalls: "Low Sentiment Calls",
  insightsHubAccess: "Insights Hub Access",
  weeklyReports: "Insights Hub Weekly Reports",
};
const GROUP_FIELDS = Object.keys(TEAM_GROUPS) as GroupField[];
const ALERT_GROUPS: GroupField[] = ["customerThreats", "upsetCustomers", "lowSentimentCalls"];

interface RuleDef {
  name: string;
  priority: string;
  hasPhrases: boolean;
  defaultLevel: number;
  group: GroupField;
}
// Team.rules field -> the rule. Priorities are fixed; levels are the defaults in the API guide.
const RULES: Record<RuleField, RuleDef> = {
  customerThreat: { name: "Customer Threat", priority: "high", hasPhrases: true, defaultLevel: -20, group: "customerThreats" },
  upsetCustomer: { name: "Upset Customer", priority: "medium", hasPhrases: true, defaultLevel: -20, group: "upsetCustomers" },
  lowSentiment: { name: "Low Sentiment", priority: "low", hasPhrases: false, defaultLevel: -40, group: "lowSentimentCalls" },
};
const RULE_FIELDS = Object.keys(RULES) as RuleField[];
const PHRASE_ALERTS: RuleField[] = ["customerThreat", "upsetCustomer"];
export const LICENSES = ["base_user", "base_manager", "integration", "other"] as const;
export type License = (typeof LICENSES)[number];
const RANK: Record<string, number> = { active: 0, connected: 0, connecting: 1, error: 2, deactivating: 3, inactive: 4 };
const rank = (status: unknown) => RANK[String(status)] ?? 5;

// ---------------------------------------------------------------------- specs

/** A team's location. `vertical` is a vertical id, or its key from `locations.listVerticals()`. */
export interface TeamSpec {
  name: string;
  street: string;
  city: string;
  state: string;
  country: string;
  zipcode: string;
  vertical: string;
}

export interface PersonSpec {
  email: string;
  firstName: string;
  lastName: string;
  phoneNumber?: string | null;
  /** `"password"` (default), or `"sso"` once the customer's single sign-on is connected. */
  authMethod?: "password" | "sso";
}

/** One alert's settings. `null` or left out keeps what the rule has (or the default level on a new rule). */
export interface AlertSetting {
  phrases?: Iterable<string> | null;
  /** A whole number from -100 to -1. */
  sentimentBelow?: number | null;
}

export interface AlertSettings {
  customerThreat?: AlertSetting | null;
  upsetCustomer?: AlertSetting | null;
  /** Level only; it has no phrases. */
  lowSentiment?: AlertSetting | null;
}

export interface CustomerSpec {
  companyName: string;
  /** Primary contact, invited as company admin; `phoneNumber` is required. */
  admin: PersonSpec;
  /** The first team. */
  team: TeamSpec;
  /** Used for the team and for Management. */
  connector?: ConnectorSpec | null;
  alerts?: AlertSettings | null;
  /** Default: the signed-in reseller. */
  resellerId?: string | null;
  companyCode?: string | null;
  /**
   * The company to use, from an earlier run. Without it, a company with the same name is used only
   * when its primary contact email is `admin.email`; otherwise ConflictError is thrown.
   */
  companyId?: string | null;
  /**
   * True for a company whose users include an integration user that signs in with a password.
   * Deprecated, and removed with password sign-in: switching sign-in codes off is not available with an
   * API key (ApiKeyNotAllowedError, before anything is sent).
   */
  mfaOff?: boolean;
  ssoDomain?: string | null;
  /** Reactivate a company or location found inactive. */
  reactivate?: boolean;
}

// ---------------------------------------------------------------------- results

export interface TeamGroups {
  customerThreats: string | null;
  upsetCustomers: string | null;
  lowSentimentCalls: string | null;
  insightsHubAccess: string | null;
  weeklyReports: string | null;
}

export interface TeamRules {
  customerThreat: string | null;
  upsetCustomer: string | null;
  lowSentiment: string | null;
}

export interface Team {
  locationId: string;
  name: string;
  /** `"team"` or `"management"`. */
  kind: "team" | "management";
  groups: TeamGroups;
  rules: TeamRules;
  connectorId: string | null;
  connectorStatus: string | null;
  connectorStateReason: string | null;
}

export interface Customer {
  companyId: string;
  management: Team | null;
  teams: Team[];
  /**
   * Items still to do: `"customerThreat"` and `"upsetCustomer"` until their phrases arrive
   * (`setAlerts`), and, for a layout this SDK does not recognise, what is missing.
   */
  pending: string[];
  ssoDomainId: string | null;
  /** `{ name, value }` for the customer's DNS. */
  ssoTxtRecord: { name: string; value: string } | null;
  created: string[];
  existing: string[];
  /**
   * When this object was last read or checked against the live location list. Every helper that takes a
   * Customer first checks it (one request) and re-reads the layout, updating it in place, when it differs.
   */
  refreshedAt: Date | null;
}

export interface Member {
  userId: string;
  email: string;
  license: License;
  /** Location ids (Management not listed). */
  teams: string[];
  lines: string[];
  created: boolean;
  /** An invitation was emailed by this call. */
  invited: boolean;
  notes: string[];
}

export interface ActivateResult {
  switchedOn: string[];
  noManager: { locationId: string; team: string; missing: string[] }[];
}

export interface RemoveResult {
  userId: string;
  license: License;
  releasedLines: string[];
  deactivated: boolean;
  notes: string[];
}

export interface LicenseReport {
  baseUser: number;
  baseManager: number;
  integration: number;
  other: number;
  /** Management is not counted. */
  teams: number;
  members: { baseUser: Member[]; baseManager: Member[]; integration: Member[]; other: Member[] };
}

export interface LineChange {
  add: string[];
  remove: string[];
}

export interface TeamLinePlan {
  team: string;
  lines: string[];
  /** People who own a line here but read back as "other" (their line is kept; correct them). */
  other: string[];
  firstAlert: LineChange;
  insightsHub: LineChange;
  holders: Record<string, LineChange>;
}

export interface SyncResult {
  teams: Record<string, TeamLinePlan>;
  applied: boolean;
}

export interface OffboardResult {
  webhooksPaused: string[];
  firstAlertWebhooksCleared: string[];
  connectorsDeactivated: string[];
  integrationUsersDeactivated: string[];
  companyDeactivated: boolean;
}

/** The names the Python SDK gives these results (same fields, camelCase). */
export type AlertActivation = ActivateResult;
export type NoManagerTeam = ActivateResult["noManager"][number];
export type LineSyncReport = SyncResult;
export type TeamLines = TeamLinePlan;
export type LineDiff = LineChange;
export type RemovalSummary = RemoveResult;
export type OffboardSummary = OffboardResult;

export type CustomerArg = Customer | string;
export type TeamArg = Team | string;

// ---------------------------------------------------------------------- helpers

export function uniq<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    return ka.length === kb.length && ka.every((k) => k in (b as object) && deepEqual((a as Rec)[k], (b as Rec)[k]));
  }
  return false;
}

/** The record inside a response: `data.attributes` when present, else `data`. */
export function unwrap(body: any): any {
  if (body && typeof body === "object" && "data" in body) {
    const d = body.data;
    if (d && typeof d === "object" && d.attributes && typeof d.attributes === "object") return d.attributes;
    return d;
  }
  return body;
}

function rowsOf(body: any): Row[] {
  const d = body?.data;
  return Array.isArray(d) ? d.map((x: any) => (x && x.attributes && typeof x.attributes === "object" ? x.attributes : x)) : [];
}

async function all<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

const LINE_RE = /^\+?[0-9*#]{1,32}$/;

/** A line (extension or number): the whole value matches `\+?[0-9*#]{1,32}`, nothing trimmed, the same in every SDK. */
function line(value: unknown, name = "line"): string {
  if (typeof value !== "string" || !LINE_RE.test(value)) {
    throw new InvalidRequestError(`${name}: an extension or number of 1 to 32 digits, * or # (an optional leading +), with no spaces or other characters`);
  }
  return value;
}

function numbersOf(mappings: readonly Rec[] | undefined | null, connectorId?: string | null): string[] {
  const out: string[] = [];
  for (const m of mappings ?? []) {
    if (connectorId === undefined || connectorId === null || m.connector_id === connectorId) {
      for (const n of m.monitored_numbers ?? []) if (!out.includes(n)) out.push(n);
    }
  }
  return out;
}

function sameMappings(a: readonly Rec[], b: readonly Rec[]): boolean {
  const norm = (ms: readonly Rec[]) => {
    const out: Record<string, string[]> = {};
    for (const m of ms) {
      const nums: string[] = [...(m.monitored_numbers ?? [])];
      if (nums.length) (out[m.connector_id ?? ""] ??= []).push(...nums);
    }
    return out;
  };
  return deepEqual(norm(a), norm(b));
}

/** A string argument: refused (InvalidRequestError, before any request) when it is not a string, or empty when required. Returns it trimmed. */
function str(value: unknown, name: string, required = true, max = 200): string | null {
  if ((value === undefined || value === null) && !required) return null;
  if (typeof value !== "string") throw new InvalidRequestError(`${name}: a string${required ? "" : " or null"}`);
  const v = value.trim();
  if (required && !v) throw new InvalidRequestError(`${name} is required`);
  if (v.length > max) throw new InvalidRequestError(`${name}: at most ${max} characters`);
  return v;
}

/** A list argument, read once (a generator is read a single time). */
function list<T = unknown>(value: unknown, name: string): T[] {
  if (value === undefined || value === null || typeof value === "string" || typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== "function") {
    throw new InvalidRequestError(`${name}: a list`);
  }
  return [...(value as Iterable<T>)];
}

function bool(value: unknown, name: string): void {
  if (value !== undefined && typeof value !== "boolean") throw new InvalidRequestError(`${name}: true or false`);
}

function checkSetting(key: RuleField, s: AlertSetting | null | undefined): AlertSetting | null {
  if (s === null || s === undefined) return null;
  if (typeof s !== "object") throw new InvalidRequestError(`alerts.${key} must be an AlertSetting`);
  if (s.sentimentBelow !== undefined && s.sentimentBelow !== null) {
    const lvl = s.sentimentBelow;
    if (typeof lvl !== "number" || !Number.isInteger(lvl) || lvl < -100 || lvl > -1) {
      throw new InvalidRequestError(`alerts.${key}.sentimentBelow: a whole number from -100 to -1`);
    }
  }
  let phrases: string[] | null = null;
  if (s.phrases !== undefined && s.phrases !== null) {
    if (!RULES[key].hasPhrases) throw new InvalidRequestError(`alerts.${key} has no phrases; set sentimentBelow only`);
    phrases = list<string>(s.phrases, `alerts.${key}.phrases`);
    if (!phrases.every((p) => typeof p === "string")) throw new InvalidRequestError(`alerts.${key}.phrases must be a list of strings`);
    if (!phrases.some((p) => p.trim())) {
      throw new InvalidRequestError(`alerts.${key}.phrases is empty; pass null to keep the current phrases`);
    }
  }
  return { phrases, sentimentBelow: s.sentimentBelow ?? null };
}

/** The settings checked and copied (lists read once). */
function checkAlerts(alerts: AlertSettings | null | undefined): AlertSettings | null {
  if (alerts === null || alerts === undefined) return null;
  if (typeof alerts !== "object") throw new InvalidRequestError("alerts must be an AlertSettings");
  const out: AlertSettings = {};
  for (const key of RULE_FIELDS) out[key] = checkSetting(key, alerts[key]);
  return out;
}

function checkConnectorLocal(cs: ConnectorSpec | null | undefined, required = false): void {
  if (cs === null || cs === undefined) {
    if (required) throw new InvalidRequestError("A connector is required: pass a ConnectorSpec");
    return;
  }
  if (!isConnectorSpec(cs)) throw new InvalidRequestError("connector must be a ConnectorSpec");
  str(cs.type, "connector.type");
  str(cs.name, "connector.name", false);
  if (typeof cs.timeout !== "number" || !(cs.timeout >= 0)) throw new InvalidRequestError("connector.timeout: a number of seconds");
}

const isCustomerObject = (v: unknown): v is Customer => v !== null && typeof v === "object" && "companyId" in v;
const isTeamObject = (v: unknown): v is Team => v !== null && typeof v === "object" && typeof (v as { locationId?: unknown }).locationId === "string";

function checkCustomerRef(customer: unknown): void {
  if (isCustomerObject(customer)) {
    pathArg(customer.companyId, "customer.companyId");
    for (const t of [...(customer.management ? [customer.management] : []), ...(Array.isArray(customer.teams) ? customer.teams : [])]) {
      if (!isTeamObject(t)) throw new InvalidRequestError("customer: every team needs a string locationId");
      pathArg(t.locationId, "team.locationId");
    }
    return;
  }
  if (typeof customer !== "string") throw new InvalidRequestError("customer: a Customer or a company id");
  pathArg(customer, "customer");
}

function checkTeamRef(team: unknown, required = true): void {
  if ((team === undefined || team === null) && !required) return;
  if (isTeamObject(team)) return;
  if (typeof team !== "string" || !team.trim() || team.length > 200) throw new InvalidRequestError("team: a Team, its location id or its name");
}

function checkPerson(person: unknown): asserts person is PersonSpec {
  if (!person || typeof person !== "object") throw new InvalidRequestError("person must be a PersonSpec");
  const p = person as PersonSpec;
  if (!str(p.email, "person.email")!.includes("@")) throw new InvalidRequestError("person.email: an email address");
  str(p.firstName, "person.firstName");
  str(p.lastName, "person.lastName");
  str(p.phoneNumber, "person.phoneNumber", false);
  if (p.authMethod !== undefined && p.authMethod !== "password" && p.authMethod !== "sso") {
    throw new InvalidRequestError('person.authMethod: "password" or "sso"');
  }
}

function checkTeamSpec(team: unknown): asserts team is TeamSpec {
  if (!team || typeof team !== "object" || isTeamObject(team)) throw new InvalidRequestError("team must be a TeamSpec");
  for (const f of ["name", "street", "city", "state", "country", "zipcode", "vertical"] as const) str((team as TeamSpec)[f], `team.${f}`);
}

const checkUserId = (id: unknown) => void pathArg(id, "userId");

function cleanPhrases(phrases: Iterable<string> | null | undefined): string[] | null {
  if (phrases === null || phrases === undefined) return null;
  return uniq([...phrases].filter((p) => p && p.trim()).map((p) => p.trim()));
}

type Settings = Record<RuleField, [string[] | null, number | null]>;

/** (phrases, sentiment level) on a rule as read back. */
function ruleSettings(rule: Rec): [string[] | null, number | null] {
  let phrases: string[] | null = null;
  let level: number | null = null;
  for (const t of rule.triggers ?? []) {
    const cfg = t.config ?? {};
    if (t.trigger_type === "sentiment" && Number.isInteger(cfg.threshold)) level = cfg.threshold;
    else if (t.trigger_type === "keyword_match") phrases = [...(cfg.keywords ?? [])];
  }
  return [phrases, level];
}

function triggers(key: RuleField, phrases: string[] | null, level: number): Rec[] {
  const out: Rec[] = [{ trigger_type: "sentiment", config: { operator: "lt", threshold: level } }];
  if (RULES[key].hasPhrases) out.push({ trigger_type: "keyword_match", config: { keywords: [...(phrases ?? [])], match_logic: "any" } });
  return out;
}

/**
 * The create body for one of the three team rules. Phrase rules need phrases, which the caller
 * provides; the SDK holds none.
 */
export function ruleBody(key: RuleField, groupId: string, phrases?: string[] | null, level?: number | null, enabled = false): Rec {
  const d = RULES[key];
  if (d.hasPhrases && !phrases?.length) throw new InvalidRequestError(`${d.name} needs its phrases`);
  return {
    name: d.name,
    priority: d.priority,
    match_logic: d.hasPhrases ? "all" : "any",
    enabled,
    triggers: triggers(key, phrases ?? null, level ?? d.defaultLevel),
    group_ids: [groupId],
  };
}

function normTriggers(rule: Rec): Rec[] {
  return (rule.triggers ?? []).map((t: Rec) => ({ trigger_type: t.trigger_type, config: t.config }));
}

function isIntegration(row: Rec): boolean {
  return String(row.department ?? "").trim().toLowerCase() === INTEGRATION_DEPARTMENT;
}

interface PersonLoc {
  products: Set<string>;
  groups: Set<string>;
}

/** One person across the customer's locations, as read back. */
class Person {
  department: string | null = null;
  invitedAt: string | null = null;
  inviteExpiresAt: string | null = null;
  locs = new Map<string, PersonLoc>();
  mappings: Rec[] = [];
  license: License = "other";
  teams: string[] = [];
  constructor(
    readonly id: string,
    readonly email: string,
    public status: string | null,
  ) {}
  numbers(connectorId?: string | null): string[] {
    return numbersOf(this.mappings, connectorId);
  }
  get active(): boolean {
    return this.status !== "deactivated";
  }
}

class Run<R> {
  start: number;
  step = "start";
  constructor(
    client: Client,
    readonly result: R,
  ) {
    this.start = client.core.writes;
  }
}

function newTeam(locationId: string, name: string, kind: "team" | "management" = "team"): Team {
  return {
    locationId,
    name,
    kind,
    groups: { customerThreats: null, upsetCustomers: null, lowSentimentCalls: null, insightsHubAccess: null, weeklyReports: null },
    rules: { customerThreat: null, upsetCustomer: null, lowSentiment: null },
    connectorId: null,
    connectorStatus: null,
    connectorStateReason: null,
  };
}

function newMember(userId: string, email: string, license: License, teams: string[] = [], lines: string[] = []): Member {
  return { userId, email, license, teams, lines, created: false, invited: false, notes: [] };
}

function dedupeTeams(teams: Team[]): Team[] {
  const seen = new Set<string>();
  return teams.filter((t) => (seen.has(t.locationId) ? false : (seen.add(t.locationId), true)));
}

function expired(when: string | null, now: Date): boolean {
  if (!when) return false;
  const t = Date.parse(when);
  return Number.isNaN(t) ? false : t < now.getTime();
}

function raiseConnectorFailure(failures: unknown[], result: unknown): void {
  // Everything else is built; a connector that did not become active stops the helper here. Run it
  // again (with a corrected key if the cause is an error) once the phone system is reachable.
  if (failures.length) throw new AccountError("connectors", result, failures[0]);
}

// ---------------------------------------------------------------------- the namespace

/** Create and maintain customers (administrator login). */
export class Accounts {
  private me: Rec | null = null;
  private verticals: Row[] | null = null;
  /** Teams whose groups and rules were read in the current helper call: a live listing is not repeated for them. */
  private readonly readNow = new WeakSet<Team>();
  private lastIndex: Map<string, Person> | null = null;
  private readonly rawConnectors: ReturnType<typeof makeConnectors>;

  private tail: Promise<unknown> = Promise.resolve();

  /**
   * Runs `fn` after every earlier writing helper of this client has finished (lists are read, merged and
   * written back, so two helpers at once would lose each other's lines). A failed helper does not fail the
   * next one. Arguments are checked before a helper gets here, so a bad argument is refused at once.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  constructor(private readonly c: Client) {
    this.rawConnectors = makeConnectors(c.core);
  }

  // ------------------------------------------------------------------ plumbing

  private async requireAdmin(): Promise<Rec> {
    if (this.me === null) this.me = unwrap(await this.c.account.getMe()) ?? {};
    if (this.me!.role === "frontline_user") throw new WrongLoginError(this.me!.role ?? null, "admin");
    return this.me!;
  }

  private run<R>(result: R): Run<R> {
    return new Run(this.c, result);
  }

  /** Throw `exc` as it is when nothing was written yet; otherwise as AccountError. */
  private stop(run: Run<unknown>, exc: unknown): never {
    if (!(exc instanceof IntelligenceCloudError)) throw exc;
    if (exc instanceof AccountError || this.c.core.writes === run.start) throw exc;
    throw new AccountError(run.step, run.result, exc);
  }

  /**
   * The customer to work on. A company id is read live. A Customer object may be stale (a team added or
   * stopped elsewhere): one cheap live read, the company's location list, is compared with the object's
   * teams and Management by id and active state; if anything differs the full layout is read again and the
   * object is updated in place. A Customer that carries a location that is not in its company is refused.
   */
  private async resolve(customer: CustomerArg): Promise<Customer> {
    if (typeof customer === "string" && customer !== "") return this.getCustomer(customer);
    if (!customer || typeof customer !== "object") throw new InvalidRequestError("customer: a Customer or a company id");
    for (const t of this.locationsOf(customer)) this.readNow.delete(t); // a new call: nothing counts as read yet
    let locs: Row[];
    try {
      locs = await all<Row>(this.c.locations.iterCompanyLocations(customer.companyId));
    } catch (exc) {
      if (exc instanceof NotFoundError) throw new InvalidRequestError("This Customer's company is not visible to this login");
      throw exc;
    }
    const known = new Set(locs.map((l) => l.id));
    const active = new Set(locs.filter((l) => l.is_active ?? true).map((l) => l.id));
    const mine = this.locationsOf(customer).map((t) => t.locationId);
    if (mine.some((id) => !known.has(id))) {
      throw new InvalidRequestError("The Customer carries a location that is not in its company: read it again with getCustomer");
    }
    if (mine.length !== active.size || !mine.every((id) => active.has(id))) {
      const fresh = await this.getCustomer(customer.companyId);
      const byId = new Map(this.locationsOf(customer).map((t) => [t.locationId, t] as const));
      const keep = (t: Team): Team => {
        const old = byId.get(t.locationId);
        const kept = old ? Object.assign(old, t) : t;
        this.readNow.add(kept);
        return kept;
      };
      customer.management = fresh.management ? keep(fresh.management) : null;
      customer.teams.splice(0, customer.teams.length, ...fresh.teams.map(keep));
      customer.pending = fresh.pending;
      customer.ssoDomainId = fresh.ssoDomainId;
      customer.ssoTxtRecord = fresh.ssoTxtRecord;
    }
    customer.refreshedAt = new Date();
    return customer;
  }

  /**
   * Group and rule ids of these teams from a live listing made now, never from the object (a company id
   * included: the layout read does not list groups and rules again). A group in `need` that is missing is
   * refused before any write.
   */
  private async live(teams: Team[], need: GroupField[] = []): Promise<void> {
    for (const t of teams) {
      if (!this.readNow.has(t)) {
        const [groups, rules] = await this.readGroupsRules(t.locationId);
        Object.assign(t.groups, groups);
        Object.assign(t.rules, rules);
        this.readNow.add(t);
      }
      const wanted = t.kind === "team" ? need : need.filter((f) => f === "weeklyReports");
      const missing = wanted.filter((f) => t.groups[f] === null).map((f) => TEAM_GROUPS[f]);
      if (missing.length) {
        throw new InvalidRequestError(`${t.name}: group ${missing.join(", ")} is missing; run createCustomer (or addTeam) again to restore the layout`);
      }
    }
  }

  private teamOf(cust: Customer, team: TeamArg): Team {
    if (typeof team === "object" && team !== null) {
      const hit = cust.teams.find((t) => t.locationId === team.locationId);
      if (hit) return hit;
      throw new InvalidRequestError("team is not one of this customer's teams");
    }
    const hit = cust.teams.find((t) => t.locationId === team || t.name === team);
    if (hit) return hit;
    throw new InvalidRequestError(`Unknown team "${String(team)}": use a Team, its location id or its name`);
  }

  private teamsOf(cust: Customer, team?: TeamArg | null): Team[] {
    return team !== undefined && team !== null ? [this.teamOf(cust, team)] : [...cust.teams];
  }

  private locationsOf(cust: Customer): Team[] {
    return [...(cust.management ? [cust.management] : []), ...cust.teams];
  }

  private async verticalId(vertical: string): Promise<string> {
    if (isUuid(vertical)) return vertical;
    if (this.verticals === null) this.verticals = rowsOf(await this.c.locations.listVerticals());
    for (const v of this.verticals) if (vertical === v.key || vertical === v.name) return v.id;
    throw new InvalidRequestError(`Unknown vertical "${vertical}": use an id or key from listVerticals()`);
  }

  /** The local checks only: the type's value is the platform's to judge (any type is passed through, no list read first). */
  private async checkConnector(cs: ConnectorSpec | null | undefined, required = false): Promise<void> {
    checkConnectorLocal(cs, required);
  }

  // ------------------------------------------------------------------ reading the layout

  /**
   * Read the customer's layout back: Management, teams, groups, rules, connectors and what is
   * pending. A layout this SDK does not recognise (for example one built with 0.1.x) is returned with
   * what is missing listed in `pending`.
   */
  async getCustomer(companyId: string): Promise<Customer> {
    checkCustomerRef(companyId);
    await this.requireAdmin();
    const c = this.c;
    const company = unwrap(await c.companies.getCompany(companyId)) ?? {};
    const name: string = company.company_name ?? "";
    const mgmtName = name + MANAGEMENT_SUFFIX;
    const locs = (await all<Row>(c.locations.iterCompanyLocations(companyId))).filter((x) => x.is_active ?? true);
    const key = (x: Row): [string, string] => [x.created_at ?? "", x.location_name ?? ""];
    locs.sort((a, b) => {
      const [a1, a2] = key(a);
      const [b1, b2] = key(b);
      return a1 < b1 ? -1 : a1 > b1 ? 1 : a2 < b2 ? -1 : a2 > b2 ? 1 : 0;
    });
    const cust: Customer = { companyId, management: null, teams: [], pending: [], ssoDomainId: null, ssoTxtRecord: null, created: [], existing: [], refreshedAt: null };
    for (const loc of locs) {
      const kind = loc.location_name === mgmtName ? "management" : "team";
      const team = await this.readTeam(loc.id, loc.location_name ?? "", kind);
      if (kind === "management" && cust.management === null) cust.management = team;
      else cust.teams.push(team);
    }
    cust.pending = this.pendingOf(cust);
    cust.refreshedAt = new Date();
    for (const dom of rowsOf(await c.sso.listCompanyDomains(companyId))) {
      cust.ssoDomainId = dom.id ?? null;
      const ver = dom.verification ?? {};
      cust.ssoTxtRecord = { name: ver.name, value: ver.value };
      break;
    }
    return cust;
  }

  private async readTeam(locationId: string, name: string, kind: "team" | "management"): Promise<Team> {
    const team = newTeam(locationId, name, kind);
    const [groups, rules] = await this.readGroupsRules(locationId);
    Object.assign(team.groups, groups);
    Object.assign(team.rules, rules);
    await this.readConnector(team);
    this.readNow.add(team);
    return team;
  }

  private async readGroupsRules(locationId: string): Promise<[Team["groups"], Team["rules"]]> {
    const c = this.c;
    const probe = newTeam(locationId, "", "team");
    const byName = new Map<string, string>();
    for (const g of await all<Row>(c.groups.iterUserGroups(locationId))) byName.set(g.group_name, g.id);
    for (const f of GROUP_FIELDS) probe.groups[f] = byName.get(TEAM_GROUPS[f]) ?? null;
    const rules = new Map<string, string>();
    for (const r of await all<Row>(c.firstAlert.iterAlertRules(locationId))) rules.set(r.name, r.id);
    for (const key of RULE_FIELDS) probe.rules[key] = rules.get(RULES[key].name) ?? null;
    return [probe.groups, probe.rules];
  }

  private async readConnector(team: Team): Promise<void> {
    const conns = (await all<Row>(this.c.connectors.iterLocationConnectors(team.locationId))).sort((a, b) => rank(a.status) - rank(b.status));
    if (conns.length && conns[0]!.status !== "inactive") {
      team.connectorId = conns[0]!.id;
      team.connectorStatus = conns[0]!.status ?? null;
      team.connectorStateReason = conns[0]!.state_reason ?? null;
    }
  }

  private pendingOf(cust: Customer): string[] {
    const out: string[] = [];
    for (const key of PHRASE_ALERTS) if (cust.teams.some((t) => t.rules[key] === null)) out.push(key);
    if (cust.management === null) {
      out.push("management location");
    } else {
      if (cust.management.groups.weeklyReports === null) out.push(`${cust.management.name}: group ${TEAM_GROUPS.weeklyReports}`);
      if (RULE_FIELDS.some((k) => cust.management!.rules[k])) out.push(`${cust.management.name}: has alert rules (Management has none)`);
    }
    if (!cust.teams.length) out.push("team");
    for (const t of cust.teams) {
      for (const f of GROUP_FIELDS) if (t.groups[f] === null) out.push(`${t.name}: group ${TEAM_GROUPS[f]}`);
      if (t.rules.lowSentiment === null) out.push(`${t.name}: rule ${RULES.lowSentiment.name}`);
    }
    return out;
  }

  // ------------------------------------------------------------------ create

  /**
   * Create the customer, or finish one an earlier run started.
   *
   * The company with all three products; the SSO domain claim (if `ssoDomain`); the first team and
   * `<Company> - Management`; the connector at each (if given); five groups on the team and the
   * weekly reports group at Management; the Low Sentiment rule, plus Customer Threat and Upset
   * Customer when their phrases are given, all switched off; Insights Hub with "monitor all numbers"
   * off. Alerts without phrases are listed in `Customer.pending` and follow with `setAlerts`. Store
   * `companyId` and pass it on later runs: a company is never adopted by its name alone.
   */
  async createCustomer(spec: CustomerSpec): Promise<Customer> {
    const c = this.c;
    if (!spec || typeof spec !== "object") throw new InvalidRequestError("spec must be a CustomerSpec");
    str(spec.companyName, "companyName");
    checkPerson(spec.admin);
    str(spec.admin.phoneNumber, "admin.phoneNumber");
    checkTeamSpec(spec.team);
    const alerts = checkAlerts(spec.alerts);
    checkConnectorLocal(spec.connector);
    for (const f of ["resellerId", "companyCode", "companyId", "ssoDomain"] as const) str(spec[f], f, false);
    bool(spec.mfaOff, "mfaOff");
    if (spec.mfaOff) {
      if (c.core.authMethod === "api_key") {
        throw new ApiKeyNotAllowedError(403, "API_KEY_NOT_ALLOWED", "Switching sign-in codes off is not available with an API key.", { operationId: "updateCompany", operation: "PATCH /companies/{companyId}" });
      }
      warnMfaOffDeprecated(c.core.quietDeprecations);
    }
    bool(spec.reactivate, "reactivate");
    const mgmtName = spec.companyName + MANAGEMENT_SUFFIX;
    if (spec.team.name === mgmtName) throw new InvalidRequestError(`"${mgmtName}" is the Management location; name the team differently`);
    return this.exclusive(async () => {
    const me = await this.requireAdmin();
    await this.checkConnector(spec.connector);
    const resellerId = spec.resellerId || me.reseller_id;
    if (!resellerId) throw new InvalidRequestError("resellerId is required (this login has none)");
    await this.verticalId(spec.team.vertical); // unknown verticals are refused before any write

    const result: Customer = { companyId: "", management: null, teams: [], pending: [], ssoDomainId: null, ssoTxtRecord: null, created: [], existing: [], refreshedAt: null };
    const failures: unknown[] = [];
    const run = this.run(result);
    try {
      run.step = "company";
      let company: Rec | null = await this.findCompany(resellerId, spec);
      if (company === null) {
        const body: Rec = {
          company_name: spec.companyName,
          primary_admin_contact_name: `${spec.admin.firstName} ${spec.admin.lastName}`.trim(),
          primary_admin_contact_email: spec.admin.email,
          primary_admin_contact_phone: spec.admin.phoneNumber,
          enabled_products: [...PRODUCT_KEYS],
        };
        if (spec.companyCode) body.company_code = spec.companyCode;
        company = unwrap(await c.companies.createCompany(resellerId, body as any));
        result.created.push("company");
      } else {
        result.existing.push("company");
        if (!(company.is_active ?? true)) {
          if (!spec.reactivate) {
            throw new InvalidRequestError(`Company "${spec.companyName}" exists but is inactive (set reactivate: true to reactivate it)`);
          }
          await c.companies.reactivateCompany(company.id);
        }
      }
      const companyId = (result.companyId = company!.id);

      run.step = "mfa";
      if (spec.mfaOff) {
        const current = unwrap(await c.companies.getCompany(companyId)) ?? {};
        if (current.mfa_enforced) {
          await c.companies.updateCompany(companyId, { mfa_enforced: false } as any);
          if ((unwrap(await c.companies.getCompany(companyId)) ?? {}).mfa_enforced) {
            const text = "MFA is still on for the company after the update";
            throw new ApiError(200, null, text, {});
          }
        }
      }

      run.step = "sso";
      if (spec.ssoDomain) await this.ensureDomain(companyId, spec.ssoDomain, result);

      run.step = "products";
      const current = unwrap(await c.companies.getCompany(companyId)) ?? {};
      const have: string[] = current.enabled_products ?? [];
      if (!PRODUCT_KEYS.every((k) => have.includes(k))) await c.companies.addProducts(companyId, [...PRODUCT_KEYS]);

      run.step = "locations";
      const team = await this.ensureLocation(companyId, spec.team.name, spec.team, "team", !!spec.reactivate, result);
      const mgmt = await this.ensureLocation(companyId, mgmtName, spec.team, "management", !!spec.reactivate, result);
      result.teams = [team];
      result.management = mgmt;

      run.step = "connectors";
      if (spec.connector) {
        for (const t of [team, mgmt]) {
          const failure = await this.ensureConnector(t, spec.connector, result);
          if (failure) failures.push(failure);
        }
      } else {
        await this.readConnector(team);
        await this.readConnector(mgmt);
      }

      run.step = "groups";
      await this.ensureGroups(team, result);
      await this.ensureGroups(mgmt, result);

      run.step = "rules";
      await this.ensureRules(team, this.settingsFrom(alerts), result);

      run.step = "insights_hub";
      await this.ensureInsightsHub(team);
      await this.monitorAllOff(mgmt.locationId);
      result.pending = this.pendingOf(result);
      result.refreshedAt = new Date();
    } catch (exc) {
      this.stop(run, exc);
    }
    raiseConnectorFailure(failures, result);
    return result;
    });
  }

  /**
   * `spec.companyId`, or the one company with this exact name whose primary contact email is
   * `spec.admin.email`. Throws ConflictError, before any write, when the name is taken by another.
   */
  private async findCompany(resellerId: string, spec: CustomerSpec): Promise<Rec | null> {
    const c = this.c;
    if (spec.companyId) return unwrap(await c.companies.getCompany(spec.companyId));
    const sameName = await c.companies.findCompanies(resellerId, spec.companyName);
    if (!sameName.length) return null;
    const want = (spec.admin.email ?? "").trim().toLowerCase();
    const matches: Rec[] = [];
    for (const row of sameName) {
      const detail = unwrap(await c.companies.getCompany(row.id!)) ?? {};
      if (String(detail.primary_admin_contact_email ?? "").trim().toLowerCase() === want) matches.push(detail);
    }
    if (matches.length === 1) return matches[0]!;
    const text =
      `A company named "${spec.companyName}" already exists with a different primary contact. ` +
      "Pass companyId to use an existing company, or choose a different company name.";
    throw new ConflictError(409, COMPANY_NAME_CONFLICT, text, {});
  }

  private async ensureDomain(companyId: string, domain: string, result: Customer): Promise<void> {
    const want = domain.trim().toLowerCase();
    let dom: Rec | undefined = rowsOf(await this.c.sso.listCompanyDomains(companyId)).find((d) => String(d.domain ?? "").trim().toLowerCase() === want);
    if (dom === undefined) {
      dom = unwrap(await this.c.sso.claimCompanyDomain(companyId, { domain } as any)) ?? {};
      result.created.push("sso_domain");
    } else {
      result.existing.push("sso_domain");
    }
    result.ssoDomainId = dom!.id ?? null;
    const ver = dom!.verification ?? {};
    result.ssoTxtRecord = { name: ver.name, value: ver.value };
  }

  private async ensureLocation(companyId: string, name: string, spec: TeamSpec, kind: "team" | "management", reactivate: boolean, result: Customer): Promise<Team> {
    const c = this.c;
    let loc: Rec | null = await c.locations.findLocation(companyId, name);
    if (loc === null) {
      loc = unwrap(
        await c.locations.createLocation(companyId, {
          location_name: name,
          street: spec.street,
          city: spec.city,
          state: spec.state,
          country: spec.country,
          zipcode: spec.zipcode,
          vertical_id: await this.verticalId(spec.vertical),
          enabled_products: [...PRODUCT_KEYS],
        } as any),
      );
      result.created.push(`location:${name}`);
    } else {
      result.existing.push(`location:${name}`);
      if (!(loc.is_active ?? true)) {
        if (!reactivate) throw new InvalidRequestError(`Location "${name}" exists but is inactive (set reactivate: true to reactivate it)`);
        await c.locations.reactivateLocation(companyId, loc.id);
      }
      const have: string[] = loc.enabled_products ?? [];
      if (!PRODUCT_KEYS.every((k) => have.includes(k))) await c.locations.addProducts(companyId, loc.id, [...PRODUCT_KEYS]);
    }
    return newTeam(loc!.id, name, kind);
  }

  private async ensureGroups(team: Team, result: Customer): Promise<void> {
    const fields: GroupField[] = team.kind === "team" ? GROUP_FIELDS : ["weeklyReports"];
    const existing = new Map<string, string>();
    for (const g of await all<Row>(this.c.groups.iterUserGroups(team.locationId))) existing.set(g.group_name, g.id);
    for (const f of fields) {
      const gname = TEAM_GROUPS[f];
      let gid = existing.get(gname);
      if (gid === undefined) {
        gid = unwrap(await this.c.groups.createUserGroup(team.locationId, { group_name: gname } as any)).id as string;
        result.created.push(`group:${team.name}:${gname}`);
      } else {
        result.existing.push(`group:${team.name}:${gname}`);
      }
      team.groups[f] = gid;
    }
  }

  private settingsFrom(alerts: AlertSettings | null | undefined): Settings {
    const out = {} as Settings;
    for (const key of RULE_FIELDS) {
      const s = alerts ? alerts[key] : null;
      out[key] = s ? [cleanPhrases(s.phrases), s.sentimentBelow ?? null] : [null, null];
    }
    return out;
  }

  /**
   * Create missing rules (switched off) and apply the given phrases and levels to existing ones.
   * Returns the ids of the rules created or changed.
   */
  private async ensureRules(team: Team, settings: Settings, result: Customer | null): Promise<string[]> {
    const fa = this.c.firstAlert;
    const changed: string[] = [];
    const found = new Map<string, Row>();
    for (const r of await all<Row>(fa.iterAlertRules(team.locationId))) found.set(r.name, r);
    for (const key of RULE_FIELDS) {
      const d = RULES[key];
      const [phrases, level] = settings[key] ?? [null, null];
      const groupId = team.groups[d.group];
      const row = found.get(d.name);
      if (row === undefined) {
        if (d.hasPhrases && !phrases?.length) {
          team.rules[key] = null;
          continue; // pending until its phrases arrive
        }
        if (!groupId) throw new InvalidRequestError(`${team.name}: group ${TEAM_GROUPS[d.group]} is missing`);
        const rule = unwrap(await fa.createAlertRule(team.locationId, ruleBody(key, groupId, phrases, level) as any));
        team.rules[key] = rule.id;
        changed.push(rule.id);
        result?.created.push(`rule:${team.name}:${d.name}`);
        continue;
      }
      result?.existing.push(`rule:${team.name}:${d.name}`);
      const rule = unwrap(await fa.getAlertRule(team.locationId, row.id)) ?? {};
      team.rules[key] = rule.id ?? row.id;
      const haveGroups = new Set((rule.groups ?? []).map((g: Rec) => g.id));
      if (groupId && !haveGroups.has(groupId)) await fa.addRuleGroups(team.locationId, row.id, [groupId]);
      const [curPhrases, curLevel] = ruleSettings(rule);
      const newPhrases = phrases ?? curPhrases;
      const newLevel = level ?? (curLevel ?? d.defaultLevel);
      if (d.hasPhrases && !newPhrases?.length) continue; // a phrase rule read back without phrases: leave it for a person to check
      const want = triggers(key, newPhrases, newLevel);
      if (!deepEqual(normTriggers(rule), want)) {
        await fa.updateAlertRule(team.locationId, row.id, { triggers: want } as any);
        if (!changed.includes(row.id)) changed.push(row.id);
      }
    }
    return changed;
  }

  private async ensureInsightsHub(team: Team): Promise<void> {
    const ih = this.c.insightsHub;
    const setup = unwrap(await ih.getInsightsHubSetup(team.locationId)) ?? {};
    const access: string[] = setup.group_access ?? [];
    const gid = team.groups.insightsHubAccess;
    if (gid && !access.includes(gid)) {
      if (!access.length && !(setup.connector_mappings ?? []).length) {
        await ih.saveInsightsHubSetup(team.locationId, { connector_mappings: [], group_access: [gid] } as any);
      } else {
        await ih.updateInsightsHubSetup(team.locationId, { group_access: uniq([...access, gid]) } as any);
      }
    }
    await this.monitorAllOff(team.locationId);
  }

  private async monitorAllOff(locationId: string): Promise<void> {
    const cfg = unwrap(await this.c.insightsHub.getInsightsHubConfig(locationId)) ?? {};
    if (cfg.monitor_all_numbers) await this.c.insightsHub.updateInsightsHubConfig(locationId, { monitor_all_numbers: false } as any);
  }

  // ------------------------------------------------------------------ connectors

  /**
   * The location's connector of this type for the same phone-system domain (best status first),
   * else one of this type with this name.
   */
  private async findConnector(locationId: string, cs: ConnectorSpec, name: string): Promise<Rec | null> {
    const conns = this.c.connectors;
    const rows = (await all<Row>(conns.iterLocationConnectors(locationId))).sort((a, b) => rank(a.status) - rank(b.status));
    const wantDomain = String((cs.config as Rec).domain ?? "").trim().toLowerCase();
    let byName: Rec | null = null;
    for (const row of rows) {
      if (row.type && row.type !== cs.type) continue;
      const detail = unwrap(await conns.getConnector(locationId, row.id)) ?? {};
      const haveDomain = String((detail.config ?? {}).domain ?? "").trim().toLowerCase();
      if (wantDomain && haveDomain === wantDomain) return detail;
      if (byName === null && detail.name === name) byName = detail;
    }
    return byName;
  }

  private static unchanged(found: Rec, name: string, config: Rec): boolean {
    const have = found.config ?? {};
    return (
      found.name === name &&
      Object.entries(config).every(([k, v]) => !(k in have) || isSecretName(k) || deepEqual(have[k], v))
    );
  }

  /**
   * Find, repair or create the team's connector and record its status on the team. Returns the
   * ConnectorError or ConnectorTimeoutError when it did not become active (the caller throws it at
   * the end, once everything else is built), else null.
   */
  private async ensureConnector(team: Team, cs: ConnectorSpec, result: Customer | null): Promise<Error | null> {
    const name = cs.name || `${team.name} phone system`;
    const conns = this.c.connectors;
    const config = plainConfig<Rec>(cs.config);
    const found = await this.findConnector(team.locationId, cs, name);
    const label = `connector:${team.name}`;
    if (found !== null) {
      const unchanged = Accounts.unchanged(found, name, config);
      if ((RUNNING as readonly string[]).includes(found.status) && unchanged) {
        result?.existing.push(label);
        this.setConn(team, found);
        return null;
      }
      if (found.status === "connecting" && unchanged) {
        // Found still settling (an earlier run stopped at "connectors"): check it again, and restart it once
        // if it does not settle in time.
        result?.existing.push(label);
        try {
          let settled: Rec;
          try {
            settled = await conns.waitForStatus(team.locationId, found.id, [...RUNNING, "error"], { timeout: cs.timeout, raiseOnError: false });
          } catch (exc) {
            if (!(exc instanceof ConnectorTimeoutError)) throw exc;
            settled = { status: "connecting" };
          }
          if (!(RUNNING as readonly string[]).includes(settled.status)) {
            await conns.deactivateConnector(team.locationId, found.id, { timeout: cs.timeout });
            settled = unwrap(await conns.reactivateConnector(team.locationId, found.id, { timeout: cs.timeout })) ?? {};
          }
          this.setConn(team, settled);
          return null;
        } catch (exc) {
          if (exc instanceof ConnectorError || exc instanceof ConnectorTimeoutError) {
            this.setConn(team, exc.connector ?? {});
            return exc;
          }
          throw exc;
        }
      }
    }
    let conn: Rec;
    try {
      if (found !== null) {
        // In error, stopped or changed: apply the settings (and key) given now, then restart.
        if (result) result.existing.push(label, label + ":updated");
        await this.rawConnectors.updateConnector(team.locationId, found.id, { name, config } as any);
        if (found.status === "inactive") {
          conn = unwrap(await conns.reactivateConnector(team.locationId, found.id, { timeout: cs.timeout }));
        } else {
          conn = await conns.waitForStatus(team.locationId, found.id, [...RUNNING, "error"], { timeout: cs.timeout, raiseOnError: false });
          if (conn.status === "error") {
            await conns.deactivateConnector(team.locationId, found.id, { timeout: cs.timeout });
            conn = unwrap(await conns.reactivateConnector(team.locationId, found.id, { timeout: cs.timeout }));
          }
        }
      } else {
        result?.created.push(label);
        conn = unwrap(await conns.createConnector(team.locationId, { name, type: cs.type, config } as any, { timeout: cs.timeout }));
      }
    } catch (exc) {
      if (exc instanceof ConnectorError || exc instanceof ConnectorTimeoutError) {
        this.setConn(team, exc.connector ?? {}); // recorded on the team; user lines need it running
        return exc;
      }
      throw exc;
    }
    this.setConn(team, conn);
    if (conn.status === "error") return new ConnectorError(conn);
    return null;
  }

  private setConn(team: Team, conn: Rec): void {
    team.connectorId = conn.id ?? null;
    team.connectorStatus = conn.status ?? null;
    team.connectorStateReason = conn.state_reason ?? null;
  }

  // ------------------------------------------------------------------ teams and alerts

  /**
   * Add a further team: its location, connector (required; give the key in full each time), groups,
   * rules (copying the phrases and levels of the first team's rules, except where `alerts` sets them)
   * and Insights Hub setup. The rules are created switched off.
   */
  async addTeam(
    customer: CustomerArg,
    team: TeamSpec,
    connector: ConnectorSpec,
    options: { alerts?: AlertSettings | null; reactivate?: boolean } = {},
  ): Promise<Team> {
    checkCustomerRef(customer);
    checkTeamSpec(team);
    checkConnectorLocal(connector, true);
    const alerts = checkAlerts(options?.alerts);
    bool(options?.reactivate, "reactivate");
    return this.exclusive(async () => {
    await this.requireAdmin();
    await this.checkConnector(connector, true);
    const cust = await this.resolve(customer);
    if (cust.management !== null && team.name === cust.management.name) {
      throw new InvalidRequestError("That name is the Management location; name the team differently");
    }
    await this.verticalId(team.vertical);
    const settings = this.settingsFrom(alerts);
    const first = cust.teams.find((t) => t.name !== team.name);
    if (first !== undefined) await this.live([first]);
    const made = newTeam("", team.name);
    let failure: Error | null = null;
    const run = this.run(made);
    try {
      run.step = "copy_alerts";
      if (first !== undefined) {
        for (const key of RULE_FIELDS) {
          const d = RULES[key];
          const rid = first.rules[key];
          if (rid === null) continue;
          const [phr, lvl] = ruleSettings(unwrap(await this.c.firstAlert.getAlertRule(first.locationId, rid)) ?? {});
          const [givenPhr, givenLvl] = settings[key];
          settings[key] = [givenPhr !== null ? givenPhr : d.hasPhrases ? phr : null, givenLvl !== null ? givenLvl : lvl];
        }
      }
      run.step = "location";
      const loc = await this.ensureLocation(cust.companyId, team.name, team, "team", !!options?.reactivate, cust);
      made.locationId = loc.locationId;
      run.step = "connector";
      failure = await this.ensureConnector(made, connector, cust);
      run.step = "groups";
      await this.ensureGroups(made, cust);
      run.step = "rules";
      await this.ensureRules(made, settings, cust);
      run.step = "insights_hub";
      await this.ensureInsightsHub(made);
      const existing = cust.teams.findIndex((t) => t.locationId === made.locationId);
      if (existing < 0) cust.teams.push(made);
      else cust.teams[existing] = made;
      cust.pending = this.pendingOf(cust);
    } catch (exc) {
      this.stop(run, exc);
    }
    raiseConnectorFailure(failure ? [failure] : [], made);
    return made;
    });
  }

  /**
   * Create or update the three rules' phrases and sentiment levels on one team or on every team.
   * Anything left out is kept. Existing rules keep their on or off state; a rule created here (one
   * that was pending its phrases) starts switched off: `activateAlerts` switches it on. Returns the
   * ids of the rules created or changed.
   */
  async setAlerts(customer: CustomerArg, alerts: AlertSettings, options: { team?: TeamArg | null } = {}): Promise<string[]> {
    checkCustomerRef(customer);
    checkTeamRef(options?.team, false);
    if (alerts === null || alerts === undefined) throw new InvalidRequestError("alerts is required");
    const checked = checkAlerts(alerts)!;
    if (RULE_FIELDS.every((k) => checked[k] === null || checked[k] === undefined)) {
      throw new InvalidRequestError("alerts sets nothing: give at least one AlertSetting");
    }
    if (isCustomerObject(customer) && options?.team !== undefined && options.team !== null) this.teamOf(customer, options.team);
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const teams = this.teamsOf(cust, options?.team);
    await this.live(teams, ALERT_GROUPS);
    const settings = this.settingsFrom(checked);
    const changed: string[] = [];
    const run = this.run(changed);
    try {
      for (const t of teams) {
        run.step = `rules:${t.name}`;
        changed.push(...(await this.ensureRules(t, settings, null)));
      }
      cust.pending = this.pendingOf(cust);
    } catch (exc) {
      this.stop(run, exc);
    }
    return changed;
    });
  }

  /**
   * Attach a phone system to a customer created without one: the named team, or the first team and
   * Management. Refuses (InvalidRequestError, before any write) where an active connector exists.
   * Returns the teams it attached.
   */
  async setConnector(customer: CustomerArg, connector: ConnectorSpec, options: { team?: TeamArg | null } = {}): Promise<Team[]> {
    checkCustomerRef(customer);
    checkTeamRef(options?.team, false);
    checkConnectorLocal(connector, true);
    if (isCustomerObject(customer) && options?.team !== undefined && options.team !== null) this.teamOf(customer, options.team);
    return this.exclusive(async () => {
    await this.requireAdmin();
    await this.checkConnector(connector, true);
    const cust = await this.resolve(customer);
    let targets: Team[];
    if (options?.team !== undefined && options.team !== null) {
      targets = [this.teamOf(cust, options.team)];
    } else {
      if (!cust.teams.length) throw new InvalidRequestError("This customer has no team");
      targets = [cust.teams[0]!, ...(cust.management ? [cust.management] : [])];
    }
    const todo: Team[] = [];
    for (const t of targets) {
      const name = connector.name || `${t.name} phone system`;
      const found = await this.findConnector(t.locationId, connector, name);
      const active = (await all<Row>(this.c.connectors.iterLocationConnectors(t.locationId))).filter((x) => (RUNNING as readonly string[]).includes(x.status));
      const same = found !== null && (RUNNING as readonly string[]).includes(found.status) && Object.entries(plainConfig<Rec>(connector.config)).every(
        ([k, v]) => !(k in (found.config ?? {})) || isSecretName(k) || deepEqual(found.config[k], v),
      );
      if (active.length && !same) throw new InvalidRequestError(`${t.name} already has an active connector`);
      if (same) {
        this.setConn(t, found!); // already attached: nothing to do
        continue;
      }
      todo.push(t);
    }
    const run = this.run(targets);
    const failures: unknown[] = [];
    try {
      for (const t of todo) {
        run.step = `connector:${t.name}`;
        const failure = await this.ensureConnector(t, connector, cust);
        if (failure) failures.push(failure);
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    raiseConnectorFailure(failures, targets);
    return targets;
    });
  }

  /**
   * Switch the rules on for every team. A team does not need a manager: its alerts then show in the app
   * only, and the team is listed under `noManager` with the alert groups that have none.
   */
  async activateAlerts(customer: CustomerArg, options: { team?: TeamArg | null } = {}): Promise<ActivateResult> {
    checkCustomerRef(customer);
    checkTeamRef(options?.team, false);
    if (isCustomerObject(customer) && options?.team !== undefined && options.team !== null) this.teamOf(customer, options.team);
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const out: ActivateResult = { switchedOn: [], noManager: [] };
    const people = await this.index(cust);
    const managers = new Set([...people.values()].filter((p) => p.license === "base_manager").map((p) => p.id));
    const run = this.run(out);
    try {
      const wanted = this.teamsOf(cust, options?.team);
      await this.live(wanted);
      for (const t of wanted) {
        run.step = `activate:${t.name}`;
        const missing: string[] = [];
        for (const f of ALERT_GROUPS) {
          const gid = t.groups[f];
          let members = new Set<string>();
          if (gid) {
            const grp = unwrap(await this.c.groups.getUserGroup(t.locationId, gid)) ?? {};
            members = new Set((grp.members ?? []).map((m: Rec) => m.id));
          }
          if (![...members].some((m) => managers.has(m))) missing.push(TEAM_GROUPS[f]);
        }
        if (missing.length) out.noManager.push({ locationId: t.locationId, team: t.name, missing });
        for (const key of RULE_FIELDS) {
          const rid = t.rules[key];
          if (!rid) continue;
          const rule = unwrap(await this.c.firstAlert.getAlertRule(t.locationId, rid)) ?? {};
          if (!rule.enabled) {
            await this.c.firstAlert.updateAlertRule(t.locationId, rid, { enabled: true } as any);
            out.switchedOn.push(rid);
          }
        }
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    return out;
    });
  }

  // ------------------------------------------------------------------ people: reading

  /** Everyone at the customer's locations, with products and groups per location, lines and license. */
  private async index(cust: Customer, includeInactive = false): Promise<Map<string, Person>> {
    const c = this.c;
    let people = new Map<string, Person>();
    for (const t of this.locationsOf(cust)) {
      for (const r of await all<Row>(c.users.iterLocationUsers(t.locationId))) {
        let p = people.get(r.id);
        if (p === undefined) {
          p = new Person(r.id, r.email ?? "", r.status ?? null);
          people.set(r.id, p);
        }
        p.locs.set(t.locationId, { products: new Set(r.enabled_products ?? []), groups: new Set(r.groups ?? []) });
      }
    }
    for (const u of await all<Row>(c.users.iterCompanyUsers(cust.companyId))) {
      const p = people.get(u.id);
      if (p !== undefined) {
        p.department = u.department ?? null;
        p.status = u.status ?? p.status;
        p.invitedAt = u.invited_at ?? null;
        p.inviteExpiresAt = u.invite_expires_at ?? null;
      }
    }
    if (!includeInactive) people = new Map([...people].filter(([, v]) => v.active));
    for (const p of people.values()) {
      if (p.active) p.mappings = unwrapMappings(await c.users.getUserNumberMappings(cust.companyId, p.id));
      this.classify(cust, p);
    }
    this.lastIndex = people; // what the latest read saw (for Member.teams)
    return people;
  }

  /** All of the person's teams as the latest read saw them. */
  private currentTeams(uid: string, fallback: string[]): string[] {
    const p = this.lastIndex?.get(uid);
    return p ? [...p.teams] : fallback;
  }

  private classify(cust: Customer, p: Person): void {
    const teamIds = cust.teams.map((t) => t.locationId);
    const mgmt = cust.management ? cust.management.locationId : null;
    const alertNames = new Set(ALERT_GROUPS.map((f) => TEAM_GROUPS[f]));
    p.teams = teamIds.filter((lid) => p.locs.has(lid));
    if (isIntegration({ department: p.department })) {
      p.license = "integration";
      return;
    }
    const allThree = [...p.locs.values()].some((v) => PRODUCT_KEYS.every((k) => v.products.has(k)));
    const inAlertGroups = p.teams.some((lid) => [...p.locs.get(lid)!.groups].some((g) => alertNames.has(g)));
    if (allThree && mgmt !== null && p.locs.has(mgmt) && inAlertGroups) {
      p.license = "base_manager";
      return;
    }
    const conn = new Map(cust.teams.map((t) => [t.locationId, t.connectorId] as const));
    const ownLine = p.teams.some((lid) => conn.get(lid) && p.numbers(conn.get(lid)).length > 0);
    // After Call, and First Alert for the alerts assigned to them: in no alert group, so they see no
    // others. After Call alone is a Base User too (set up before 0.5.1).
    const productsOk = p.teams.length > 0 && p.teams.every((lid) => {
      const prods = p.locs.get(lid)!.products;
      return prods.has(AFTER_CALL) && (prods.size === 1 || (prods.size === 2 && prods.has(FIRST_ALERT) && !inAlertGroups));
    });
    if (productsOk && ownLine && !(mgmt !== null && p.locs.has(mgmt))) {
      p.license = "base_user";
      return;
    }
    p.license = "other";
  }

  private member(p: Person): Member {
    return newMember(p.id, p.email, p.license, [...p.teams], p.numbers());
  }

  private async person(cust: Customer, userId: string, includeInactive = false): Promise<[Person, Map<string, Person>]> {
    const people = await this.index(cust, includeInactive);
    const p = people.get(userId);
    if (p === undefined) throw new InvalidRequestError(`User ${userId} is not at any of this customer's locations`);
    return [p, people];
  }

  /** People who hold a team's lines: its Base Managers and integration users. */
  private holders(team: Team, people: Map<string, Person>, exclude: Iterable<string> = []): Person[] {
    const skip = new Set(exclude);
    return [...people.values()].filter(
      (p) => p.active && !skip.has(p.id) && p.teams.includes(team.locationId) && (p.license === "base_manager" || p.license === "integration"),
    );
  }

  /**
   * The team line this person owns: anyone active on the team, not a Base Manager or integration user,
   * with After Call on there and exactly one number on its connector. A Base User normally; also
   * someone read back as "other" (for example added to an alert group in the app), whose line is
   * never taken away.
   */
  private ownedLine(p: Person, team: Team): string | null {
    if (
      !p.active ||
      p.license === "base_manager" ||
      p.license === "integration" ||
      !team.connectorId ||
      !p.teams.includes(team.locationId) ||
      !p.locs.get(team.locationId)!.products.has(AFTER_CALL)
    ) {
      return null;
    }
    const nums = p.numbers(team.connectorId);
    return nums.length === 1 ? nums[0]! : null;
  }

  /** user id -> the team line they own. */
  private owners(team: Team, people: Map<string, Person>, exclude: Iterable<string> = []): Map<string, string> {
    const skip = new Set(exclude);
    const out = new Map<string, string>();
    for (const p of people.values()) {
      if (skip.has(p.id)) continue;
      const l = this.ownedLine(p, team);
      if (l !== null) out.set(p.id, l);
    }
    return out;
  }

  /** A team's lines: the line of every person who owns one there. */
  private teamLines(team: Team, people: Map<string, Person>, exclude: Iterable<string> = []): string[] {
    return uniq(this.owners(team, people, exclude).values());
  }

  /**
   * Refuse, before any write, to give an existing person a different license through an add helper:
   * that would take away lines they hold. `changeLicense` converts Base Users and Base Managers. A
   * person read back as "other" (for example one an earlier run of this helper left part-way) is
   * accepted when the helper cannot take anything away from them.
   */
  private async checkExisting(cust: Customer, email: string, target: License): Promise<void> {
    const found = await this.c.users.findUserByEmail(cust.companyId, email);
    if (found === null || !found.id) return;
    const p = (await this.index(cust, true)).get(found.id);
    if (p === undefined || !p.active || p.license === target) return;
    const mgmt = cust.management ? cust.management.locationId : null;
    if (p.license === "other") {
      const nums = uniq(p.numbers());
      if (target === "base_user" && nums.length <= 1 && !(mgmt !== null && p.locs.has(mgmt))) return;
      if (target === "base_manager" && (!nums.length || (mgmt !== null && p.locs.has(mgmt)))) return;
      if (target === "integration" && !nums.length) return;
    }
    const hint =
      (target === "base_user" || target === "base_manager") && (p.license === "base_user" || p.license === "base_manager")
        ? "use changeLicense"
        : "remove them first, or use another person";
    throw new InvalidRequestError(`${email} is already set up as "${p.license}", not "${target}": ${hint}`);
  }

  /** Notes for the teams whose alert groups this person leaves with no Base Manager in them. */
  private emptiedGroups(cust: Customer, people: Map<string, Person>, uid: string, teamIds: Iterable<string>): string[] {
    const notes: string[] = [];
    const p = people.get(uid);
    const wanted = new Set(teamIds);
    for (const t of cust.teams) {
      if (p === undefined || !wanted.has(t.locationId) || !p.locs.has(t.locationId)) continue;
      const empty: string[] = [];
      for (const f of ALERT_GROUPS) {
        const name = TEAM_GROUPS[f];
        if (!p.locs.get(t.locationId)!.groups.has(name)) continue;
        const another = [...people.values()].some(
          (q) => q.id !== uid && q.active && q.license === "base_manager" && q.locs.has(t.locationId) && q.locs.get(t.locationId)!.groups.has(name),
        );
        if (!another) empty.push(name);
      }
      if (empty.length) notes.push(`${t.name} has no Base Manager left in ${empty.join(", ")}; its alerts were not changed.`);
    }
    return notes;
  }

  /**
   * Everyone active at the customer's locations, with license, teams and lines.
   *
   * `license`: "base_user", "base_manager", "integration" or "other". A Base User has After Call and
   * First Alert on (or After Call alone), is in no alert group and has their own line mapped; a Base Manager has all three products, is on Management and is in the alert
   * groups of at least one team; an integration user is tagged as one; anyone else is "other", listed
   * so it can be corrected.
   */
  async listMembers(customer: CustomerArg, options: { license?: License | null; team?: TeamArg | null } = {}): Promise<Member[]> {
    checkCustomerRef(customer);
    checkTeamRef(options?.team, false);
    const license = options?.license ?? null;
    if (license !== null && !LICENSES.includes(license)) throw new InvalidRequestError(`license: one of ${JSON.stringify(LICENSES)}`);
    if (isCustomerObject(customer) && options?.team !== undefined && options.team !== null) this.teamOf(customer, options.team);
    await this.requireAdmin();
    return this.membersOf(await this.resolve(customer), license, options?.team);
  }

  private async membersOf(cust: Customer, license: License | null, team?: TeamArg | null): Promise<Member[]> {
    const lid = team !== undefined && team !== null ? this.teamOf(cust, team).locationId : null;
    const out: Member[] = [];
    for (const p of (await this.index(cust)).values()) {
      if (license !== null && p.license !== license) continue;
      if (lid !== null && !p.teams.includes(lid)) continue;
      out.push(this.member(p));
    }
    return out;
  }

  /** People by license and the number of teams (Management not counted). */
  async licenseReport(customer: CustomerArg): Promise<LicenseReport> {
    checkCustomerRef(customer);
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const members = await this.membersOf(cust, null); // the customer is read once
    const by = { baseUser: [] as Member[], baseManager: [] as Member[], integration: [] as Member[], other: [] as Member[] };
    for (const m of members) {
      if (m.license === "base_user") by.baseUser.push(m);
      else if (m.license === "base_manager") by.baseManager.push(m);
      else if (m.license === "integration") by.integration.push(m);
      else by.other.push(m);
    }
    return {
      baseUser: by.baseUser.length,
      baseManager: by.baseManager.length,
      integration: by.integration.length,
      other: by.other.length,
      teams: cust.teams.length,
      members: by,
    };
  }

  // ------------------------------------------------------------------ people: low-level steps

  /**
   * Find or create the person (never emailing an invitation here) and make sure they are on
   * `locationIds`. Returns (id, created, company user).
   */
  private async ensureUser(cust: Customer, person: PersonSpec, locationIds: string[]): Promise<[string, boolean, Rec]> {
    const users = this.c.users;
    const found = await users.findUserByEmail(cust.companyId, person.email);
    if (found === null) {
      const body: Rec = {
        email: person.email,
        first_name: person.firstName,
        last_name: person.lastName,
        role: "frontline_user",
        location_ids: [...locationIds],
        send_invitation: false,
        auth_method: person.authMethod ?? "password",
      };
      if (person.phoneNumber) body.phone_number = person.phoneNumber;
      let row: Rec = unwrap(await users.createCompanyUser(cust.companyId, body as any)) ?? {};
      if (!row || typeof row !== "object" || !row.id) {
        // the create answered without a usable body: the user may exist, so find them
        const again = await users.findUserByEmail(cust.companyId, person.email);
        if (!again?.id) throw new InvalidRequestError("The user was not found after it was created");
        row = { ...again };
      }
      row.status ??= "invited";
      return [row.id, true, row];
    }
    const uid = found.id!;
    if (found.status === "deactivated") await users.reactivateCompanyUser(cust.companyId, uid);
    const detail = unwrap(await users.getCompanyUser(cust.companyId, uid)) ?? {};
    if (detail.role !== "frontline_user") {
      throw new InvalidRequestError(`${person.email} has role ${detail.role}; licensed people are frontline users`);
    }
    await this.addLocations(cust, uid, locationIds, detail);
    return [uid, false, detail];
  }

  private async addLocations(cust: Customer, uid: string, locationIds: string[], detail?: Rec): Promise<void> {
    const d = detail ?? unwrap(await this.c.users.getCompanyUser(cust.companyId, uid)) ?? {};
    const have: string[] = (d.locations ?? []).map((x: Rec) => x.location_id);
    if (locationIds.some((lid) => !have.includes(lid))) {
      await this.c.users.updateCompanyUser(cust.companyId, uid, { location_ids: uniq([...have, ...locationIds]) } as any);
    }
  }

  private async removeLocations(cust: Customer, uid: string, locationIds: string[]): Promise<void> {
    const d = unwrap(await this.c.users.getCompanyUser(cust.companyId, uid)) ?? {};
    const have: string[] = (d.locations ?? []).map((x: Rec) => x.location_id);
    const drop = new Set(locationIds);
    const keep = have.filter((x) => !drop.has(x));
    if (keep.length !== have.length) await this.c.users.updateCompanyUser(cust.companyId, uid, { location_ids: keep } as any);
  }

  private async productsOn(locationId: string, uid: string, keys: readonly string[]): Promise<void> {
    const row = unwrap(await this.c.users.getLocationUser(locationId, uid)) ?? {};
    const have = new Set<string>(row.enabled_products ?? []);
    for (const key of keys) if (!have.has(key)) await this.c.products.enableUserProduct(locationId, uid, key as any);
  }

  private async productsOff(locationId: string, uid: string, keys: readonly string[]): Promise<void> {
    const row = unwrap(await this.c.users.getLocationUser(locationId, uid)) ?? {};
    const have = new Set<string>(row.enabled_products ?? []);
    for (const key of keys) if (have.has(key)) await this.c.products.disableUserProduct(locationId, uid, key as any);
  }

  private async joinGroups(locationId: string, uid: string, groupIds: (string | null)[]): Promise<void> {
    const want = groupIds.filter((g): g is string => !!g);
    const current = await this.c.groups.userGroupIds(locationId, uid);
    if (want.some((g) => !current.includes(g))) {
      await this.c.groups.setUserGroupMembership(locationId, uid, { group_ids: uniq([...current, ...want]) } as any);
    }
  }

  private async leaveGroups(locationId: string, uid: string, groupIds?: string[]): Promise<void> {
    const current = await this.c.groups.userGroupIds(locationId, uid);
    const drop = new Set(groupIds ?? []);
    const keep = groupIds === undefined ? [] : current.filter((g) => !drop.has(g));
    if (keep.length !== current.length || keep.some((g, i) => g !== current[i])) {
      await this.c.groups.setUserGroupMembership(locationId, uid, { group_ids: keep } as any);
    }
  }

  /** Alert email off for a person the helpers create. Someone who has signed in keeps their own choice. */
  private async emailOff(locationId: string, uid: string, created: boolean, status: string | null | undefined): Promise<void> {
    if (!(created || status === "invited")) return;
    const prefs: Rec = (await this.c.firstAlert.getAlertNotificationPreferences(locationId, uid)) ?? {};
    if ((prefs.emailNotifications ?? {}).masterEnabled !== false) {
      await this.c.firstAlert.setAlertEmailPreferences(locationId, uid, { masterEnabled: false, alerts: [] } as any);
    }
  }

  private async setMappings(cust: Customer, uid: string, mappings: Rec[]): Promise<void> {
    try {
      await this.c.users.setUserNumberMappings(cust.companyId, uid, { mappings } as any);
    } catch (exc) {
      if (exc instanceof ValidationError || exc instanceof ConflictError) throw new ExtensionMappingError(uid, exc);
      throw exc;
    }
  }

  /** Set (`replace`) or add to the person's numbers on one connector; other connectors are kept. */
  private async map(cust: Customer, uid: string, connectorId: string, numbers: string[], current?: Rec[], replace = true): Promise<void> {
    const cur = current ?? unwrapMappings(await this.c.users.getUserNumberMappings(cust.companyId, uid));
    const have = numbersOf(cur, connectorId);
    const target = replace ? [...numbers] : uniq([...have, ...numbers]);
    if (deepEqual(target, have)) return;
    const others = cur.filter((m) => m.connector_id !== connectorId);
    await this.setMappings(cust, uid, mergeMappings(others, connectorId, target) as Rec[]);
  }

  /** The last step: email the invitation to a person who has none yet. */
  private async invite(cust: Customer, uid: string, invite: boolean): Promise<boolean> {
    if (!invite) return false;
    const detail = unwrap(await this.c.users.getCompanyUser(cust.companyId, uid)) ?? {};
    if (detail.status !== "invited" || detail.invited_at) return false;
    await this.c.users.resendInvitation(cust.companyId, uid);
    return true;
  }

  private async faNumbers(team: Team): Promise<string[]> {
    const cfg = unwrap(await this.c.firstAlert.getFirstAlertConfig(team.locationId)) ?? {};
    return numbersOf(cfg.connector_mappings ?? [], team.connectorId);
  }

  private async ihNumbers(team: Team): Promise<string[]> {
    const setup = unwrap(await this.c.insightsHub.getInsightsHubSetup(team.locationId)) ?? {};
    return numbersOf(setup.connector_mappings ?? [], team.connectorId);
  }

  /** A team line onto First Alert, Insights Hub and every holder of the team's lines. */
  private async attachLine(cust: Customer, team: Team, ln: string, people: Map<string, Person>, exclude: Iterable<string> = []): Promise<void> {
    const cid = team.connectorId!;
    if (!(await this.faNumbers(team)).includes(ln)) await this.c.firstAlert.addMonitoredNumbers(team.locationId, cid, [ln]);
    if (!(await this.ihNumbers(team)).includes(ln)) await this.c.insightsHub.addNumbers(team.locationId, cid, [ln]);
    for (const h of this.holders(team, people, exclude)) {
      if (!h.numbers(cid).includes(ln)) await this.map(cust, h.id, cid, [ln], h.mappings, false);
    }
  }

  /**
   * Take a team line off its holders, First Alert and Insights Hub, unless another Base User at the
   * team still holds it. Returns true when it was released.
   */
  private async releaseLine(cust: Customer, team: Team, ln: string, people: Map<string, Person>, leaving: string): Promise<boolean> {
    if (!team.connectorId) return false;
    if ([...this.owners(team, people, [leaving]).values()].includes(ln)) return false;
    for (const h of this.holders(team, people, [leaving])) {
      const have = h.numbers(team.connectorId);
      if (have.includes(ln)) await this.map(cust, h.id, team.connectorId, have.filter((n) => n !== ln), h.mappings);
    }
    if ((await this.faNumbers(team)).includes(ln)) await this.c.firstAlert.removeMonitoredNumbers(team.locationId, team.connectorId, [ln]);
    if ((await this.ihNumbers(team)).includes(ln)) await this.c.insightsHub.removeNumbers(team.locationId, team.connectorId, [ln]);
    return true;
  }

  private needConnector(team: Team): string {
    if (!team.connectorId) throw new InvalidRequestError(`${team.name} has no connector: attach one with setConnector`);
    return team.connectorId;
  }

  /** Management and each team: products, groups, alert email off, lines. Returns the lines held. */
  private async managerSetup(
    cust: Customer,
    uid: string,
    teams: Team[],
    ln: string | null,
    companyReports: boolean,
    created: boolean,
    status: string | null | undefined,
    run: Run<unknown>,
  ): Promise<string[]> {
    const mgmt = cust.management!;
    run.step = "products";
    for (const t of [...teams, mgmt]) await this.productsOn(t.locationId, uid, PRODUCT_KEYS);
    run.step = "groups";
    for (const t of teams) await this.joinGroups(t.locationId, uid, GROUP_FIELDS.map((f) => t.groups[f]));
    if (companyReports) await this.joinGroups(mgmt.locationId, uid, [mgmt.groups.weeklyReports]);
    run.step = "alert_email";
    for (const t of teams) await this.emailOff(t.locationId, uid, created, status);
    run.step = "lines";
    const people = await this.index(cust);
    const current = unwrapMappings(await this.c.users.getUserNumberMappings(cust.companyId, uid));
    let mappings: Rec[] = current.map((m) => ({ ...m }));
    if (ln) {
      mappings = mergeMappings(
        mappings.filter((m) => m.connector_id !== mgmt.connectorId),
        this.needConnector(mgmt),
        uniq([...numbersOf(current, mgmt.connectorId), ln]),
      ) as Rec[];
    }
    for (const t of teams) {
      if (t.connectorId) mappings = mergeMappings(mappings, t.connectorId, this.teamLines(t, people, [uid])) as Rec[];
    }
    if (!sameMappings(mappings, current)) await this.setMappings(cust, uid, mappings);
    return numbersOf(mappings);
  }

  // ------------------------------------------------------------------ people: helpers

  /**
   * Add a Base User: created without an invitation, After Call on, First Alert on for the alerts
   * assigned to them (they join no alert group, so they see no others), their line mapped on the team's
   * connector and added to the team's First Alert and Insights Hub lines and to every Base Manager and
   * integration user of the team, then the invitation (if `invite`). If the line cannot be mapped,
   * AccountError (cause ExtensionMappingError) is thrown and no invitation is sent.
   */
  async addBaseUser(customer: CustomerArg, person: PersonSpec, options: { team: TeamArg; line: string; invite?: boolean }): Promise<Member> {
    checkCustomerRef(customer);
    checkPerson(person);
    checkTeamRef(options?.team);
    const ln = line(options?.line);
    bool(options?.invite, "invite");
    if (isCustomerObject(customer)) this.teamOf(customer, options.team);
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const t = this.teamOf(cust, options.team);
    this.needConnector(t);
    await this.checkExisting(cust, person.email, "base_user");
    const result = newMember("", person.email, "base_user", [t.locationId], [ln]);
    const run = this.run(result);
    try {
      run.step = "monitor_all";
      await this.monitorAllOff(t.locationId);
      run.step = "user";
      const [uid, created, detail] = await this.ensureUser(cust, person, [t.locationId]);
      result.userId = uid;
      result.created = created;
      run.step = "products";
      await this.productsOn(t.locationId, uid, BASE_USER_PRODUCTS);
      run.step = "alert_email";
      await this.emailOff(t.locationId, uid, created, detail.status);
      run.step = "line";
      await this.map(cust, uid, t.connectorId!, [ln]);
      run.step = "team_lines";
      await this.attachLine(cust, t, ln, await this.index(cust), [uid]);
      run.step = "invitation";
      result.invited = await this.invite(cust, uid, options.invite ?? true);
      result.teams = this.currentTeams(uid, result.teams);
    } catch (exc) {
      this.stop(run, exc);
    }
    return result;
    });
  }

  /**
   * Add a Base Manager on each team and on Management: all three products; their own line at
   * Management (if `line`); every Base User line of each team; the three alert groups, Insights Hub
   * Access and Insights Hub Weekly Reports of each team (and the company-wide weekly reports group
   * with `companyReports: true`); alert email off. The invitation is sent last.
   */
  async addBaseManager(
    customer: CustomerArg,
    person: PersonSpec,
    options: { teams: Iterable<TeamArg>; line?: string | null; companyReports?: boolean; invite?: boolean },
  ): Promise<Member> {
    checkCustomerRef(customer);
    checkPerson(person);
    const teams = list<TeamArg>(options?.teams, "teams");
    if (!teams.length) throw new InvalidRequestError("teams: a list of one or more teams");
    for (const x of teams) checkTeamRef(x);
    const own = options.line !== undefined && options.line !== null ? line(options.line) : null;
    bool(options.invite, "invite");
    bool(options.companyReports, "companyReports");
    if (isCustomerObject(customer)) for (const x of teams) this.teamOf(customer, x);
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const ts = dedupeTeams(teams.map((x) => this.teamOf(cust, x)));
    await this.live(ts, GROUP_FIELDS);
    if (options.companyReports && cust.management) await this.live([cust.management], ["weeklyReports"]);
    if (cust.management === null) throw new InvalidRequestError("This customer has no Management location: run createCustomer again");
    if (own) this.needConnector(cust.management);
    await this.checkExisting(cust, person.email, "base_manager");
    const result = newMember("", person.email, "base_manager", ts.map((t) => t.locationId));
    const run = this.run(result);
    try {
      run.step = "monitor_all";
      for (const t of ts) await this.monitorAllOff(t.locationId);
      run.step = "user";
      const [uid, created, detail] = await this.ensureUser(cust, person, [...ts.map((t) => t.locationId), cust.management.locationId]);
      result.userId = uid;
      result.created = created;
      result.lines = await this.managerSetup(cust, uid, ts, own, !!options.companyReports, created, detail.status, run);
      result.teams = this.currentTeams(uid, result.teams); // every team they run, not only these
      run.step = "invitation";
      result.invited = await this.invite(cust, uid, options.invite ?? true);
    } catch (exc) {
      this.stop(run, exc);
    }
    return result;
    });
  }

  /**
   * Add the customer's integration (data-reading) user across every team: password sign-in, tagged
   * `department: "integration"`, all three products, the alert groups and Insights Hub Access, alert
   * email off, every team's lines. Later Base Users' lines are added to it. It is a frontline user: it
   * signs in to the web app and creates its own API key on the API Keys page, and your integration reads its
   * conversation data with that key. Its email and password still work in the SDK until 31 March 2027
   * (deprecated); for that the company needs MFA off (`CustomerSpec.mfaOff`).
   */
  async addIntegrationUser(customer: CustomerArg, person: PersonSpec, options: { invite?: boolean } = {}): Promise<Member> {
    checkCustomerRef(customer);
    checkPerson(person);
    if ((person.authMethod ?? "password") !== "password") {
      throw new InvalidRequestError('An integration user signs in with a password: set authMethod: "password"');
    }
    bool(options?.invite, "invite");
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    if (!cust.teams.length) throw new InvalidRequestError("This customer has no team");
    await this.live(cust.teams, [...ALERT_GROUPS, "insightsHubAccess"]);
    await this.checkExisting(cust, person.email, "integration");
    const result = newMember("", person.email, "integration", cust.teams.map((t) => t.locationId));
    const run = this.run(result);
    try {
      run.step = "user";
      const [uid, created] = await this.ensureUser(cust, person, cust.teams.map((t) => t.locationId));
      result.userId = uid;
      result.created = created;
      run.step = "tag";
      const detail = unwrap(await this.c.users.getCompanyUser(cust.companyId, uid)) ?? {};
      if (!isIntegration(detail)) await this.c.users.updateCompanyUser(cust.companyId, uid, { department: INTEGRATION_DEPARTMENT } as any);
      run.step = "products";
      for (const t of cust.teams) await this.productsOn(t.locationId, uid, PRODUCT_KEYS);
      run.step = "groups";
      for (const t of cust.teams) {
        await this.joinGroups(t.locationId, uid, [...ALERT_GROUPS, "insightsHubAccess" as GroupField].map((f) => t.groups[f]));
      }
      run.step = "alert_email";
      for (const t of cust.teams) await this.emailOff(t.locationId, uid, created, detail.status);
      run.step = "lines";
      const people = await this.index(cust);
      const current = people.get(uid)?.mappings ?? [];
      let mappings: Rec[] = current.map((m) => ({ ...m }));
      for (const t of cust.teams) {
        if (t.connectorId) mappings = mergeMappings(mappings, t.connectorId, this.teamLines(t, people, [uid])) as Rec[];
      }
      if (!sameMappings(mappings, current)) await this.setMappings(cust, uid, mappings);
      result.lines = numbersOf(mappings);
      run.step = "invitation";
      result.invited = await this.invite(cust, uid, options.invite ?? true);
    } catch (exc) {
      this.stop(run, exc);
    }
    return result;
    });
  }

  /**
   * Base User to Base Manager (`to: "base_manager"`): their own line moves to Management and they get
   * the products, team lines and groups of `teams` (default: their teams); teams they were on and that
   * are not in `teams` are left.
   * Base Manager to Base User (`to: "base_user"`): groups, team lines, Insights Hub and
   * Management are removed; they keep After Call, and First Alert for the alerts assigned to them; they keep one team (`teams[0]`, default their first) and their own line
   * (`line`, default their Management line), which is added to that team's lists.
   *
   * Safe to run again, also after an AccountError: a person part-way through the change is recognised
   * and the change continues. Until it completes, `result.lines` and `result.teams` hold what the
   * person had before.
   */
  async changeLicense(
    customer: CustomerArg,
    userId: string,
    to: "base_user" | "base_manager",
    options: { teams?: Iterable<TeamArg> | null; line?: string | null } = {},
  ): Promise<Member> {
    checkCustomerRef(customer);
    checkUserId(userId);
    if (to !== "base_user" && to !== "base_manager") throw new InvalidRequestError('to: "base_user" or "base_manager"');
    let teamList: TeamArg[] | null = null;
    if (options?.teams !== undefined && options.teams !== null) {
      teamList = list<TeamArg>(options.teams, "teams");
      if (!teamList.length) throw new InvalidRequestError("teams: a list of one or more teams");
      for (const x of teamList) checkTeamRef(x);
      if (isCustomerObject(customer)) for (const x of teamList) this.teamOf(customer, x);
    }
    if (options?.line !== undefined && options.line !== null) line(options.line);
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    if (cust.management === null) throw new InvalidRequestError("This customer has no Management location: run createCustomer again");
    const [p, people] = await this.person(cust, userId);
    if (p.license !== "base_user" && p.license !== "base_manager" && p.license !== "other") {
      throw new InvalidRequestError(`User ${userId} is "${p.license}"; only Base Users and Base Managers change license`);
    }
    const ts = teamList?.length
      ? dedupeTeams(teamList.map((x) => this.teamOf(cust, x)))
      : cust.teams.filter((t) => p.teams.includes(t.locationId));
    if (!ts.length) throw new InvalidRequestError("teams: the person is on no team; pass teams");
    const result = this.member(p);
    const run = this.run(result);
    try {
      if (to === "base_manager") await this.toManager(cust, p, people, ts, options.line ?? null, run, result);
      else await this.toUser(cust, p, people, ts[0]!, options.line ?? null, run, result);
    } catch (exc) {
      this.stop(run, exc);
    }
    return result;
    });
  }

  private async toManager(cust: Customer, p: Person, people: Map<string, Person>, ts: Team[], lineArg: string | null, run: Run<unknown>, result: Member): Promise<void> {
    const mgmt = cust.management!;
    await this.live(ts, GROUP_FIELDS); // ids from a live listing, before any write
    // The person's own line: on Management already, or a number on a team connector that no one else
    // owns there (their Base User line).
    const stray: [Team, string][] = [];
    for (const t of cust.teams) {
      if (t.connectorId) {
        const lines = this.teamLines(t, people, [p.id]);
        for (const n of p.numbers(t.connectorId)) if (!lines.includes(n)) stray.push([t, n]);
      }
    }
    const mgNums = mgmt.connectorId ? p.numbers(mgmt.connectorId) : [];
    const own = lineArg !== null ? line(lineArg) : (mgNums[0] ?? (stray.length ? stray[0]![1] : null));
    if (own) this.needConnector(mgmt);
    const keepIds = new Set(ts.map((t) => t.locationId));
    const former = cust.teams.filter((t) => p.locs.has(t.locationId) && !keepIds.has(t.locationId));
    const notes = this.emptiedGroups(cust, people, p.id, former.map((t) => t.locationId));
    // Products and groups first: from here on the person reads back as a Base Manager.
    run.step = "locations";
    await this.addLocations(cust, p.id, [...ts.map((t) => t.locationId), mgmt.locationId]);
    run.step = "products";
    for (const t of [...ts, mgmt]) await this.productsOn(t.locationId, p.id, PRODUCT_KEYS);
    run.step = "groups";
    for (const t of ts) await this.joinGroups(t.locationId, p.id, GROUP_FIELDS.map((f) => t.groups[f]));
    run.step = "alert_email";
    const status = (unwrap(await this.c.users.getCompanyUser(cust.companyId, p.id)) ?? {}).status;
    for (const t of ts) await this.emailOff(t.locationId, p.id, false, status);
    run.step = "monitor_all";
    for (const t of ts) await this.monitorAllOff(t.locationId);
    run.step = "release_line";
    for (const [t, n] of stray) await this.releaseLine(cust, t, n, people, p.id);
    run.step = "lines"; // one write: the own line moves to Management, the teams' lines are set
    let mappings: Rec[] = own ? (mergeMappings([], mgmt.connectorId!, [own]) as Rec[]) : [];
    for (const t of ts) {
      if (t.connectorId) mappings = mergeMappings(mappings, t.connectorId, this.teamLines(t, people, [p.id])) as Rec[];
    }
    if (!sameMappings(mappings, p.mappings)) await this.setMappings(cust, p.id, mappings);
    run.step = "former_teams";
    for (const t of former) await this.leaveGroups(t.locationId, p.id);
    await this.removeLocations(cust, p.id, former.map((t) => t.locationId));
    result.license = "base_manager";
    result.teams = ts.map((t) => t.locationId);
    result.lines = numbersOf(mappings);
    result.notes.push(...notes);
  }

  private async toUser(cust: Customer, p: Person, people: Map<string, Person>, keep: Team, lineArg: string | null, run: Run<unknown>, result: Member): Promise<void> {
    const mgmt = cust.management!;
    this.needConnector(keep);
    const mgNums = mgmt.connectorId ? p.numbers(mgmt.connectorId) : [];
    const lines = this.teamLines(keep, people, [p.id]);
    const mine = p.numbers(keep.connectorId).filter((n) => !lines.includes(n));
    const own = lineArg !== null ? line(lineArg) : (mgNums[0] ?? mine[0] ?? null);
    if (!own) throw new InvalidRequestError("line: this manager has no own line at Management; pass line");
    const notes = this.emptiedGroups(cust, people, p.id, p.teams);
    const others = this.locationsOf(cust).filter((t) => t.locationId !== keep.locationId && p.locs.has(t.locationId)).map((t) => t.locationId);
    run.step = "groups";
    for (const t of this.locationsOf(cust)) if (p.locs.has(t.locationId)) await this.leaveGroups(t.locationId, p.id);
    run.step = "products";
    await this.productsOff(keep.locationId, p.id, [INSIGHTS_HUB]);
    await this.productsOn(keep.locationId, p.id, BASE_USER_PRODUCTS);
    run.step = "monitor_all";
    await this.monitorAllOff(keep.locationId);
    run.step = "lines"; // one write: only their own line, on the team's connector
    const target = mergeMappings([], keep.connectorId!, [own]) as Rec[];
    if (!sameMappings(target, p.mappings)) await this.setMappings(cust, p.id, target);
    run.step = "team_lines";
    await this.attachLine(cust, keep, own, people, [p.id]);
    run.step = "locations";
    await this.addLocations(cust, p.id, [keep.locationId]);
    await this.removeLocations(cust, p.id, others);
    result.license = "base_user";
    result.teams = [keep.locationId];
    result.lines = [own];
    result.notes.push(...notes);
  }

  /**
   * Move a Base User (membership and line) to another team, or swap one of a Base Manager's teams for
   * another. Calls captured before the move stay with the old team (`Member.notes` says so). Safe to
   * run again, also after an AccountError: the move continues.
   *
   * If they still hold open tasks at a location they leave, the platform refuses the last step: AccountError
   * whose cause is ConflictError (OPEN_TASKS_AT_REMOVED_LOCATIONS). Finish with `client.users.updateCompanyUser`, sending the
   * `location_ids` to keep and `open_task_handoffs` for the locations they leave.
   */
  async moveUser(customer: CustomerArg, userId: string, options: { fromTeam: TeamArg; toTeam: TeamArg }): Promise<Member> {
    checkCustomerRef(customer);
    checkUserId(userId);
    checkTeamRef(options?.fromTeam);
    checkTeamRef(options?.toTeam);
    const idOf = (t: TeamArg) => (isTeamObject(t) ? t.locationId : t);
    if (idOf(options.fromTeam) === idOf(options.toTeam)) throw new InvalidRequestError("fromTeam and toTeam are the same team");
    if (isCustomerObject(customer) && this.teamOf(customer, options.fromTeam).locationId === this.teamOf(customer, options.toTeam).locationId) {
      throw new InvalidRequestError("fromTeam and toTeam are the same team");
    }
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const src = this.teamOf(cust, options.fromTeam);
    const dst = this.teamOf(cust, options.toTeam);
    if (src.locationId === dst.locationId) throw new InvalidRequestError("fromTeam and toTeam are the same team");
    const [p, people] = await this.person(cust, userId);
    const note = `Call history stays with ${src.name}: calls captured before the move remain there.`;
    const result = this.member(p);
    result.notes.push(note);
    if (!p.teams.includes(src.locationId) && p.teams.includes(dst.locationId)) return result; // already moved
    if (!p.teams.includes(src.locationId)) throw new InvalidRequestError(`User ${userId} is not on ${src.name}`);
    if (p.license === "integration") throw new InvalidRequestError(`User ${userId} is an integration user; it is on every team already`);
    const run = this.run(result);
    try {
      if (p.license === "base_manager") {
        await this.moveManager(cust, p, people, src, dst, run, result);
      } else {
        // a Base User, or one an earlier run left part-way ("other")
        this.needConnector(dst);
        const nums = uniq([...(src.connectorId ? p.numbers(src.connectorId) : []), ...p.numbers(dst.connectorId)]);
        if (nums.length !== 1) throw new InvalidRequestError("A Base User holds exactly one line; fix it with changeLine first");
        const ln = nums[0]!;
        run.step = "monitor_all";
        for (const t of [src, dst]) await this.monitorAllOff(t.locationId);
        run.step = "release_line";
        await this.releaseLine(cust, src, ln, people, p.id);
        run.step = "locations";
        await this.addLocations(cust, p.id, [dst.locationId]);
        run.step = "products";
        await this.productsOn(dst.locationId, p.id, BASE_USER_PRODUCTS);
        run.step = "alert_email";
        const status = (unwrap(await this.c.users.getCompanyUser(cust.companyId, p.id)) ?? {}).status;
        await this.emailOff(dst.locationId, p.id, false, status);
        run.step = "line";
        const target = mergeMappings(p.mappings.filter((m) => m.connector_id !== src.connectorId), dst.connectorId!, [ln]) as Rec[];
        if (!sameMappings(target, p.mappings)) await this.setMappings(cust, p.id, target);
        run.step = "team_lines"; // read again: the release above changed the holders' lines
        await this.attachLine(cust, dst, ln, await this.index(cust), [p.id]);
        run.step = "leave_team";
        await this.removeLocations(cust, p.id, [src.locationId]);
        result.teams = [dst.locationId];
        result.lines = [ln];
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    return result;
    });
  }

  private async moveManager(cust: Customer, p: Person, people: Map<string, Person>, src: Team, dst: Team, run: Run<unknown>, result: Member): Promise<void> {
    await this.live([dst], GROUP_FIELDS); // ids from a live listing, before any write
    const notes = this.emptiedGroups(cust, people, p.id, [src.locationId]);
    // Join the new team first, so the person always reads back as a Base Manager.
    run.step = "locations";
    await this.addLocations(cust, p.id, [dst.locationId]);
    run.step = "products";
    await this.productsOn(dst.locationId, p.id, PRODUCT_KEYS);
    run.step = "groups";
    await this.joinGroups(dst.locationId, p.id, GROUP_FIELDS.map((f) => dst.groups[f]));
    run.step = "alert_email";
    const status = (unwrap(await this.c.users.getCompanyUser(cust.companyId, p.id)) ?? {}).status;
    await this.emailOff(dst.locationId, p.id, false, status);
    run.step = "monitor_all";
    for (const t of [src, dst]) await this.monitorAllOff(t.locationId);
    run.step = "lines";
    let mappings: Rec[] = p.mappings.filter((m) => m.connector_id !== src.connectorId).map((m) => ({ ...m }));
    if (dst.connectorId) mappings = mergeMappings(mappings, dst.connectorId, this.teamLines(dst, people, [p.id])) as Rec[];
    if (!sameMappings(mappings, p.mappings)) await this.setMappings(cust, p.id, mappings);
    run.step = "leave_team";
    if (p.locs.has(src.locationId)) await this.leaveGroups(src.locationId, p.id);
    await this.removeLocations(cust, p.id, [src.locationId]);
    result.teams = uniq([...p.teams.filter((x) => x !== src.locationId), dst.locationId]);
    result.lines = numbersOf(mappings);
    result.notes.push(...notes);
  }

  /**
   * Change a person's own line from `old` to `new`.
   *
   * A Base User: their mapping, and the team's First Alert and Insights Hub lists and holders, where
   * `old` is released only when no other Base User of the team still holds it. A Base Manager: their
   * own line at Management only; a team line belongs to the Base User who holds it, so `old` must be
   * the manager's own line.
   */
  async changeLine(customer: CustomerArg, userId: string, oldLine: string, newLine: string): Promise<Member> {
    checkCustomerRef(customer);
    checkUserId(userId);
    const old = line(oldLine, "old");
    const nw = line(newLine, "new");
    if (old === nw) throw new InvalidRequestError("old and new are the same line");
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const [p, people] = await this.person(cust, userId);
    const result = this.member(p);
    const mgmt = cust.management;
    if (p.license === "integration") throw new InvalidRequestError("An integration user holds every line; it has no line of its own");
    if (p.license === "base_manager") {
      const mine = mgmt && mgmt.connectorId ? p.numbers(mgmt.connectorId) : [];
      if (!mine.includes(old) && !mine.includes(nw)) {
        throw new InvalidRequestError(`${old} is not this manager's own line; a team line changes with the Base User who holds it`);
      }
      const run = this.run(result);
      try {
        run.step = "line";
        if (mine.includes(old)) {
          await this.map(cust, p.id, mgmt!.connectorId!, uniq(mine.map((n) => (n === old ? nw : n))), p.mappings);
          result.lines = result.lines.map((n) => (n === old ? nw : n));
        }
      } catch (exc) {
        this.stop(run, exc);
      }
      return result;
    }
    const team = cust.teams.find(
      (t) => t.connectorId && p.teams.includes(t.locationId) && (p.numbers(t.connectorId).includes(old) || p.numbers(t.connectorId).includes(nw)),
    );
    if (team === undefined) throw new InvalidRequestError(`${old} is not one of this person's lines`);
    const cid = team.connectorId!;
    const shared = [...this.owners(team, people, [p.id]).values()].includes(old);
    const run = this.run(result);
    const swap = (have: string[]): string[] => {
      const out = shared ? [...have] : have.filter((n) => n !== old);
      return out.includes(nw) ? out : [...out, nw];
    };
    try {
      run.step = "monitor_all";
      await this.monitorAllOff(team.locationId);
      run.step = "line";
      const nums = p.numbers(cid);
      if (nums.includes(old)) {
        await this.map(cust, p.id, cid, uniq(nums.map((n) => (n === old ? nw : n))), p.mappings);
        result.lines = uniq(result.lines.map((n) => (n === old ? nw : n)));
      }
      run.step = "team_lines";
      for (const h of this.holders(team, people, [p.id])) {
        const have = h.numbers(cid);
        if (!deepEqual(swap(have), have)) await this.map(cust, h.id, cid, swap(have), h.mappings);
      }
      const targets: [() => Promise<string[]>, (n: string[]) => Promise<unknown>][] = [
        [() => this.faNumbers(team), (n) => this.c.firstAlert.setMonitoredNumbers(team.locationId, cid, n)],
        [() => this.ihNumbers(team), (n) => this.c.insightsHub.setNumbers(team.locationId, cid, n)],
      ];
      for (const [getter, setter] of targets) {
        const have = await getter();
        if (!deepEqual(swap(have), have)) await setter(swap(have));
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    return result;
    });
  }

  /**
   * Take the person out of every group, release a Base User's line (unless `keepLines`, and only when
   * no other Base User of the team holds it), clear their lines, then deactivate them. Removing a Base
   * Manager or an integration user never takes a line off anyone else. `notes` names any team whose
   * alert groups are left with no Base Manager (its alerts are not changed).
   */
  async removeUser(customer: CustomerArg, userId: string, options: { keepLines?: boolean } = {}): Promise<RemoveResult> {
    checkCustomerRef(customer);
    checkUserId(userId);
    bool(options?.keepLines, "keepLines");
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const [p, people] = await this.person(cust, userId, true);
    if (!p.active) {
      p.mappings = unwrapMappings(await this.c.users.getUserNumberMappings(cust.companyId, p.id));
      this.classify(cust, p);
    }
    const out: RemoveResult = {
      userId,
      license: p.license,
      releasedLines: [],
      deactivated: false,
      notes: p.active ? this.emptiedGroups(cust, people, p.id, p.teams) : [],
    };
    const run = this.run(out);
    try {
      run.step = "groups";
      for (const t of this.locationsOf(cust)) if (p.locs.has(t.locationId)) await this.leaveGroups(t.locationId, p.id);
      run.step = "release_lines";
      if (p.license === "base_user" && !options.keepLines) {
        for (const t of cust.teams) {
          if (p.teams.includes(t.locationId) && t.connectorId) {
            for (const n of p.numbers(t.connectorId)) {
              if (await this.releaseLine(cust, t, n, people, p.id)) out.releasedLines.push(n);
            }
          }
        }
      }
      run.step = "lines";
      if (p.mappings.length) await this.setMappings(cust, p.id, []);
      run.step = "deactivate";
      if (p.active) {
        try {
          await this.c.users.deactivateCompanyUser(cust.companyId, p.id);
          out.deactivated = true;
        } catch (exc) {
          if (!(exc instanceof ConflictError)) throw exc; // already deactivated
        }
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    return out;
    });
  }

  /**
   * Email invitations to people who have not signed in. Without `userIds`: everyone who was never
   * sent one, or whose invitation has expired. With `userIds`: re-send to those of them who have not
   * signed in. Returns the ids invited.
   */
  async sendInvitations(customer: CustomerArg, options: { userIds?: Iterable<string> | null } = {}): Promise<string[]> {
    checkCustomerRef(customer);
    let ids: string[] | null = null;
    if (options?.userIds !== undefined && options.userIds !== null) {
      ids = list<string>(options.userIds, "userIds");
      for (const u of ids) checkUserId(u);
    }
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const now = new Date();
    const wanted = ids ? new Set(ids) : null;
    const sent: string[] = [];
    const run = this.run(sent);
    try {
      for (const p of (await this.index(cust)).values()) {
        if (p.status !== "invited") continue;
        if (wanted !== null) {
          if (!wanted.has(p.id)) continue;
        } else if (p.invitedAt && !expired(p.inviteExpiresAt, now)) {
          continue;
        }
        run.step = `invite:${p.id}`;
        await this.c.users.resendInvitation(cust.companyId, p.id);
        sent.push(p.id);
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    return sent;
    });
  }

  // ------------------------------------------------------------------ lines

  /**
   * Make the line lists match the people: every Base User's line is on their team's First Alert and
   * Insights Hub lists and on its holders; Base Managers and integration users hold exactly their
   * teams' lines on each team's connector; nothing else is listed. `dryRun: true` returns the changes
   * without making them.
   *
   * Anyone with After Call on and exactly one line on a team's connector owns that line, also when they
   * read back as "other" (listed under `other`): their line is never released.
   */
  async syncLines(customer: CustomerArg, options: { dryRun?: boolean } = {}): Promise<SyncResult> {
    checkCustomerRef(customer);
    bool(options?.dryRun, "dryRun");
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const people = await this.index(cust);
    const diff: SyncResult = { teams: {}, applied: false };
    const plans: [Team, string[], TeamLinePlan][] = [];
    for (const t of cust.teams) {
      if (!t.connectorId) continue;
      const owners = this.owners(t, people);
      const lines = uniq(owners.values());
      const fa = await this.faNumbers(t);
      const ih = await this.ihNumbers(t);
      const d: TeamLinePlan = {
        team: t.name,
        lines,
        other: [...owners.keys()].filter((uid) => people.get(uid)!.license === "other"),
        firstAlert: { add: lines.filter((n) => !fa.includes(n)), remove: fa.filter((n) => !lines.includes(n)) },
        insightsHub: { add: lines.filter((n) => !ih.includes(n)), remove: ih.filter((n) => !lines.includes(n)) },
        holders: {},
      };
      for (const h of this.holders(t, people)) {
        const have = h.numbers(t.connectorId);
        const add = lines.filter((n) => !have.includes(n));
        const remove = have.filter((n) => !lines.includes(n));
        if (add.length || remove.length) d.holders[h.id] = { add, remove };
      }
      diff.teams[t.locationId] = d;
      plans.push([t, lines, d]);
    }
    if (options.dryRun) return diff;
    const run = this.run(diff);
    try {
      for (const [t, lines, d] of plans) {
        run.step = `sync:${t.name}`;
        await this.monitorAllOff(t.locationId);
        for (const uid of Object.keys(d.holders)) await this.map(cust, uid, t.connectorId!, lines, people.get(uid)!.mappings);
        if (d.firstAlert.add.length || d.firstAlert.remove.length) await this.c.firstAlert.setMonitoredNumbers(t.locationId, t.connectorId!, lines);
        if (d.insightsHub.add.length || d.insightsHub.remove.length) await this.c.insightsHub.setNumbers(t.locationId, t.connectorId!, lines);
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    diff.applied = true;
    return diff;
    });
  }

  // ------------------------------------------------------------------ offboarding

  /**
   * Stop everything for a customer who leaves, at every team and at Management, in this order: pause
   * each After Call webhook (its address is kept; it can't be deleted), clear each First Alert webhook,
   * stop each connector (ends the phone-system subscription), deactivate the integration users, then
   * deactivate the company. Ask your Tresic contact about retention of the customer's data.
   */
  async offboardCustomer(customer: CustomerArg, options: { deactivateCompany?: boolean } = {}): Promise<OffboardResult> {
    checkCustomerRef(customer);
    bool(options?.deactivateCompany, "deactivateCompany");
    return this.exclusive(async () => {
    await this.requireAdmin();
    const cust = await this.resolve(customer);
    const c = this.c;
    const out: OffboardResult = {
      webhooksPaused: [],
      firstAlertWebhooksCleared: [],
      connectorsDeactivated: [],
      integrationUsersDeactivated: [],
      companyDeactivated: false,
    };
    const run = this.run(out);
    try {
      const locs = this.locationsOf(cust);
      run.step = "webhooks";
      for (const t of locs) {
        // the route underneath, without the deprecation warning: it is about the caller's own code
        const hook: Rec = (await c.intelligence.afterCallWebhook(t.locationId)) ?? {};
        if (hook.webhook_url && hook.enabled) {
          await c.intelligence.saveAfterCallWebhook(t.locationId, hook.webhook_url, false);
          out.webhooksPaused.push(t.locationId);
        }
        if (await c.intelligence.getFirstAlertWebhook(t.locationId)) {
          await c.intelligence.setFirstAlertWebhook(t.locationId, null);
          out.firstAlertWebhooksCleared.push(t.locationId);
        }
      }
      run.step = "connectors";
      for (const t of locs) {
        for (const row of await all<Row>(c.connectors.iterLocationConnectors(t.locationId))) {
          if (row.status === "inactive" || row.status === "deactivating") continue;
          try {
            await c.connectors.deactivateConnector(t.locationId, row.id);
          } catch (exc) {
            if (exc instanceof ConflictError) continue; // already inactive
            throw exc;
          }
          out.connectorsDeactivated.push(row.id);
        }
      }
      run.step = "integration_users";
      for (const p of (await this.index(cust)).values()) {
        if (p.license !== "integration") continue;
        try {
          await c.users.deactivateCompanyUser(cust.companyId, p.id);
        } catch (exc) {
          if (exc instanceof ConflictError) continue;
          throw exc;
        }
        out.integrationUsersDeactivated.push(p.id);
      }
      run.step = "company";
      if (options.deactivateCompany ?? true) {
        const company = unwrap(await c.companies.getCompany(cust.companyId)) ?? {};
        if (company.is_active ?? true) {
          try {
            await c.companies.deactivateCompany(cust.companyId);
            out.companyDeactivated = true;
          } catch (exc) {
            if (!(exc instanceof ConflictError)) throw exc; // already inactive
          }
        }
      }
    } catch (exc) {
      this.stop(run, exc);
    }
    return out;
    });
  }
}

function unwrapMappings(body: any): Rec[] {
  const d = body?.data;
  return Array.isArray(d) ? d : [];
}
