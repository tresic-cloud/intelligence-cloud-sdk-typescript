// Test your integration with no account: a fake Intelligence Cloud API.
//
//     import { FakeAPI } from "@intelligence-cloud/sdk/testing";
//
//     const api = new FakeAPI();
//     const seeded = await api.seedCustomer();             // "Riverbend Auto Group", fictional
//     const admin = api.client({ role: "admin" });
//     await admin.accounts.addBaseUser(seeded.customer, { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" },
//                                      { team: seeded.customer.teams[0]!, line: "2109" });
//
// `FakeAPI.client` returns a real Client, so your code runs unchanged. The fake keeps its state in memory,
// refuses requests the published spec does not define, and has knobs for the failures your code must
// handle. It is supported: its names follow the SDK's version. Names that start with an underscore are
// internal and may change.
import { Client, ConnectorSpec, InvalidRequestError, type Customer, type IntelligenceClientOptions } from "@intelligence-cloud/sdk";
import { OPERATIONS } from "../generated/spec.js";
import { maskedConfig } from "../secrets.js";
import type { OperationSpec, QueryParamRule, ValueRule } from "../spec-types.js";

export const RESELLER = "00000000-0000-4000-8000-0000000000aa";
export const VERTICAL = "00000000-0000-4000-8000-0000000000bb";
const CONNECTOR_TYPES = [{ key: "netsapiens", name: "Documented phone system" }, { key: "examplepbx", name: "Example PBX" }];
const SECRET_WORDS = ["key", "secret", "token", "password"];
const ROLES: Record<string, string> = { admin: "reseller_admin", user: "frontline_user" };
export const CONNECTOR_OUTCOMES = ["active", "connected", "error", "stuck"] as const;
export type ConnectorOutcome = (typeof CONNECTOR_OUTCOMES)[number] | "connecting";
export const NETWORK_FAILURES = ["connect", "read_timeout", "write_timeout", "undecodable", "reset"] as const;
export type NetworkFailure = (typeof NETWORK_FAILURES)[number];

type Rec = Record<string, any>;
type Out = [number, unknown] | Response;

let counter = 0;
/** A fresh fictional id (UUID shaped). */
export function newId(): string {
  counter++;
  const n = counter.toString(16).padStart(12, "0");
  const r = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0");
  return `0193b6c2-${r}-7000-8000-${n}`;
}

/** A value in a field named `url` or `*_url` keeps its scheme and host; the path (which can be the secret) is masked. */
function maskUrl(v: string): string {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)(.*)$/s.exec(v);
  return m ? m[1] + (m[2] ? "/***" : "") : "***";
}

/** The request body as the log keeps it: keys and passwords masked at any depth, webhook addresses without their path. */
function logBody(v: unknown, key = ""): unknown {
  if (Array.isArray(v)) return v.map((x) => logBody(x, key));
  if (v !== null && typeof v === "object") {
    const base = maskedConfig(v) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(base).map(([k, x]) => [k, x === "***" ? x : logBody((v as Record<string, unknown>)[k], k)]));
  }
  if (typeof v === "string" && (key === "url" || key.endsWith("_url"))) return maskUrl(v);
  return v;
}

/** The raw text of each top-level number in a JSON object (JSON.parse turns 2.5e1 into 25, an integer). */
function topLevelNumbers(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let depth = 0;
  let key: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (depth === 1 && key === null) key = JSON.parse(text.slice(i, j + 1)) as string;
      else if (depth === 1) key = null;
      i = j;
    } else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) key = null;
    else if (depth === 1 && key !== null && /[-0-9]/.test(ch)) {
      const m = /^-?[0-9][0-9.eE+-]*/.exec(text.slice(i));
      if (m) out.set(key, m[0]);
      i += (m?.[0].length ?? 1) - 1;
      key = null;
    }
  }
  return out;
}

const res = (type: string, attrs: Rec) => ({ data: { type, attributes: attrs } });
const page = (rows: Rec[], type?: string) => ({
  data: type ? rows.map((r) => ({ type, attributes: r })) : rows,
  pagination: { has_more: false, next_cursor: null, total_count: rows.length },
});
const errorResponse = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ error: { code, message, request_id: "req-fake" } }), { status, headers: { "content-type": "application/json" } });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(status === 204 || body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** One request the fake received (sign-in and token renewal are not logged). */
export interface FakeRequest {
  method: string;
  /** Without the /api/v1 prefix. */
  path: string;
  query: Record<string, string>;
  body: any;
  /** The operationId it matched in the published spec. */
  operation: string | null;
}

/** What `FakeAPI.seedCustomer` built: the customer and the people's ids by email. */
export interface SeededCustomer {
  customer: Customer;
  companyId: string;
  baseUsers: Record<string, string>;
  managers: Record<string, string>;
}

interface Failure {
  /** For a status on token renewal: false (default) answers before the token is used; true after it was rotated. */
  after?: boolean;
  status?: number;
  network?: NetworkFailure;
  method?: string;
  path?: RegExp;
  retryAfter?: number;
}

const opTable = (): { method: string; rx: RegExp; id: string }[] => {
  const rows = Object.entries(OPERATIONS as Record<string, OperationSpec>).map(([id, op]) => ({
    params: (op.path.match(/\{/g) ?? []).length,
    len: op.path.length,
    method: op.method,
    rx: new RegExp("^" + op.path.replace(/\{[^}]+\}/g, "[^/]+") + "$"),
    id,
  }));
  rows.sort((a, b) => a.params - b.params || b.len - a.len);
  return rows;
};

const UUID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})$/;
const INTEGER_RE = /^-?(0|[1-9][0-9]*)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;

function realDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function formatProblem(fmt: string | undefined, value: string): string | null {
  if (fmt === "uuid" && !UUID_RE.test(value)) return "not a UUID";
  if (fmt === "date-time") {
    const m = DATE_TIME_RE.exec(value);
    if (!m) return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? "a date-time needs a time zone" : "not an RFC 3339 date-time";
    const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
    const offOk = m[8] === "Z" || (Number(m[10]) <= 23 && Number(m[11]) <= 59);
    if (!realDate(y, mo, d) || h > 23 || mi > 59 || se > 59 || !offOk) return "not an RFC 3339 date-time";
  }
  if (fmt === "date") {
    const m = DATE_RE.exec(value);
    if (!m || !realDate(Number(m[1]), Number(m[2]), Number(m[3]))) return "not a date (YYYY-MM-DD)";
  }
  return null;
}

function typeOk(t: string, v: unknown): boolean {
  if (t === "string") return typeof v === "string";
  if (t === "integer") return typeof v === "number" && Number.isInteger(v);
  if (t === "number") return typeof v === "number";
  if (t === "boolean") return typeof v === "boolean";
  if (t === "array") return Array.isArray(v);
  if (t === "object") return v !== null && typeof v === "object" && !Array.isArray(v);
  return true;
}

