// The conversation layer: what a signed-in person does with their own calls, tasks and alerts.
//
// Sign in as the person (a user login): their own API key, or their email and password (deprecated). The
// platform decides what each call returns: a Base User gets their own calls, a Base Manager their teams'.
// An administrator login, or an admin or reseller key, throws WrongLoginError.
//
// Careful defaults: caller numbers are shown as their last four digits unless the client was created
// with `maskNumbers: false`; windows are at most 31 days; lists are capped (`limit`); the printed form
// of a brief shows only its id and time; nothing here writes call content to logs. There is no helper
// that walks every call: for a bounded daily job use `client.intelligence.iterCalls`.
import type { Client } from "./client.js";
import type { Page } from "./core.js";
import { InvalidRequestError, WrongLoginError } from "./errors.js";
import { RecordingLink } from "./intelligence.js";
import { FirstAlertEvent, ID_RE, isFirstAlertEvent, parseFirstAlertEvent } from "./webhooks.js";
import { isUuid, pathArg } from "./util.js";

export const MAX_WINDOW_DAYS = 31;
export const MAX_LIMIT = 200;
export const MAX_HISTORY = 50;
const PAGE = 100; // the API's largest page
const DAY_MS = 86_400_000;
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

type Row = any;
type Rec = Record<string, any>;

/** A moment: a Date, or an RFC 3339 date-time string with a time zone offset. */
export type When = Date | string;

const CALL_BRAND = Symbol.for("intelligence-cloud.CallBrief");
const ALERT_BRAND = Symbol.for("intelligence-cloud.AlertBrief");
const brand = (v: unknown, b: symbol) => v !== null && typeof v === "object" && (v as Record<symbol, unknown>)[b] === true;

const iso = (d: Date | null) => (d ? d.toISOString().replace(/\.000Z$/, "Z") : null);

/** `***` and the last four digits. Extensions (four digits or fewer) are shown as they are. */
export function maskNumber(number: string | null | undefined): string | null | undefined {
  if (!number) return number;
  const digits = String(number).replace(/\D/g, "");
  return digits.length <= 4 ? number : "***" + digits.slice(-4);
}

const NUMBER_RUN = /\+?\d[\d\s().-]*\d/g;

/** A name with any phone number in it (five or more digits) shown as `***` and its last four. */
export function maskName(name: string | null | undefined): string | null | undefined {
  if (!name) return name;
  return name.replace(NUMBER_RUN, (m) => {
    const digits = m.replace(/\D/g, "");
    return digits.length >= 5 ? "***" + digits.slice(-4) : m;
  });
}