/** Type, enum and format of one JSON value (and of each item of a list, one level down). */
function valueProblem(rule: ValueRule | undefined, value: unknown, items = false): string | null {
  if (!rule || Object.keys(rule).length === 0) return null;
  const types = rule.type === undefined ? [] : typeof rule.type === "string" ? [rule.type] : [...rule.type];
  if (value === null) return !types.length || types.includes("null") ? null : "must not be null";
  if (types.length && !types.some((t) => t !== "null" && typeOk(t, value))) {
    return `must be ${types.filter((t) => t !== "null").join(" or ")}`;
  }
  if (rule.enum && !rule.enum.includes(value)) return `must be one of ${JSON.stringify(rule.enum)}`;
  if (typeof value === "string") {
    const p = formatProblem(rule.format, value);
    if (p) return p;
  }
  if (items && Array.isArray(value) && rule.items) {
    for (const v of value) {
      const p = valueProblem(rule.items, v);
      if (p) return `item ${JSON.stringify(v)}: ${p}`;
    }
  }
  return null;
}

/** A query value as sent (text) against its published parameter. */
function queryProblem(q: QueryParamRule, raw: string): string | null {
  const isArray = q.type === "array";
  const values = isArray ? raw.split(",") : [raw];
  const item: { type?: string; enum?: readonly unknown[]; format?: string; minimum?: number; maximum?: number } = isArray ? q.items ?? {} : q;
  for (const v of values) {
    if (item.type === "integer") {
      if (!INTEGER_RE.test(v)) return "must be a whole number";
      const n = Number(v);
      if ((item.minimum !== undefined && n < item.minimum) || (item.maximum !== undefined && n > item.maximum)) {
        return `must be from ${item.minimum} to ${item.maximum}`;
      }
      continue;
    }
    if (item.type === "boolean" && v !== "true" && v !== "false") return 'must be "true" or "false"';
    if (item.enum && !item.enum.includes(v)) return `must be one of ${JSON.stringify(item.enum)}`;
    const p = formatProblem(item.format, v);
    if (p) return p;
  }
  return null;
}

interface Req {
  method: string;
  /** Without the /api/v1 prefix. */
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: any;
}
type Handler = (req: Req, body: any, ...ids: string[]) => Out;

/**
 * An in-memory Intelligence Cloud API for tests and CI. Use `client()` to get a real `Client` wired to it.
 *
 * It behaves like the API where it matters to callers: products, groups and alert email preferences are
 * per location; number mappings are company-wide with one extension per location (409 otherwise); new
 * users start with alert email on; connectors settle in the background; a duplicate email is 409; access
 * tokens expire and are renewed; and sending a refresh token a second time ends every session of that
 * login, as on the platform (the old access token stops working; the next call signs in).
 *
 * Strict mode (`strict: true`, the default) refuses, with the API's error shape: a path or method the
 * published spec does not define (404); a query parameter it does not define, or a query value of the
 * wrong type, outside its enum or not in its format (400); a body missing a required top-level field, with
 * a top-level field the spec does not define, or with a top-level field of the wrong JSON type, outside its
 * enum or not in its format; for a list, each item's type, enum and format (422). It does not check nested
 * objects, rules that join several fields, or how the platform searches and sorts; its data is simpler than
 * the platform's. Run once against a test company before release.
 *
 * Supported surface (everything else is internal and may change): the constructor, `client`,
 * `seedCustomer`, `seedCalls`, `connectorOutcome`, `failNext`, `failWrite`, `networkDown`, `rateLimit`,
 * `expireAccessTokens`, the request log (`requests`, `writes`, `writesSince`, `count`, `resetLog`,
 * `authLog`) and the readers `products`, `numbers`, `faNumbers`, `ihNumbers`, `groupMembers`.
 */
export class FakeAPI {
  /** Every request so far, oldest first (sign-in and token renewal are not logged). */
  readonly requests: FakeRequest[] = [];
  /** What a new connector turns into: `active`, `connected`, `error`, or `stuck` (never settles). */
  connectorOutcome: ConnectorOutcome;

  /** @internal */ _authLog: [string, string][] = [];
  /** @internal */ _companies = new Map<string, any>();
  /** @internal */ _locations = new Map<string, any>();
  /** @internal */ _groups = new Map<string, any>();
  /** @internal */ _rules = new Map<string, any>();
  /** @internal */ _connectors = new Map<string, any>();
  /** @internal */ _ihSetup = new Map<string, any>();
  /** @internal */ _ihConfig = new Map<string, boolean>();
  /** @internal */ _faConfig = new Map<string, any>();
  /** @internal */ _users = new Map<string, any>();
  /** @internal */ _mappings = new Map<string, any[]>();
  /** @internal */ _emailPrefs = new Map<string, any>();
  /** @internal */ _invitations: string[] = [];
  /** @internal */ _afterCallHooks = new Map<string, any>();
  /** @internal */ _domains = new Map<string, Rec[]>();
  /** @internal */ _secretsSent: Rec[] = [];
  /** @internal */ _meExtra: Rec = {};
  /** @internal */ _visibleLocations: Rec[] = [];
  /** @internal */ _callRows: Rec[] = [];
  /** @internal */ _callDetails = new Map<string, any>();
  /** @internal */ _alertRows: Rec[] = [];
  /** @internal */ _taskRows: Rec[] = [];
  /** @internal */ _insights: Rec = {};
  /** @internal */ _role: string;
  private readonly _strict: boolean;
  private _clockN = 0;
  private _access = new Map<string, [string, string]>(); // live access token -> [role, email]
  private _refresh = new Map<string, [string, string]>(); // unused refresh token -> [role, email]
  private _usedRefresh = new Map<string, string>(); // used refresh token -> email
  private _logins = new Map<string, string>(); // email -> role
  private _tokenN = 0;
  private _requestRole: string;
  private _failAt: [number, number] | null = null; // [writes left before the failing one, status]
  private _nextFailures: Failure[] = [];
  private _down = false;
  private _limited: [number, number] = [0, 0];
  private readonly _ops = opTable();
  private readonly _routes: [string, RegExp, Handler][] = [];

  constructor(options: { connectorOutcome?: ConnectorOutcome; role?: "admin" | "user"; strict?: boolean } = {}) {
    const outcome = options.connectorOutcome ?? "active";
    if (![...CONNECTOR_OUTCOMES, "connecting"].includes(outcome)) {
      throw new InvalidRequestError(`connectorOutcome: one of ${JSON.stringify(CONNECTOR_OUTCOMES)}`);
    }
    this.connectorOutcome = outcome;
    this._role = ROLES[options.role ?? "admin"] ?? options.role ?? "reseller_admin";
    this._requestRole = this._role;
    this._strict = options.strict ?? true;
    this._register();
  }