function parseTime(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  // a date-time without a zone is UTC, not local time
  const d = new Date(/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value) ? value + "Z" : value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 00:00 on a calendar date in this machine's time zone, with that date's own offset (daylight saving). */
function localMidnight(y: number, m: number, d: number): Date {
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

function camelKey(k: string): string {
  return k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}
function camelKeys(o: Rec): Rec {
  const out: Rec = {};
  for (const [k, v] of Object.entries(o)) out[camelKey(k)] = v;
  return out;
}

// ---------------------------------------------------------------------- results

/** A team (location) this person can see. */
export interface TeamRef {
  locationId: string;
  name: string;
  /** `"team"` or `"management"`. */
  kind: "team" | "management";
}

export interface Me {
  userId: string;
  email: string | null;
  name: string | null;
  role: string | null;
  companyId: string | null;
  teams: TeamRef[];
  /** The person's own lines. The API gives a user login no way to read them yet: null. */
  lines: string[] | null;
}

/** One task. Printing it shows only the id, status and due date. */
export class TaskBrief {
  id: string;
  title: string | null;
  status: string | null;
  dueDate: string | null;
  callId: string | null;
  description: string | null;
  constructor(f: { id: string; title?: string | null; status?: string | null; dueDate?: string | null; callId?: string | null; description?: string | null }) {
    this.id = f.id;
    this.title = f.title ?? null;
    this.status = f.status ?? null;
    this.dueDate = f.dueDate ?? null;
    this.callId = f.callId ?? null;
    this.description = f.description ?? null;
  }
  toString(): string {
    return `TaskBrief(id='${this.id}', status='${this.status}', dueDate='${this.dueDate}')`;
  }
  [INSPECT](): string {
    return this.toString();
  }
}

/** One call, without transcript or recording. Printing it shows only the id and time. */
export class CallBrief {
  id = "";
  when: Date | null = null;
  /** inbound, outbound, internal, missed, forwarded or unknown. */
  direction: string | null = null;
  status: string | null = null;
  durationSeconds: number | null = null;
  callerName: string | null = null;
  /** Last four digits unless the client has `maskNumbers: false`. */
  callerNumber: string | null = null;
  calleeName: string | null = null;
  calleeNumber: string | null = null;
  summary: string | null = null;
  /** From `brief()`; empty in list results. */
  keyPoints: string[] = [];
  /** From `brief()`; see `taskCount` in list results. */
  tasks: TaskBrief[] = [];
  taskCount: number | null = null;
  sentiment: string | null = null;
  sentimentScore: number | null = null;
  topics: string[] = [];
  /** Names of the alerts the call raised (`brief()` only). */
  alerts: string[] = [];
  locationId: string | null = null;
  /** The call's page in the app (an id-only address). */
  link: string | null = null;

  constructor(f: Partial<CallBrief> = {}) {
    Object.assign(this, f);
  }
  get [CALL_BRAND](): boolean {
    return true;
  }
  toString(): string {
    return `CallBrief(id='${this.id}', when='${iso(this.when)}')`;
  }
  [INSPECT](): string {
    return this.toString();
  }
}

/** One First Alert hit. Printing it shows only the id and time. */
export class AlertBrief {
  id = "";
  callId: string | null = null;
  when: Date | null = null;
  /** The alert (rule) names that fired. */
  alerts: string[] = [];
  callerName: string | null = null;
  callerNumber: string | null = null;
  calleeName: string | null = null;
  calleeNumber: string | null = null;
  summary: string | null = null;
  sentiment: string | null = null;
  sentimentScore: number | null = null;
  topics: string[] = [];
  /** Who holds the alert; the API does not publish it yet. */
  holder: string | null = null;
  /** Set by `alert()`. */
  call: CallBrief | null = null;
  /** The alert's page in the app (an id-only address). */
  link: string | null = null;

  constructor(f: Partial<AlertBrief> = {}) {
    Object.assign(this, f);
  }
  get [ALERT_BRAND](): boolean {
    return true;
  }
  toString(): string {
    return `AlertBrief(id='${this.id}', when='${iso(this.when)}')`;
  }
  [INSPECT](): string {
    return this.toString();
  }
}

export interface TeamView {
  /** Location id. */
  team: string;
  since: Date;
  until: Date;
  counts: Record<string, number>;
  alerts: AlertBrief[];
  openTasks: TaskBrief[];
  briefs: CallBrief[];
}

export interface TopicsView {
  since: Date;
  until: Date;
  /** total, answered, unanswered. */
  calls: { total: number; answered: number; unanswered: number };
  /** name, slug, callCount. */
  topics: Rec[];
  /** name, slug, callCount, percentageChange. */
  rising: Rec[];
}

/** An id to pass to another system in place of content. */
export interface Reference {
  /** `"call"` or `"alert"`. */
  kind: "call" | "alert";
  id: string;
  /** The page in the app: `<appUrl>/after-call-copilot/calls/<id>` or `.../first-alert-copilot/alerts/<id>`. */
  link: string | null;
}

export type TeamSelector = string | { locationId: string };

const idArg = (value: unknown, name: string): string => pathArg(value, name);

function checkTeam(team: unknown): void {
  if (team === undefined || team === null) return;
  if (typeof team === "object" && typeof (team as { locationId?: unknown }).locationId === "string") return;
  if (typeof team !== "string" || !team.trim() || team.length > 200) throw new InvalidRequestError("team: a TeamRef, a location id or a team name");
}

/** A `Date` or "YYYY-MM-DD" (a real calendar date). */
function checkDue(due: unknown): void {
  if (due === undefined || due === null) return;
  if (due instanceof Date && !Number.isNaN(due.getTime())) return;
  if (typeof due === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
    if (m) {
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      if (d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])) return;
    }
  }
  throw new InvalidRequestError("due: a date (YYYY-MM-DD)");
}

// ---------------------------------------------------------------------- the namespace

/** A signed-in person's calls, tasks and alerts (user login). */
export class Conversations {
  private me_: Rec | null = null;

  constructor(private readonly c: Client) {}

  // ------------------------------------------------------------------ plumbing

  private async requireUser(): Promise<Rec> {
    if (this.me_ === null) this.me_ = unwrap(await this.c.account.getMe()) ?? {};
    if (this.me_!.role !== "frontline_user") throw new WrongLoginError(this.me_!.role ?? null, "user");
    return this.me_!;
  }

  private mask(n: string | null | undefined): string | null {
    return ((this.c.maskNumbers ? maskNumber(n) : n) ?? null) as string | null;
  }

  private maskNm(n: string | null | undefined): string | null {
    return ((this.c.maskNumbers ? maskName(n) : n) ?? null) as string | null;
  }

  private link(kind: "call" | "alert", id: string): string | null {
    if (typeof id !== "string" || !ID_RE.test(id)) return null; // only plain ids go into an app link
    const page = kind === "call" ? "after-call-copilot/calls" : "first-alert-copilot/alerts";
    return `${this.c.appUrl}/${page}/${encodeURIComponent(id)}`;
  }

  private static limit(limit: unknown, top: number): number {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > top) {
      throw new InvalidRequestError(`limit: 1 to ${top}`);
    }
    return limit;
  }

  private static when(value: When, name: string): Date {
    if (typeof value === "string") {
      if (!RFC3339.test(value.trim())) throw new InvalidRequestError(`${name}: an RFC 3339 date-time with a time zone`);
      return new Date(value.trim());
    }
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new InvalidRequestError(`${name}: a Date or an RFC 3339 date-time`);
    return value;
  }

  /** @internal (start, end). Default: today (local time), or the last `defaultDays` days. At most 31 days. */
  window(day: Date | string | null | undefined, since: When | null | undefined, until: When | null | undefined, defaultDays?: number): [Date, Date] {
    const has = (v: unknown) => v !== undefined && v !== null;
    if (has(day) && (has(since) || has(until))) throw new InvalidRequestError("Pass day, or since/until, not both");
    if (has(day)) {
      let y: number, m: number, d: number;
      if (typeof day === "string") {
        const mm = DATE_ONLY.exec(day.trim());
        if (!mm) throw new InvalidRequestError("day: a date (YYYY-MM-DD) or a Date");
        [y, m, d] = [Number(mm[1]), Number(mm[2]), Number(mm[3])];
      } else if (day instanceof Date && !Number.isNaN(day.getTime())) {
        [y, m, d] = [day.getFullYear(), day.getMonth() + 1, day.getDate()]; // the local calendar date
      } else {
        throw new InvalidRequestError("day: a date (YYYY-MM-DD) or a Date");
      }
      const start = localMidnight(y, m, d);
      return [start, new Date(localMidnight(y, m, d + 1).getTime() - 1000)];
    }
    const end = has(until) ? Conversations.when(until!, "until") : new Date();
    let start: Date;
    if (has(since)) start = Conversations.when(since!, "since");
    else if (defaultDays) start = new Date(end.getTime() - defaultDays * DAY_MS);
    else start = localMidnight(end.getFullYear(), end.getMonth() + 1, end.getDate());
    if (end.getTime() <= start.getTime()) throw new InvalidRequestError("until must be after since");
    if (end.getTime() - start.getTime() > MAX_WINDOW_DAYS * DAY_MS) throw new InvalidRequestError(`The window is at most ${MAX_WINDOW_DAYS} days`);
    return [start, end];
  }

  private async teamId(team: TeamSelector | null | undefined): Promise<string | null> {
    if (team === undefined || team === null) return null;
    if (typeof team === "object" && typeof team.locationId === "string") return team.locationId;
    if (typeof team === "string" && isUuid(team.trim())) return team.trim().toLowerCase();
    if (typeof team === "string") {
      for (const t of await this.teams()) if (t.name === team) return t.locationId;
    }
    throw new InvalidRequestError(`Unknown team "${String(team)}": use a TeamRef, its location id or its name`);
  }

  private static searchTerm(phone?: string | null, text?: string | null): string | undefined {
    if (phone !== undefined && phone !== null && text !== undefined && text !== null) {
      throw new InvalidRequestError("Pass number or search, not both: the API has one search field");
    }
    const term = phone ?? text;
    if (term === undefined || term === null) return undefined;
    if (typeof term !== "string") throw new InvalidRequestError("number and search: a string");
    const t = term.trim();
    if (t.length > 200) throw new InvalidRequestError("number and search: at most 200 characters");
    if (t.length < 2) throw new InvalidRequestError("search terms need at least 2 characters (shorter ones are ignored by the API)");
    return t;
  }

  private async pages(fetch: (n: number, cursor: string | undefined) => Promise<Page<Row>>, limit: number): Promise<Row[]> {
    const out: Row[] = [];
    let cursor: string | undefined;
    while (out.length < limit) {
      const page = await fetch(Math.min(PAGE, limit - out.length), cursor);
      out.push(...page.items);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return out.slice(0, limit);
  }

  private briefFromRow(row: Rec): CallBrief {
    return new CallBrief({
      id: row.id ?? "",
      when: parseTime(row.call_date),
      direction: row.call_type ?? null,
      status: row.status ?? null,
      durationSeconds: row.duration ?? null,
      callerName: this.maskNm(row.caller_name),
      callerNumber: this.mask(row.caller_number),
      calleeName: this.maskNm(row.callee_name),
      calleeNumber: this.mask(row.callee_number),
      summary: row.summary ?? null,
      taskCount: row.task_count ?? null,
      sentiment: row.sentiment ?? row.sentiment_label ?? null,
      sentimentScore: row.sentiment_score ?? null,
      locationId: row.location_id ?? null,
      link: this.link("call", row.id ?? ""),
    });
  }

  private alertFromRow(row: Rec): AlertBrief {
    return new AlertBrief({
      id: row.id ?? "",
      callId: row.call_id ?? null,
      when: parseTime(row.call_date),
      alerts: [...(row.keywords ?? [])],
      callerName: this.maskNm(row.caller_name),
      callerNumber: this.mask(row.caller_number),
      calleeName: this.maskNm(row.callee_name),
      calleeNumber: this.mask(row.callee_number),
      summary: row.summary ?? null,
      sentiment: row.sentiment ?? row.sentiment_label ?? null,
      sentimentScore: row.sentiment_score ?? null,
      topics: [...(row.topics ?? [])],
      link: this.link("alert", row.id ?? ""),
    });
  }

  private static taskFromRow(row: Rec): TaskBrief {
    return new TaskBrief({
      id: row.id ?? "",
      title: row.title,
      status: row.status,
      dueDate: row.due_date,
      callId: row.call_id,
      description: row.description,
    });
  }

  // ------------------------------------------------------------------ who

  /** Who is signed in, and their teams. (Their own lines are not readable with a user login yet.) */
  async me(): Promise<Me> {
    const me = await this.requireUser();
    const name = me.display_name || [me.first_name, me.last_name].filter(Boolean).join(" ") || null;
    return {
      userId: me.id ?? "",
      email: me.email ?? null,
      name,
      role: me.role ?? null,
      companyId: me.company_id ?? null,
      teams: await this.teams(),
      lines: null,
    };
  }

  /**
   * The teams (locations) this person can see: those with `kind === "team"` first, in name order, then Management
   * (`kind === "management"`) last. Pick "my team" by `kind === "team"`.
   */
  async teams(): Promise<TeamRef[]> {
    await this.requireUser();
    const out: TeamRef[] = [];
    for await (const loc of this.c.account.iterVisibleLocations()) {
      const name: string = (loc as Row).location_name ?? "";
      out.push({ locationId: (loc as Row).id ?? "", name, kind: name.endsWith(" - Management") ? "management" : "team" });
    }
    const rank = (t: TeamRef): number => (t.kind === "team" ? 0 : 1);
    return out.sort((a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  // ------------------------------------------------------------------ calls

  /**
   * Calls, newest first, as briefs. Default: today. The window is at most 31 days and `limit` at most
   * 200. `number` and `search` share the API's one search field: pass one or the other.
   */
  async calls(
    options: { day?: Date | string | null; since?: When | null; until?: When | null; team?: TeamSelector | null; number?: string | null; search?: string | null; limit?: number } = {},
  ): Promise<CallBrief[]> {
    const limit = Conversations.limit(options?.limit ?? 50, MAX_LIMIT);
    const [start, end] = this.window(options?.day, options?.since, options?.until);
    const term = Conversations.searchTerm(options?.number, options?.search);
    checkTeam(options?.team);
    await this.requireUser();
    const lid = await this.teamId(options?.team);
    const rows = await this.pages(
      (n, cursor) => this.c.calls.listCalls({ dateFrom: start, dateTo: end, search: term, locationId: lid ?? undefined, limit: n, cursor } as never),
      limit,
    );
    return rows.map((r) => this.briefFromRow(r));
  }

  /**
   * One call: when, direction, parties, summary, key points, tasks, sentiment, topics and the alerts
   * it raised. No transcript and no recording.
   */
  async brief(callId: string): Promise<CallBrief> {
    callId = idArg(callId, "callId");
    await this.requireUser();
    const data: Rec = unwrap(await this.c.calls.getCall(callId)) ?? {};
    const b = this.briefFromRow(data);
    const analysis = data.analysis ?? {};
    const summ = analysis.summary ?? {};
    b.summary = b.summary ?? summ.text ?? null;
    b.keyPoints = [...(summ.key_points ?? [])];
    b.sentiment = b.sentiment ?? analysis.sentiment?.overall ?? null;
    b.topics = (analysis.topics ?? []).filter((t: Rec) => t && typeof t === "object" && t.name).map((t: Rec) => t.name);
    b.tasks = (data.tasks ?? []).map((t: Rec) => Conversations.taskFromRow({ ...t, call_id: b.id }));
    b.taskCount = data.task_count ?? b.tasks.length;
    if (b.when !== null) {
      const t = b.when;
      const day0 = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
      const page = await this.c.alerts.listAlerts({ dateFrom: day0, dateTo: new Date(day0.getTime() + DAY_MS - 1000), limit: PAGE } as never);
      const names: string[] = [];
      for (const a of page.items as Row[]) {
        if (a.call_id === b.id) for (const k of a.keywords ?? []) if (!names.includes(k)) names.push(k);
      }
      b.alerts = names;
    }
    return b;
  }

  /** The transcript of one call: segments with `time`, `speaker`, `name` and `text`. */
  async transcript(callId: string): Promise<Rec[]> {
    callId = idArg(callId, "callId");
    await this.requireUser();
    const data: Rec = unwrap(await this.c.calls.getCallTranscript(callId)) ?? {};
    return data.transcript ?? [];
  }

  /**
   * A link to the call's audio that expires, or null when the call has no recording. The SDK never
   * downloads the audio. Treat the link as a secret: never log or store it.
   */
  async recordingLink(callId: string): Promise<RecordingLink | null> {
    callId = idArg(callId, "callId");
    await this.requireUser();
    const link = await this.c.intelligence.getRecordingUrl(callId);
    return link.url ? link : null;
  }

  /** Recent briefs for one caller (the last 31 days), for use before a callback. `limit` at most 50. */
  async callerHistory(number: string, options: { limit?: number } = {}): Promise<CallBrief[]> {
    const limit = Conversations.limit(options?.limit ?? 10, MAX_HISTORY);
    if (typeof number !== "string" || !number.trim()) throw new InvalidRequestError("number: a non-empty string");
    const term = Conversations.searchTerm(number, null);
    const [start, end] = this.window(null, null, null, MAX_WINDOW_DAYS);
    await this.requireUser();
    const rows = await this.pages((n, cursor) => this.c.calls.listCalls({ dateFrom: start, dateTo: end, search: term, limit: n, cursor } as never), limit);
    return rows.map((r) => this.briefFromRow(r));
  }

  // ------------------------------------------------------------------ tasks and alerts

  /** Open tasks (up to 200), each with the id of the call it came from. `due`: only tasks due that day. */
  async openTasks(options: { due?: Date | string | null; team?: TeamSelector | null } = {}): Promise<TaskBrief[]> {
    checkDue(options?.due);
    checkTeam(options?.team);
    await this.requireUser();
    const lid = await this.teamId(options?.team);
    const rows = await this.pages(
      (n, cursor) =>
        this.c.tasks.listTasks({ status: "open", dueOn: options?.due ?? undefined, locationId: lid ?? undefined, limit: n, cursor } as never),
      MAX_LIMIT,
    );
    return rows.map((r) => Conversations.taskFromRow(r));
  }

  /**
   * Alerts on this person's teams, newest first. Default: today; at most 31 days and 200 alerts.
   * `status` is refused: filter by status or assignee with `client.alerts.listAlerts`.
   */
  async alerts(options: { since?: When | null; until?: When | null; team?: TeamSelector | null; status?: string | null; limit?: number } = {}): Promise<AlertBrief[]> {
    if (options?.status !== undefined && options.status !== null) {
      throw new InvalidRequestError("status: not a filter of this helper; use client.alerts.listAlerts({ status })");
    }
    const limit = Conversations.limit(options?.limit ?? 50, MAX_LIMIT);
    const [start, end] = this.window(null, options?.since, options?.until);
    checkTeam(options?.team);
    await this.requireUser();
    const lid = await this.teamId(options?.team);
    const rows = await this.pages(
      (n, cursor) => this.c.alerts.listAlerts({ dateFrom: start, dateTo: end, locationId: lid ?? undefined, limit: n, cursor } as never),
      limit,
    );
    return rows.map((r) => this.alertFromRow(r));
  }

  /** One alert with its call brief, or null when this login cannot see it. */
  async alert(alertId: string): Promise<AlertBrief | null> {
    const aid = idArg(alertId, "alertId").toLowerCase();
    await this.requireUser();
    const page = await this.c.alerts.listAlerts({ search: aid, limit: 10 } as never);
    const row = (page.items as Row[]).find((a) => a.id === aid);
    if (row === undefined) return null;
    const out = this.alertFromRow(row);
    if (out.callId) out.call = await this.brief(out.callId);
    return out;
  }

  /**
   * For a manager: one team's counts, alerts, open tasks and briefs (up to 200) for a day or a window of
   * at most 31 days. Default: today.
   */
  async teamView(team: TeamSelector, options: { day?: Date | string | null; since?: When | null; until?: When | null } = {}): Promise<TeamView> {
    if (team === undefined || team === null) throw new InvalidRequestError("team is required");
    checkTeam(team);
    const [start, end] = this.window(options?.day, options?.since, options?.until);
    await this.requireUser();
    const lid = (await this.teamId(team))!;
    const first = await this.c.calls.listCalls({ dateFrom: start, dateTo: end, locationId: lid, limit: PAGE } as never);
    let rows: Row[] = [...first.items];
    if (first.hasMore && first.nextCursor) {
      rows = rows.concat((await this.c.calls.listCalls({ dateFrom: start, dateTo: end, locationId: lid, limit: PAGE, cursor: first.nextCursor } as never)).items as Row[]);
    }
    const raw: Rec = (first.raw as Rec) ?? {};
    const summary: Rec = raw.data && typeof raw.data === "object" ? raw.data.summary ?? {} : {};
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(summary)) if (Number.isInteger(v)) counts[camelKey(k)] = v as number;
    const alerts = await this.pages((n, cursor) => this.c.alerts.listAlerts({ dateFrom: start, dateTo: end, locationId: lid, limit: n, cursor } as never), MAX_LIMIT);
    const tasks = await this.pages((n, cursor) => this.c.tasks.listTasks({ status: "open", locationId: lid, limit: n, cursor } as never), MAX_LIMIT);
    return {
      team: lid,
      since: start,
      until: end,
      counts,
      alerts: alerts.map((a) => this.alertFromRow(a)),
      openTasks: tasks.map((t) => Conversations.taskFromRow(t)),
      briefs: rows.slice(0, MAX_LIMIT).map((r) => this.briefFromRow(r)),
    };
  }

  /**
   * What customers are raising and which topics are rising. Default: the last 7 days; at most 31.
   * Needs Insights Hub access.
   */
  async topics(options: { since?: When | null; until?: When | null; team?: TeamSelector | null } = {}): Promise<TopicsView> {
    const [start, end] = this.window(null, options?.since, options?.until, 7);
    checkTeam(options?.team);
    await this.requireUser();
    const lid = await this.teamId(options?.team);
    const data: Rec = unwrap(await this.c.insights.getInsightsDashboard({ start, end, locationId: lid ?? undefined } as never)) ?? {};
    const stats = data.stats ?? {};
    const rising = (data.trending_topics ?? [])
      .filter((t: Rec) => (t.percentage_change ?? 0) > 0)
      .map((t: Rec) => {
        const { trend_data: _drop, ...rest } = t;
        return camelKeys(rest);
      })
      .sort((a: Rec, b: Rec) => (b.percentageChange ?? 0) - (a.percentageChange ?? 0));
    return {
      since: start,
      until: end,
      calls: { total: stats.total_calls ?? 0, answered: stats.answered_calls ?? 0, unanswered: stats.unanswered_calls ?? 0 },
      topics: (data.topic_call_volumes ?? []).map((t: Rec) => camelKeys(t)),
      rising,
    };
  }

  // ------------------------------------------------------------------ passing on

  /**
   * The id and its page in the app, for passing to another system in place of content. A string is
   * taken as a call id. The link uses the client's `appUrl` (default https://app.intelligence.cloud).
   */
  reference(callOrAlert: CallBrief | AlertBrief | FirstAlertEvent | string): Reference {
    let kind: "call" | "alert";
    let id: string;
    if (brand(callOrAlert, CALL_BRAND)) [kind, id] = ["call", (callOrAlert as CallBrief).id];
    else if (brand(callOrAlert, ALERT_BRAND)) [kind, id] = ["alert", (callOrAlert as AlertBrief).id];
    else if (isFirstAlertEvent(callOrAlert)) [kind, id] = ["alert", (callOrAlert as FirstAlertEvent).alertId];
    else if (typeof callOrAlert === "string" && callOrAlert !== "") [kind, id] = ["call", callOrAlert];
    else throw new InvalidRequestError("reference: a CallBrief, an AlertBrief, a FirstAlertEvent or a call id");
    if (typeof id !== "string" || !ID_RE.test(id)) throw new InvalidRequestError("reference: an id of letters, digits, '-' and '_' (at most 128)");
    return { kind, id, link: this.link(kind, id) };
  }

  /** A typed First Alert event, beside `parseAfterCallEvent`. See `parseFirstAlertEvent`. */
  parseFirstAlertEvent(payload: Parameters<typeof parseFirstAlertEvent>[0]): FirstAlertEvent {
    return parseFirstAlertEvent(payload);
  }
}

function unwrap(body: any): any {
  if (body && typeof body === "object" && "data" in body) {
    const d = body.data;
    if (d && typeof d === "object" && d.attributes && typeof d.attributes === "object") return d.attributes;
    return d;
  }
  return body;
}