  /** The fake holds connector keys and passwords in its state: it prints as a summary, never as that state. */
  toJSON(): unknown {
    return { fake: "FakeAPI", requests: this.requests.length, users: this._users.size, connectors: this._connectors.size };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `FakeAPI ${JSON.stringify(this.toJSON())}`;
  }

  // ------------------------------------------------------------------ public surface

  /**
   * A real Client wired to this fake. `role`: "admin" (an administrator login) or "user" (a person's own
   * login); default the role given to FakeAPI. Other options go to Client, for example `maskNumbers: false`.
   * Waits (retries, connector checks) do not sleep unless you pass `sleep`.
   */
  client(options: { role?: "admin" | "user" } & Omit<IntelligenceClientOptions, "email" | "password" | "fetch"> = {}): Client {
    const { role, ...rest } = options as { role?: string } & Record<string, unknown>;
    if ("fetch" in rest) throw new InvalidRequestError("FakeAPI.client() wires the fake as fetch: do not pass fetch");
    if (role !== undefined && !(role in ROLES) && !Object.values(ROLES).includes(role)) {
      throw new InvalidRequestError('role: "admin" or "user"');
    }
    const r = role ? ROLES[role] ?? role : this._role;
    const email = `${r === "reseller_admin" ? "admin" : "user"}.${this._logins.size + 1}@example.com`;
    this._logins.set(email, r);
    return new Client({ sleep: async () => {}, random: () => 0.5, ...rest, email, password: "fake-password", fetch: this.fetch } as IntelligenceClientOptions);
  }

  /** Every write request so far as `[method, path]`, oldest first. */
  get writes(): [string, string][] {
    return this.writesSince(0);
  }

  /** The writes after `start` (an index into `requests`, e.g. `api.requests.length`). */
  writesSince(start = 0): [string, string][] {
    return this.requests.slice(start).filter((r) => r.method !== "GET").map((r) => [r.method, r.path]);
  }

  /**
   * Sign-in and token renewal, oldest first: `["login" | "refresh" | "refresh_reused", email]`.
   * "refresh_reused" means a used refresh token was sent again and every session of that login ended.
   */
  get authLog(): [string, string][] {
    return [...this._authLog];
  }

  /** How many requests matched `method` and the path pattern (a regex without /api/v1, anchored). */
  count(method: string, pattern: string | RegExp): number {
    const rx = typeof pattern === "string" ? new RegExp("^" + pattern + "$") : pattern;
    return this.requests.filter((r) => r.method === method && rx.test(r.path)).length;
  }

  /** Forget the request log and the auth log (state is kept). */
  resetLog(): void {
    this.requests.length = 0;
    this._authLog.length = 0;
  }

  /** Make the `nth` write from now (1 = the next one) fail once with `status`. */
  failWrite(nth = 1, status = 400): void {
    if (!Number.isInteger(nth) || nth < 1) throw new InvalidRequestError("nth: 1 or more");
    this._failAt = [nth - 1, status];
  }

  /**
   * Make the next request that matches `method` and the path pattern `path` (without /api/v1; sign-in is
   * "/auth/login", renewal "/auth/refresh") fail once: with HTTP `status`, or with a `network` failure:
   * "connect" (never left), "read_timeout", "write_timeout" or "reset" (left, no answer), or "undecodable" (an
   * answer that cannot be read). A status answers before the platform acts (a renewal's token is
   * not used); with `afterProcessing: true` it answers after the token was rotated, as a gateway error would. A
   * renewal that fails with a network failure other than "connect" has used its refresh token.
   */
  failNext(options: { status?: number; network?: NetworkFailure; method?: string; path?: string; retryAfter?: number; afterProcessing?: boolean }): void {
    const { status, network, method, path, retryAfter, afterProcessing } = options ?? {};
    if (afterProcessing !== undefined && typeof afterProcessing !== "boolean") throw new InvalidRequestError("afterProcessing: true or false");
    if ((status === undefined) === (network === undefined)) throw new InvalidRequestError("failNext: give status or network");
    if (network !== undefined && !NETWORK_FAILURES.includes(network)) {
      throw new InvalidRequestError(`network: one of ${JSON.stringify(NETWORK_FAILURES)}`);
    }
    this._nextFailures.push({ status, network, method, path: path ? new RegExp("^" + path + "$") : undefined, retryAfter, after: afterProcessing === true });
  }

  /** Every request fails as if there were no network (the client throws NetworkError). */
  networkDown(down = true): void {
    this._down = down;
  }

  /** The next `count` requests (sign-in included) answer 429 with `Retry-After`. */
  rateLimit(count = 1, retryAfter = 1): void {
    this._limited = [count, retryAfter];
  }

  /** Every access token stops working, as when they expire: the next call renews its token. */
  expireAccessTokens(): void {
    this._access.clear();
  }

  // ------------------------------------------------------------------ plumbing

  private _on(method: string, pattern: string, fn: Handler): void {
    this._routes.push([method, new RegExp("^" + pattern.replace(/\{\}/g, "([^/]+)") + "$"), fn]);
  }

  private _operation(method: string, path: string): string | null {
    for (const o of this._ops) if (o.method === method && o.rx.test(path)) return o.id;
    return null;
  }

  private _checkStrict(opId: string | null, method: string, path: string, query: URLSearchParams, body: any, numbers: Map<string, string> = new Map()): Response | null {
    if (opId === null) return errorResponse(404, "NOT_FOUND", `${method} ${path} is not in the published API`);
    const op = (OPERATIONS as Record<string, OperationSpec>)[opId]!;
    const rules = new Map(op.query.map((q) => [q.name, q]));
    const unknown = [...new Set(query.keys())].filter((k) => !rules.has(k)).sort();
    if (unknown.length) return errorResponse(400, "VALIDATION_ERROR", `Unknown query parameter(s): ${unknown.join(", ")}`);
    for (const [name, value] of query.entries()) {
      const p = queryProblem(rules.get(name)!, value);
      if (p) return errorResponse(400, "VALIDATION_ERROR", `${name}: ${p}`);
    }
    if (op.hasBody) {
      if (body === undefined || body === null) {
        if (op.bodyRequired) return errorResponse(422, "VALIDATION_ERROR", "A request body is required");
      } else {
        if (typeof body !== "object" || Array.isArray(body)) return errorResponse(422, "VALIDATION_ERROR", "The body must be a JSON object");
        const rule = op.body;
        if (rule) {
          const missing = rule.required.filter((k) => !(k in body));
          if (missing.length) return errorResponse(422, "VALIDATION_ERROR", `Missing required field(s): ${missing.join(", ")}`);
          const props = rule.properties;
          const extra = Object.keys(props).length ? Object.keys(body).filter((k) => !(k in props)).sort() : [];
          if (extra.length) return errorResponse(422, "VALIDATION_ERROR", `Unknown field(s): ${extra.join(", ")}`);
          for (const [name, value] of Object.entries(body)) {
            const raw = numbers.get(name);
            const p = raw !== undefined && /[.eE]/.test(raw) && [props[name]?.type ?? []].flat().includes("integer") ? "must be integer" : valueProblem(props[name], value, true);
            if (p) return errorResponse(422, "VALIDATION_ERROR", `${name}: ${p}`);
          }
        }
      }
    }
    return null;
  }

  /** @internal */
  _issue(role: string, email: string): Rec {
    this._tokenN++;
    const access = `fake-access-${this._tokenN}`;
    const refresh = `fake-refresh-${this._tokenN}`;
    this._access.set(access, [role, email]);
    this._refresh.set(refresh, [role, email]);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 899, user: { id: newId(), role } };
  }

  private _endSessions(email: string): void {
    for (const table of [this._access, this._refresh]) for (const [t, [, e]] of [...table]) if (e === email) table.delete(t);
  }

  /** Use a refresh token once. A second use ends every session of its login. */
  private _useRefresh(token: unknown): [string, string] | null {
    const t = String(token);
    const owner = this._refresh.get(t);
    if (owner) {
      this._refresh.delete(t);
      this._usedRefresh.set(t, owner[1]);
      return owner;
    }
    const email = this._usedRefresh.get(t);
    if (email !== undefined) {
      this._authLog.push(["refresh_reused", email]);
      this._endSessions(email);
    }
    return null;
  }

  private _takeFailure(method: string, path: string): Failure | null {
    const i = this._nextFailures.findIndex((f) => (!f.method || f.method === method) && (!f.path || f.path.test(path)));
    return i < 0 ? null : this._nextFailures.splice(i, 1)[0]!;
  }

  private _failureResponse(f: Failure): Response {
    // the shapes Node's fetch (undici) gives: TypeError "fetch failed" whose cause is the underlying error
    const fail = (name: string, code: string, message: string, extra: Record<string, unknown> = {}): never => {
      const cause = Object.assign(new Error(message), { name, code, ...extra });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    };
    if (f.network === "connect") fail("Error", "ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443", { errno: -111, syscall: "connect", address: "127.0.0.1", port: 443 });
    if (f.network === "read_timeout") fail("HeadersTimeoutError", "UND_ERR_HEADERS_TIMEOUT", "Headers Timeout Error");
    if (f.network === "write_timeout") fail("SocketError", "UND_ERR_SOCKET", "other side closed");
    if (f.network === "reset") fail("Error", "ECONNRESET", "read ECONNRESET", { errno: -104, syscall: "read" });
    if (f.network === "undecodable") {
      return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 200 });
    }
    const headers: Record<string, string> = f.retryAfter !== undefined ? { "retry-after": String(f.retryAfter) } : {};
    return json(f.status!, { error: { code: "FAKE_FAILURE", message: "Failed on purpose by FakeAPI.failNext", request_id: "req-fake" } }, headers);
  }

  /** The fetch the client uses. @internal */
  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    if (this._down) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED", errno: -111, syscall: "connect", address: "127.0.0.1", port: 443 }) });
    const [count, retryAfter] = this._limited;
    if (count > 0) {
      this._limited = [count - 1, retryAfter];
      return json(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } }, { "retry-after": String(retryAfter) });
    }
    const full = url.pathname;
    const path = full.startsWith("/api/v1") ? full.slice("/api/v1".length) : full;
    const failure = this._takeFailure(method, path);
    if (failure && failure.network === "connect") return this._failureResponse(failure); // never left: nothing happens on the server
    let body: any;
    try {
      body = init.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      return errorResponse(400, "VALIDATION_ERROR", "The body is not JSON");
    }
    const headers = new Headers(init.headers as HeadersInit);
    const opId = this._operation(method, path);
    if (this._strict) {
      const refused = this._checkStrict(opId, method, path, url.searchParams, body, init.body ? topLevelNumbers(String(init.body)) : undefined);
      if (refused) return refused;
    } else if (opId === null) {
      return errorResponse(501, "NOT_IMPLEMENTED", `${method} ${path} is not served by this fake`);
    }
    if (path === "/auth/login") {
      if (failure) return this._failureResponse(failure);
      const email = body?.email;
      const role = this._logins.get(email) ?? this._role;
      this._authLog.push(["login", String(email)]);
      return json(200, this._issue(role, String(email)));
    }
    if (path === "/auth/refresh") {
      if (failure && failure.status !== undefined && !failure.after) return this._failureResponse(failure); // before processing: nothing is used
      const owner = this._useRefresh(body?.refresh_token);
      let issued: Rec | null = null;
      if (owner) {
        this._authLog.push(["refresh", owner[1]]);
        issued = this._issue(owner[0], owner[1]);
      }
      if (failure) return this._failureResponse(failure); // the token is used already
      if (!owner) return errorResponse(401, "UNAUTHORIZED", "Invalid refresh token");
      return json(200, issued);
    }
    if (path === "/auth/logout") return json(204, undefined);
    const token = (headers.get("authorization") ?? "").replace("Bearer ", "");
    const who = this._access.get(token);
    if (!who) return errorResponse(401, "UNAUTHORIZED", "The access token is not valid");
    this._requestRole = who[0];
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => (query[k] = v));
    this.requests.push({ method, path, query, body: logBody(body), operation: opId });
    if (failure) return this._failureResponse(failure);
    if (method !== "GET" && this._failAt) {
      const [left, status] = this._failAt;
      if (left === 0) {
        this._failAt = null;
        return errorResponse(status, "FAKE_FAILURE", "Failed on purpose by FakeAPI.failWrite");
      }
      this._failAt = [left - 1, status];
    }
    const req: Req = { method, path, query: url.searchParams, headers, body };
    for (const [m, rx, fn] of this._routes) {
      const hit = rx.exec(path);
      if (hit && m === method) {
        let out: Out;
        try {
          out = fn(req, body, ...hit.slice(1));
        } catch (e) {
          if (e instanceof TypeError) return errorResponse(404, "NOT_FOUND", "Not found"); // a missing record
          throw e;
        }
        if (out instanceof Response) return out;
        return json(out[0], out[1]);
      }
    }
    return errorResponse(501, "NOT_IMPLEMENTED", `${opId ?? path} is published but this fake does not serve it yet`);
  };

  // ------------------------------------------------------------------ seed data (fictional)

  /**
   * Build "Riverbend Auto Group" through the account layer: `teams` teams with connectors, the Management
   * location, groups and the Low Sentiment alert (the phrase alerts stay pending: the fake holds no phrase
   * lists). With `people`, two Base Users per team and one Base Manager on every team. The request log is
   * cleared afterwards.
   */
  async seedCustomer(options: { teams?: number; people?: boolean } = {}): Promise<SeededCustomer> {
    const teams = options.teams ?? 1;
    const people = options.people ?? true;
    const outcome = this.connectorOutcome;
    this.connectorOutcome = "active";
    try {
      const acc = this.client({ role: "admin" }).accounts;
      const teamSpec = (i: number) => ({
        name: i === 0 ? "Riverbend - Main" : `Riverbend - Team ${i + 1}`,
        street: `${100 + i} River Rd`, city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers",
      });
      const conn = async (i: number) =>
        ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", `riverbend${i + 1}.example.com`, "example-key");
      const cust = await acc.createCustomer({
        companyName: "Riverbend Auto Group",
        admin: { email: "pat.lee@example.com", firstName: "Pat", lastName: "Lee", phoneNumber: "+15555550100" },
        team: teamSpec(0), connector: await conn(0), mfaOff: true,
      });
      for (let i = 1; i < teams; i++) await acc.addTeam(cust, teamSpec(i), await conn(i));
      const seeded: SeededCustomer = { customer: cust, companyId: cust.companyId, baseUsers: {}, managers: {} };
      if (people) {
        for (const [i, t] of cust.teams.entries()) {
          for (const j of [1, 2]) {
            const email = `base.user${i + 1}${j}@example.com`;
            const m = await acc.addBaseUser(cust, { email, firstName: "Base", lastName: `User ${i + 1}${j}` }, { team: t, line: `2${String(i + 1).padStart(2, "0")}${j}`, invite: false });
            seeded.baseUsers[email] = m.userId;
          }
        }
        const mgr = await acc.addBaseManager(cust, { email: "dana.cho@example.com", firstName: "Dana", lastName: "Cho" }, { teams: [...cust.teams], line: "2001", invite: false });
        seeded.managers["dana.cho@example.com"] = mgr.userId;
      }
      this._visibleLocations = [...(cust.management ? [cust.management] : []), ...cust.teams].map((t) => ({ id: t.locationId, location_name: t.name }));
      return seeded;
    } finally {
      this.connectorOutcome = outcome;
      this.resetLog();
    }
  }

  /**
   * Add `n` fictional calls (today, or on `day`) for user logins to read, each with a detail record, an
   * open task and, for every other call, an "Upset Customer" alert. Callers use 555-01xx numbers. Returns
   * the call ids, newest first.
   */
  seedCalls(n = 3, options: { locationId?: string; day?: Date | string; alerts?: boolean; tasks?: boolean } = {}): string[] {
    const { alerts = true, tasks = true } = options;
    const names = ["Morgan Diaz", "Riley Park", "Avery Lane", "Jamie Fox", "Quinn Hale"];
    const lid = options.locationId ?? this._visibleLocations[this._visibleLocations.length - 1]?.id ?? newId();
    if (!this._visibleLocations.length) this._visibleLocations = [{ id: lid, location_name: "Riverbend - Main" }];
    let base: Date;
    if (options.day === undefined) base = new Date(Date.now() - 5 * 60_000);
    else {
      const d = typeof options.day === "string" ? options.day.split("-").map(Number) : [options.day.getFullYear(), options.day.getMonth() + 1, options.day.getDate()];
      base = new Date(d[0]!, d[1]! - 1, d[2]!, 12, 0, 0);
    }
    const ids: string[] = [];
    const newCalls: Rec[] = [];
    const newTasks: Rec[] = [];
    const newAlerts: Rec[] = [];
    for (let i = 0; i < n; i++) {
      const cid = newId();
      const when = new Date(base.getTime() - i * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
      const row: Rec = {
        id: cid, call_date: when, call_type: "inbound", status: "completed", duration: 120 + i,
        caller_name: names[i % names.length], caller_number: `+1555555${String(100 + (i % 100)).padStart(4, "0")}`,
        callee_name: "Riverbend front desk", callee_number: "2101", location_id: lid,
        summary: "The caller asked about a service appointment.", sentiment: "neutral", sentiment_score: 0, task_count: tasks ? 1 : 0,
      };
      newCalls.push(row);
      this._callDetails.set(cid, {
        ...row,
        analysis: { summary: { text: row.summary, key_points: ["Asked about an appointment"], action_items: ["Call back"] }, sentiment: { overall: "neutral" }, topics: [{ name: "Service" }] },
        tasks: tasks ? [{ id: newId(), title: "Call back", status: "pending", due_date: null }] : [],
      });
      if (tasks) newTasks.push({ id: newId(), title: "Call back", status: "pending", due_date: null, call_id: cid, location_id: lid });
      if (alerts && i % 2 === 0) {
        newAlerts.push({
          id: newId(), call_id: cid, call_date: when, caller_name: row.caller_name, caller_number: row.caller_number,
          callee_name: row.callee_name, callee_number: row.callee_number, summary: row.summary, sentiment: "negative",
          sentiment_score: -30, keywords: ["Upset Customer"], topics: [],
        });
      }
      ids.push(cid);
    }
    this._callRows.unshift(...newCalls); // newest first, as the API lists them
    this._taskRows.unshift(...newTasks);
    this._alertRows.unshift(...newAlerts);
    return ids;
  }

  // ------------------------------------------------------------------ state readers (for assertions)

  /** @internal */
  _tick(): string {
    this._clockN++;
    return `2026-11-01T00:00:${String(this._clockN).padStart(2, "0")}Z`;
  }

  private _locationUsers(lid: string): Rec[] {
    return [...this._users.values()].filter((u) => u._locations.includes(lid));
  }

  /** The products a user has at a location. */
  products(uid: string, lid: string): Set<string> {
    const u = this._users.get(uid)!;
    if (!u._products.has(lid)) u._products.set(lid, new Set());
    return u._products.get(lid);
  }

  /** The numbers mapped to a user (on one connector, or on all). */
  numbers(uid: string, connectorId?: string): string[] {
    return (this._mappings.get(uid) ?? []).filter((m) => connectorId === undefined || m.connector_id === connectorId).flatMap((m) => m.monitored_numbers);
  }

  /** The lines First Alert watches at a location. */
  faNumbers(lid: string): string[] {
    return (this._faConfig.get(lid)?.connector_mappings ?? []).flatMap((m: Rec) => m.monitored_numbers);
  }

  /** The lines Insights Hub covers at a location. */
  ihNumbers(lid: string): string[] {
    return (this._ihSetup.get(lid)?.connector_mappings ?? []).flatMap((m: Rec) => m.monitored_numbers);
  }

  /** The user ids in the named group at a location. */
  groupMembers(lid: string, name: string): string[] {
    return [...this._groups.values()].find((g) => g.location_id === lid && g.group_name === name)?.members ?? [];
  }

  // ------------------------------------------------------------------ routes

  private _paged(req: Req, rows: Rec[], key: string, summary: Rec): Out {
    const limit = Number(req.query.get("limit") || 50);
    const start = Number(req.query.get("cursor") || 0);
    const more = start + limit < rows.length;
    return [200, { data: { [key]: rows.slice(start, start + limit), summary }, meta: { has_more: more, next_cursor: more ? String(start + limit) : null, limit } }];
  }

  private _userAttrs(u: Rec): Rec {
    return {
      id: u.id, company_id: u.company_id, email: u.email, role: u.role, status: u.status,
      first_name: u.first_name, last_name: u.last_name,
      locations: u._locations.map((x: string) => ({ location_id: x })), invited_at: u.invited_at ?? null,
      ...(u.department ? { department: u.department } : {}),
    };
  }

  private _locUser(u: Rec, lid: string): Rec {
    return {
      id: u.id, email: u.email, role: u.role, status: u.status, location_id: lid,
      enabled_products: [...(u._products.get(lid) ?? [])].sort(),
      groups: [...this._groups.values()].filter((g) => g.location_id === lid && g.members.includes(u.id)).map((g) => g.group_name),
    };
  }

  private _register(): void {
    const api = this;
    const miss = (): never => {
      throw new TypeError("missing record");
    };
    const get = <T>(m: Map<string, T>, k: string): T => m.get(k) ?? miss();
    const conflict = (message: string): Out => [409, { error: { code: "CONFLICT", message } }];

    this._on("GET", "/me", () => [200, { data: { id: newId(), role: api._requestRole, reseller_id: api._requestRole !== "frontline_user" ? RESELLER : null, user_type: api._requestRole !== "frontline_user" ? "reseller_user" : "company_user", unexpected_field: "redacted", ...api._meExtra } }]);
    this._on("GET", "/connector-types", () => [200, { data: CONNECTOR_TYPES }]);
    this._on("GET", "/verticals", () => [200, { data: [{ id: VERTICAL, key: "service-providers", name: "Service providers" }] }]);

    // companies
    this._on("GET", "/resellers/{}/companies", (req) => {
      const q = (req.query.get("search") ?? "").toLowerCase();
      const rows = [...api._companies.values()].filter((c) => c.company_name.toLowerCase().startsWith(q));
      return [200, { data: rows.map((c) => ({ type: "company", attributes: c })), has_more: false, next_cursor: null, total_count: rows.length }];
    });
    this._on("POST", "/resellers/{}/companies", (_r, body, rid) => {
      const cid = newId();
      const c = { ...body, id: cid, reseller_id: rid, is_active: true, mfa_enforced: true };
      api._companies.set(cid, c);
      return [201, { data: { type: "company", attributes: c }, invited_user: { id: newId(), email: body.primary_admin_contact_email } }];
    });
    this._on("GET", "/companies/{}", (_r, _b, cid) => (api._companies.has(cid) ? [200, res("company", api._companies.get(cid)!)] : [404, { error: {} }]));
    this._on("PATCH", "/companies/{}", (_r, body, cid) => {
      Object.assign(get(api._companies, cid), body);
      return [200, res("company", api._companies.get(cid)!)];
    });
    this._on("POST", "/companies/{}/deactivate", (_r, _b, cid) => {
      const c = get(api._companies, cid);
      if (!c.is_active) return conflict("Company is already inactive");
      c.is_active = false;
      return [200, res("company", c)];
    });
    this._on("POST", "/companies/{}/reactivate", (_r, _b, cid) => {
      const c = get(api._companies, cid);
      c.is_active = true;
      return [200, res("company", c)];
    });
    this._on("GET", "/locations/{}/after-call/automation", (_r, _b, lid) => [200, { data: api._afterCallHooks.get(lid) ?? null }]);
    this._on("PUT", "/locations/{}/after-call/automation", (_r, body, lid) => {
      api._afterCallHooks.set(lid, { webhook_url: body.webhook_url, enabled: body.enabled ?? true });
      return [200, { data: api._afterCallHooks.get(lid) }];
    });
    this._on("POST", "/companies/{}/domains", (_r, body, cid) => {
      const d = { id: "dom-1", domain: body.domain, status: "pending", verification: { type: "TXT", name: "_ic-verify." + body.domain, value: "abc" } };
      api._domains.set(cid, [...(api._domains.get(cid) ?? []), d]);
      return [201, { data: d }];
    });
    this._on("GET", "/companies/{}/domains", (_r, _b, cid) => [200, { data: api._domains.get(cid) ?? [] }]);

    // locations
    this._on("GET", "/companies/{}/locations", (req, _b, cid) => {
      const q = (req.query.get("search") ?? "").toLowerCase();
      return [200, page([...api._locations.values()].filter((x) => x.company_id === cid && x.location_name.toLowerCase().includes(q)), "location")];
    });
    this._on("POST", "/companies/{}/locations", (_r, body, cid) => {
      const lid = newId();
      api._locations.set(lid, { ...body, id: lid, company_id: cid, is_active: true, created_at: api._tick() });
      return [201, res("location", api._locations.get(lid)!)];
    });
    this._on("GET", "/companies/{}/locations/{}", (_r, _b, _c, lid) => [200, res("location", get(api._locations, lid))]);
    this._on("PATCH", "/companies/{}/locations/{}", (_r, body, _c, lid) => {
      Object.assign(get(api._locations, lid), body);
      return [200, res("location", api._locations.get(lid)!)];
    });

    // groups
    this._on("GET", "/locations/{}/user-groups", (req, _b, lid) => {
      const q = (req.query.get("search") ?? "").toLowerCase();
      const rows = [...api._groups.values()].filter((g) => g.location_id === lid && g.group_name.toLowerCase().includes(q)).map(({ members: _m, ...g }) => g);
      return [200, page(rows, "user_group")];
    });
    this._on("POST", "/locations/{}/user-groups", (_r, body, lid) => {
      const gid = newId();
      api._groups.set(gid, { id: gid, location_id: lid, group_name: body.group_name, members: [] });
      return [201, res("user_group", api._groups.get(gid)!)];
    });
    this._on("GET", "/locations/{}/user-groups/{}", (_r, _b, _l, gid) => {
      const g = get(api._groups, gid);
      return [200, res("user_group", { ...g, members: g.members.map((m: string) => ({ id: m })) })];
    });
    const membership = (lid: string, uid: string): Out => [
      200,
      { data: [...api._groups.values()].filter((g) => g.location_id === lid).map((g) => ({ id: g.id, name: g.group_name, is_member: g.members.includes(uid) })) },
    ];
    this._on("GET", "/locations/{}/users/{}/group-membership", (_r, _b, lid, uid) => membership(lid, uid));
    this._on("PUT", "/locations/{}/users/{}/group-membership", (_r, body, lid, uid) => {
      for (const g of api._groups.values()) {
        if (g.location_id !== lid) continue;
        const want = body.group_ids.includes(g.id);
        if (want && !g.members.includes(uid)) g.members.push(uid);
        if (!want && g.members.includes(uid)) g.members.splice(g.members.indexOf(uid), 1);
      }
      return membership(lid, uid);
    });

    // rules
    this._on("GET", "/locations/{}/first-alert/rules", (_r, _b, lid) => [200, page([...api._rules.values()].filter((r) => r.location_id === lid).map(({ triggers: _t, ...r }) => r), "first_alert_rule")]);
    this._on("POST", "/locations/{}/first-alert/rules", (_r, body, lid) => {
      const rid = newId();
      const { group_ids, ...rest } = body;
      api._rules.set(rid, { ...rest, id: rid, location_id: lid, groups: (group_ids ?? []).map((g: string) => ({ id: g })) });
      return [201, res("first_alert_rule", api._rules.get(rid)!)];
    });
    this._on("GET", "/locations/{}/first-alert/rules/{}", (_r, _b, _l, rid) => [200, res("first_alert_rule", get(api._rules, rid))]);
    this._on("PATCH", "/locations/{}/first-alert/rules/{}", (_r, body, _l, rid) => {
      const r = get(api._rules, rid);
      const { group_ids, ...rest } = body;
      if (group_ids) r.groups = group_ids.map((g: string) => ({ id: g }));
      Object.assign(r, rest);
      return [200, res("first_alert_rule", r)];
    });

    // connectors
    this._on("GET", "/locations/{}/connectors", (_r, _b, lid) => [200, page([...api._connectors.values()].filter((c) => c.location_id === lid).map(({ config: _c, ...c }) => c))]);
    this._on("POST", "/locations/{}/connectors", (_r, body, lid) => {
      const cid = newId();
      api._secretsSent.push({ ...body.config });
      const pub = Object.fromEntries(Object.entries(body.config).filter(([k]) => !SECRET_WORDS.some((w) => k.toLowerCase().includes(w))));
      api._connectors.set(cid, { id: cid, location_id: lid, name: body.name, type: body.type, status: "connecting", _polls: 0, config: { ...pub, unexpected_field: "redacted" } });
      return [202, { data: api._connectors.get(cid) }];
    });
    this._on("GET", "/locations/{}/connectors/{}", (_r, _b, _l, cid) => {
      const c = get(api._connectors, cid);
      c._polls++;
      if (c.status === "connecting" && c._polls >= 2 && api.connectorOutcome !== "stuck" && api.connectorOutcome !== "connecting") {
        c.status = api.connectorOutcome;
        if (c.status === "error") {
          c.state_reason = "invalid_permissions";
          c.status_message = "The key was refused.";
        }
      }
      if (c.status === "deactivating") c.status = "inactive";
      return [200, { data: c }];
    });
    this._on("PATCH", "/locations/{}/connectors/{}", (_r, body, _l, cid) => {
      const c = get(api._connectors, cid);
      if ("name" in body) c.name = body.name;
      if ("config" in body) {
        api._secretsSent.push({ ...body.config });
        Object.assign(c.config, Object.fromEntries(Object.entries(body.config).filter(([k]) => !SECRET_WORDS.some((w) => k.toLowerCase().includes(w)))));
        c._key = body.config.api_key;
      }
      return [200, { data: c }];
    });
    this._on("POST", "/locations/{}/connectors/{}/deactivate", (_r, _b, _l, cid) => {
      get(api._connectors, cid).status = "deactivating";
      return [202, { data: api._connectors.get(cid) }];
    });
    this._on("POST", "/locations/{}/connectors/{}/reactivate", (_r, _b, _l, cid) => {
      Object.assign(get(api._connectors, cid), { status: "connecting", _polls: 0 });
      return [202, { data: api._connectors.get(cid) }];
    });

    // Insights Hub
    const emptySetup = () => ({ connector_mappings: [], group_access: [] });
    this._on("GET", "/locations/{}/insights-hub/setup", (_r, _b, lid) => [200, { data: { type: "insights_hub_setup", attributes: api._ihSetup.get(lid) ?? emptySetup() } }]);
    this._on("POST", "/locations/{}/insights-hub/setup", (_r, body, lid) => {
      api._ihSetup.set(lid, { connector_mappings: body.connector_mappings, group_access: body.group_access });
      return [201, { data: { type: "insights_hub_setup", attributes: api._ihSetup.get(lid) } }];
    });
    this._on("PATCH", "/locations/{}/insights-hub/setup", (_r, body, lid) => {
      api._ihSetup.set(lid, { ...(api._ihSetup.get(lid) ?? emptySetup()), ...body });
      return [200, { data: { type: "insights_hub_setup", attributes: api._ihSetup.get(lid) } }];
    });
    const ihConfig = (lid: string): Out => [200, { data: { type: "insights_hub_config", attributes: { monitor_all_numbers: api._ihConfig.get(lid) ?? false } } }];
    this._on("GET", "/locations/{}/insights-hub/config", (_r, _b, lid) => ihConfig(lid));
    this._on("PATCH", "/locations/{}/insights-hub/config", (_r, body, lid) => {
      api._ihConfig.set(lid, body.monitor_all_numbers);
      return ihConfig(lid);
    });

    // First Alert config
    const faConfig = (lid: string): Out => [200, { data: api._faConfig.get(lid) ?? { webhook_url: null, connector_mappings: [] } }];
    this._on("GET", "/locations/{}/first-alert/config", (_r, _b, lid) => faConfig(lid));
    this._on("PUT", "/locations/{}/first-alert/config", (_r, body, lid) => {
      api._faConfig.set(lid, { webhook_url: body.webhook_url ?? null, connector_mappings: body.connector_mappings.map((m: Rec) => ({ ...m, id: newId() })) });
      return faConfig(lid);
    });

    // users
    this._on("GET", "/companies/{}/users", (req, _b, cid) => {
      const q = (req.query.get("search") ?? "").toLowerCase();
      const lid = req.query.get("location_id");
      return [200, page([...api._users.values()].filter((u) => u.company_id === cid && u.email.toLowerCase().includes(q) && (!lid || u._locations.includes(lid))).map((u) => api._userAttrs(u)), "company_user")];
    });
    this._on("POST", "/companies/{}/users", (req, body, cid) => {
      if (!req.headers.get("idempotency-key")) return [400, { error: { code: "VALIDATION_ERROR", message: "Idempotency-Key header is required" } }];
      if ([...api._users.values()].some((u) => u.email.toLowerCase() === String(body.email).toLowerCase())) return conflict("A user with this email already exists");
      const uid = newId();
      api._users.set(uid, { id: uid, company_id: cid, email: body.email, role: body.role, first_name: body.first_name, last_name: body.last_name, status: "invited", _locations: [...(body.location_ids ?? [])], _products: new Map(), invited_at: null });
      if (body.send_invitation) {
        api._invitations.push(uid);
        api._users.get(uid)!.invited_at = api._tick();
      }
      return [201, { data: { type: "company_user", attributes: api._userAttrs(api._users.get(uid)!) }, meta: { invitation_link: "https://app.example.com/accept?token=SECRET" } }];
    });
    const getUser = (uid: string): Out => [200, { data: { type: "company_user", attributes: api._userAttrs(get(api._users, uid)) } }];
    this._on("GET", "/companies/{}/users/{}", (_r, _b, _c, uid) => getUser(uid));
    this._on("PATCH", "/companies/{}/users/{}", (_r, body, _c, uid) => {
      const u = get(api._users, uid);
      if ("location_ids" in body) u._locations = [...body.location_ids];
      if ("department" in body) u.department = body.department;
      return getUser(uid);
    });
    this._on("POST", "/companies/{}/users/{}/deactivate", (_r, _b, _c, uid) => {
      const u = get(api._users, uid);
      if (u.status === "deactivated") return conflict("User is already deactivated");
      u.status = "deactivated";
      return getUser(uid);
    });
    this._on("POST", "/companies/{}/users/{}/resend-invitation", (_r, _b, _c, uid) => {
      const u = get(api._users, uid);
      if (u.status !== "invited") return conflict("User does not have a pending invitation");
      api._invitations.push(uid);
      u.invited_at = api._tick();
      return [202, { data: { type: "invitation_resend", attributes: { user_id: uid, email: u.email } } }];
    });
    this._on("POST", "/companies/{}/users/{}/reactivate", (_r, _b, _c, uid) => {
      get(api._users, uid).status = "active";
      return getUser(uid);
    });
    this._on("GET", "/companies/{}/users/{}/connector-mappings", (_r, _b, _c, uid) => [200, { data: api._mappings.get(uid) ?? [] }]);
    this._on("PUT", "/companies/{}/users/{}/connector-mappings", (_r, body, _c, uid) => {
      for (const m of body.mappings) {
        if (!["active", "connected"].includes(api._connectors.get(m.connector_id)?.status)) {
          return [422, { error: { code: "VALIDATION_ERROR", message: "connector not found or inactive" } }];
        }
      }
      for (const m of body.mappings) {
        // one extension, one location
        const lid = api._connectors.get(m.connector_id)!.location_id;
        for (const [other, maps] of api._mappings) {
          if (other === uid) continue;
          for (const om of maps) {
            const olid = api._connectors.get(om.connector_id)?.location_id;
            const clash = om.monitored_numbers.filter((n: string) => m.monitored_numbers.includes(n)).sort();
            if (olid !== lid && clash.length) return conflict(`Extension ${clash[0]} is monitored at another location`);
          }
        }
      }
      api._mappings.set(uid, body.mappings);
      return [200, { data: body.mappings }];
    });
    this._on("GET", "/locations/{}/users", (_r, _b, lid) => [200, page(api._locationUsers(lid).map((u) => api._locUser(u, lid)), "location_user")]);
    this._on("GET", "/locations/{}/users/{}", (_r, _b, lid, uid) => [200, { data: { type: "location_user", attributes: api._locUser(get(api._users, uid), lid) } }]);
    this._on("POST", "/locations/{}/users/{}/products/{}/enable", (_r, _b, lid, uid, key) => {
      api.products(uid, lid).add(key);
      return [200, { data: { product_key: key, enabled: true } }];
    });
    this._on("POST", "/locations/{}/users/{}/products/{}/disable", (_r, _b, lid, uid, key) => {
      api.products(uid, lid).delete(key);
      return [200, { data: { product_key: key, enabled: false } }];
    });
    this._on("PUT", "/locations/{}/users/{}/first-alert/email-preferences", (_r, body, lid, uid) => {
      api._emailPrefs.set(`${lid}:${uid}`, body);
      return [200, { emailNotifications: { masterEnabled: body.masterEnabled, alerts: [] } }];
    });
    this._on("GET", "/locations/{}/users/{}/first-alert/notification-preferences", (_r, _b, lid, uid) => {
      const master = api._emailPrefs.get(`${lid}:${uid}`)?.masterEnabled ?? true;
      const alerts = [...api._rules.values()].filter((r) => r.location_id === lid).map((r) => ({ alertId: r.id, alertName: r.name, emailEnabled: master }));
      return [200, { emailNotifications: { masterEnabled: master, alerts }, digest: { enabled: false }, webhook: { url: null } }];
    });

    // conversation data (user login)
    this._on("GET", "/locations", () => [200, page(api._visibleLocations, "location")]);
    this._on("GET", "/calls", (req) => {
      if (api._requestRole !== "frontline_user") return api._paged(req, [], "calls", { total_calls: 0, missed_calls: 0 }); // administrator logins get empty lists, as on the API
      const lid = req.query.get("location_id");
      const q = req.query.get("search");
      const rows = api._callRows.filter((r) => (!lid || lid.split(",").includes(r.location_id)) && (!q || ((r.caller_number ?? "") + (r.summary ?? "")).includes(q)));
      return api._paged(req, rows, "calls", { total_calls: rows.length, missed_calls: 0 });
    });
    this._on("GET", "/calls/{}", (_r, _b, cid) => (api._callDetails.has(cid) ? [200, { data: api._callDetails.get(cid) }] : [404, { error: { code: "NOT_FOUND", message: "not found" } }]));
    this._on("GET", "/calls/{}/transcript", () => [200, { data: { transcript: [{ time: 0.0, speaker: "Speaker 1", name: "Sam", text: "Hello" }] } }]);
    this._on("GET", "/alerts", (req) => {
      if (api._requestRole !== "frontline_user") return api._paged(req, [], "alerts", { total: 0 });
      // as published: caller or callee name or number, summary text, or an exact lowercase alert id
      const q = (req.query.get("search") ?? "").toLowerCase();
      const fields = ["caller_name", "caller_number", "callee_name", "callee_number", "summary"];
      const rows = api._alertRows.filter((a) => !q || a.id === q || fields.some((f) => String(a[f] ?? "").toLowerCase().includes(q)));
      return api._paged(req, rows, "alerts", { total: rows.length });
    });
    this._on("GET", "/tasks", (req) => {
      if (api._requestRole !== "frontline_user") return [200, { data: [], meta: { has_more: false, next_cursor: null } }];
      const open = req.query.get("status") === "open";
      return [200, { data: api._taskRows.filter((t) => !open || ["pending", "in_progress", "overdue"].includes(t.status)), meta: { has_more: false, next_cursor: null } }];
    });
    this._on("GET", "/insights/dashboard", () => [200, { data: api._insights }]);
  }
}
