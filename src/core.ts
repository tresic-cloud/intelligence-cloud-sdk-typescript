import type { operations } from "./generated/openapi.js";
import { OPERATIONS, type OperationId } from "./generated/spec.js";
import type { OperationSpec } from "./spec-types.js";
import {
  ApiError,
  ApiKeyNotAllowedError,
  AuthError,
  ConflictError,
  EXTENSION_CONFLICT_MESSAGE,
  InvalidRequestError,
  MfaRequiredError,
  NetworkError,
  NotFoundError,
  PasswordExpiredError,
  RateLimitError,
  ValidationError,
  apiErrorText,
} from "./errors.js";
import { buildQuery } from "./filters.js";
import { pathArg } from "./util.js";
import { checkBody } from "./bodycheck.js";
import { project, projectKeepingUnknown, RECORDING_FIELDS } from "./projection.js";
import { MemoryTokenStore, type TokenStore, type Tokens } from "./tokens.js";
import { isApiKey, refusedWithKey } from "./apikey.js";

export const DEFAULT_BASE_URL = "https://app.intelligence.cloud/api/v1";
export const SDK_VERSION = "0.6.0";

/** How a client signs in: with an API key, or with an email and password (deprecated). */
export type AuthMethod = "api_key" | "password";

export const PASSWORD_DEPRECATION =
  "Signing in with an email and password is deprecated and will be retired on 31 March 2027. Use an API key: see https://docs.intelligence.cloud/sdk/moving-from-0-3";
const NOT_A_KEY = "apiKey: this is not an Intelligence Cloud API key. Check that it was copied whole.";

let passwordWarned = false;
/** Emit the password sign-in deprecation warning, once per process. @internal */
export function warnPasswordDeprecated(): void {
  if (passwordWarned) return;
  passwordWarned = true;
  const p = (globalThis as { process?: { emitWarning?: (m: string, o: { type: string; code: string }) => void } }).process;
  if (p && typeof p.emitWarning === "function") p.emitWarning(PASSWORD_DEPRECATION, { type: "DeprecationWarning", code: "IC_PASSWORD_SIGN_IN" });
  else if (typeof console !== "undefined") console.warn(`DeprecationWarning: ${PASSWORD_DEPRECATION}`);
}

/** The date the After Call automation routes answer until, at least (their `Sunset` header). */
export const AFTER_CALL_SUNSET = "5 April 2027";

const afterCallWarned = new Set<string>();
/**
 * Warn that `method`, an After Call automation method, is deprecated in favour of `replacement`: a
 * `DeprecationWarning` (code `IC_AFTER_CALL_WEBHOOK`), once per method per process. Silent for a client made
 * with `quietDeprecations`. The SDK's own helpers that still need the route call it underneath, without this.
 * @internal
 */
export function warnAfterCallDeprecated(method: string, replacement: string, quiet: boolean): void {
  if (quiet || afterCallWarned.has(method)) return;
  afterCallWarned.add(method);
  const text =
    `${method} is deprecated: the After Call automation route it uses will be removed, in a new major SDK version, ` +
    `no sooner than ${AFTER_CALL_SUNSET}. Use ${replacement} instead (see https://docs.intelligence.cloud/sdk/events).`;
  const p = (globalThis as { process?: { emitWarning?: (m: string, o: { type: string; code: string }) => void } }).process;
  if (p && typeof p.emitWarning === "function") p.emitWarning(text, { type: "DeprecationWarning", code: "IC_AFTER_CALL_WEBHOOK" });
  else if (typeof console !== "undefined") console.warn(`DeprecationWarning: ${text}`);
}

const firstAlertWarned = new Set<string>();
/**
 * Warn that `method`, a First Alert configuration webhook method, is deprecated in favour of `replacement`
 * (a webhook carrying `first_alert_triggered`): a `DeprecationWarning` (code `IC_FIRST_ALERT_WEBHOOK`), once
 * per method per process. Silent for a client made with `quietDeprecations`.
 * @internal
 */
export function warnFirstAlertDeprecated(method: string, replacement: string, quiet: boolean): void {
  if (quiet || firstAlertWarned.has(method)) return;
  firstAlertWarned.add(method);
  const text =
    `${method} is deprecated: the First Alert webhook address (webhook_url and test-webhook on the First Alert ` +
    `configuration) moves onto the webhook routes; the old field and route will be removed no sooner than 90 days ` +
    `after the notice, in a new major SDK version. Use ${replacement} with a webhook carrying first_alert_triggered ` +
    `instead (see https://docs.intelligence.cloud/sdk/events). The monitored numbers stay on the First Alert configuration.`;
  const p = (globalThis as { process?: { emitWarning?: (m: string, o: { type: string; code: string }) => void } }).process;
  if (p && typeof p.emitWarning === "function") p.emitWarning(text, { type: "DeprecationWarning", code: "IC_FIRST_ALERT_WEBHOOK" });
  else if (typeof console !== "undefined") console.warn(`DeprecationWarning: ${text}`);
}

// ---------------------------------------------------------------- typing helpers
type Camel<S extends string> = S extends `${infer A}_${infer B}` ? `${A}${Capitalize<Camel<B>>}` : S;
type Loose<V> = V extends string ? V | Date : V;
type LooseKeys<T> = { [K in keyof T]?: Loose<T[K]> };
type CamelKeys<T> = { [K in keyof T as K extends string ? Camel<K> : K]?: Loose<T[K]> };
type QueryParams<K extends keyof operations> = operations[K] extends { parameters: { query?: infer Q } }
  ? NonNullable<Q>
  : never;

/** Query options for an operation. Use the reference's names (`is_active`) or camelCase (`isActive`). */
export type QueryOf<K extends keyof operations> = [QueryParams<K>] extends [never]
  ? Record<string, never>
  : LooseKeys<QueryParams<K>> & CamelKeys<QueryParams<K>>;

/** JSON request body for an operation. */
export type BodyOf<K extends keyof operations> = operations[K] extends {
  requestBody?: { content: { "application/json": infer B } };
}
  ? B
  : never;

type SuccessCode = 200 | 201 | 202;
type ResponsesOf<K extends keyof operations> = operations[K]["responses"];
/** Projected success body of an operation (`void` for 204). */
export type ResponseOf<K extends keyof operations> =
  | {
      [C in keyof ResponsesOf<K>]: C extends SuccessCode
        ? ResponsesOf<K>[C] extends { content: { "application/json": infer R } }
          ? R
          : void
        : never;
    }[keyof ResponsesOf<K>]
  | (204 extends keyof ResponsesOf<K> ? void : never);

type DataOf<R> = R extends { data?: infer D } ? NonNullable<D> : never;
type ArrayItem<A> = A extends readonly (infer I)[] ? I : never;
type Unwrap<I> = I extends { attributes?: infer A } ? NonNullable<A> : I;
/** One row of a paged list (resource `attributes` already unwrapped). */
export type ItemOf<K extends keyof operations> =
  DataOf<ResponseOf<K>> extends readonly unknown[]
    ? Unwrap<ArrayItem<DataOf<ResponseOf<K>>>>
    : DataOf<ResponseOf<K>> extends { calls?: infer C }
      ? ArrayItem<NonNullable<C>>
      : DataOf<ResponseOf<K>> extends { alerts?: infer A }
        ? ArrayItem<NonNullable<A>>
        : never;

/** One page of a list. */
export interface Page<T, R = unknown> {
  /** The rows, with resource `attributes` unwrapped. */
  items: T[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  hasMore: boolean;
  /** Total matches when the API reports one (`total_count`, `summary.total`, `meta.total`). */
  total: number | null;
  /** The whole projected response, including summaries. */
  raw: R;
}

// ---------------------------------------------------------------- options
export interface ClientOptions {
  /** Default `https://app.intelligence.cloud/api/v1`. */
  baseUrl?: string;
  /**
   * An Intelligence Cloud API key (`icl_live_…`), sent on every request. It acts as the user it belongs to.
   * Use either `apiKey` or `email` and `password`. With none of the three, the key is read from the
   * environment variable `IC_API_KEY`.
   */
  apiKey?: string;
  /** Integration user email. Deprecated: password sign-in is retired on 31 March 2027. Use `apiKey`. */
  email?: string;
  /** Integration user password. Deprecated: password sign-in is retired on 31 March 2027. Use `apiKey`. */
  password?: string;
  /** Where tokens live (password sign-in only; not used with an API key). Default: in memory, for this client only. */
  tokenStore?: TokenStore;
  /** Per-request timeout in seconds. Default 30. */
  timeout?: number;
  /** Retries for 429 and 5xx (backoff with jitter, honours Retry-After up to 60 seconds). Default 3. */
  maxRetries?: number;
  /**
   * Seconds to wait once when sign-in is rate limited (429), before trying again. Default 60.
   * 0 throws RateLimitError at once (better inside a web request).
   */
  loginRateLimitWait?: number;
  /**
   * Keep response fields the published reference does not list (default false: they are dropped).
   * Applies to the customer-lifecycle (admin) reads only. `invitation_link` and any key ending in
   * `_ref` are always removed, and `/me`, sign-in and every conversation-data read (calls, transcripts,
   * alerts, tasks, insights) are always reduced to the documented fields.
   */
  keepUnknownFields?: boolean;
  /** Sent as `User-Agent`. Default `intelligence-cloud-sdk-typescript/0.6.0`. */
  userAgent?: string;
  /** A `fetch` implementation. Default: the global `fetch` (Node 20+, Next.js). Keep certificate verification on in any client you pass. */
  fetch?: typeof fetch;
  /**
   * Seconds one API request may take in all, sign-in or token renewal, every retry and every wait
   * included. When the time left cannot cover the next wait the request stops at once. Default 120.
   */
  deadline?: number;
  /** Replaces the wait (milliseconds). Default: a timer. For tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the clock that measures the deadline (milliseconds). Default: `performance.now`. For tests. */
  clock?: () => number;
  /** @internal test hook */
  random?: () => number;
  /** @internal test hook */
  now?: () => number;
  /** @internal the testing module's own clients: no deprecation warnings */
  quietDeprecations?: boolean;
}

export interface CallOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Idempotency-Key header, reused on every retry. */
  idempotencyKey?: string;
}

/** A raw HTTP outcome, before error mapping. */
interface RawResponse {
  status: number;
  headers: Headers;
  json: unknown;
  text: string;
}

// error text from these endpoints can carry internal detail: never surface it
const SUPPRESS_ERROR_TEXT = new Set<string>(["testConnector", "testAfterCallWebhook", "testFirstAlertWebhook"]);
// endpoints whose 409 is the extension-conflict check: the SDK replaces its text with a fixed message
const NUMBER_MAPPING_OPS = new Set<string>(["setUserNumberMappings", "updateUserAfterCallSettings"]);

const LOGIN_RATE_LIMIT_WAIT_S = 60;
const DEFAULT_DEADLINE_S = 120;
const RETRY_METHODS = new Set(["GET", "PUT", "PATCH", "DELETE"]);

/** The time budget of one API request: an absolute time on the client's clock (ms). */
interface Budget {
  at: number;
}

// Failures that mean the request never left this machine. Errno-style codes (ECONNREFUSED, ENETUNREACH,
// EHOSTUNREACH, ETIMEDOUT, ...) also come from an established socket after the request was written, so
// they count only when their `syscall` is `connect` or `getaddrinfo`. undici's own connect timeout, an
// invalid URL and the TLS certificate refusals (the handshake precedes the request) always count.
const NOT_SENT_ERRNO = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"]);
const NOT_SENT_ALWAYS = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", "ERR_INVALID_PROTOCOL", "ERR_UNSUPPORTED_PROTOCOL",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_NOT_YET_VALID",
]);
const TIMEOUT_CODES = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);

interface FailureEntry {
  code: string;
  syscall?: string;
}

function failureEntries(err: unknown, out: FailureEntry[] = [], depth = 0): FailureEntry[] {
  if (!err || typeof err !== "object" || depth > 6) return out;
  const e = err as { code?: unknown; syscall?: unknown; errors?: unknown; cause?: unknown };
  const children = Array.isArray(e.errors) && e.errors.length > 0;
  // an AggregateError (what `localhost` gives: one attempt per address) carries the code of its attempts but
  // no syscall of its own: the attempts are judged, not the wrapper
  if (typeof e.code === "string" && !children) out.push({ code: e.code, syscall: typeof e.syscall === "string" ? e.syscall : undefined });
  if (children) for (const x of e.errors as unknown[]) failureEntries(x, out, depth + 1);
  if (e.cause) failureEntries(e.cause, out, depth + 1);
  return out;
}

const neverLeft = (f: FailureEntry): boolean =>
  NOT_SENT_ALWAYS.has(f.code) || (NOT_SENT_ERRNO.has(f.code) && (f.syscall === "connect" || f.syscall === "getaddrinfo"));

/**
 * What a failed fetch means. `sent` is false only when every failure code found says the request never
 * left (see NOT_SENT_CODES); with no code, or any other code, it may have left. A failure of the
 * per-attempt abort timer is a timeout that may have left.
 */
export function classifyFetchFailure(err: unknown, aborted = false): { kind: "transport" | "timeout"; sent: boolean; detail: string } {
  const entries = failureEntries(err);
  const codes = entries.map((f) => f.code);
  const name = err && typeof err === "object" ? String((err as { name?: unknown }).name ?? "Error") : "Error";
  const timeout = aborted || name === "AbortError" || name === "TimeoutError" || codes.some((c) => TIMEOUT_CODES.has(c));
  const sent = !(entries.length > 0 && entries.every(neverLeft));
  return { kind: timeout ? "timeout" : "transport", sent, detail: codes[0] ?? (aborted ? "timed out" : name) };
}
const RENEW_MARGIN_MS = 30_000;
/** A Retry-After longer than this (ms) is not waited on: the error is raised instead. */
export const MAX_RETRY_AFTER_MS = 60_000;
// always reduced to the documented fields, whatever keepUnknownFields says
const ALWAYS_PROJECT = new Set<string>([
  "getMe", "login", "refresh",
  "listCalls", "getCall", "getCallTranscript", "listAlerts", "getAlertsDashboard", "listTasks",
  "getInsightsDashboard", "listTopicCalls",
]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Refuse a base URL that is not HTTPS, except on this machine (localhost) for tests. */
export function checkBaseUrl(baseUrl: string): string {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new InvalidRequestError(`baseUrl "${baseUrl}" is not a URL.`);
  }
  if (u.protocol === "https:") return baseUrl;
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)) return baseUrl;
  throw new InvalidRequestError("baseUrl must use https:// (plain http is accepted for localhost only).");
}

/** Transport, authentication, retries, error mapping and projection. */
export class Core {
  readonly baseUrl: string;
  private declare readonly email: string;
  private declare readonly password: string;
  private declare readonly apiKey: string | null;
  /** How this client signs in. */
  readonly authMethod: AuthMethod;
  /** @internal */
  readonly quietDeprecations: boolean;
  private readonly store: TokenStore;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly loginWaitS: number;
  private readonly keepUnknown: boolean;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  readonly now: () => number;
  private renewing: Promise<Tokens> | null = null;
  private readonly clock: () => number;
  private readonly deadlineMs: number;
  private readonly spentRefresh = new Set<string>();
  /** Write requests (anything but GET) attempted by this client. Account helpers use it to tell a clean stop from a partial one. */
  writes = 0;

  constructor(opts: ClientOptions) {
    opts = opts ?? ({} as ClientOptions);
    const given = (v: unknown) => v !== undefined && v !== null;
    const hasPassword = given(opts.email) || given(opts.password);
    let apiKey: unknown = opts.apiKey;
    if (given(apiKey) && hasPassword) throw new InvalidRequestError("Use either apiKey or email and password, not both.");
    if (!given(apiKey) && !hasPassword) {
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.IC_API_KEY;
      if (env !== undefined && env !== "") apiKey = env;
    }
    if (given(apiKey)) {
      if (!isApiKey(apiKey)) throw new InvalidRequestError(NOT_A_KEY);
      if (opts.tokenStore) throw new InvalidRequestError("tokenStore is not used with an API key: the key is sent on every request.");
    } else if (!opts.email || !opts.password) {
      throw new InvalidRequestError("Give apiKey (or set IC_API_KEY), or email and password.");
    }
    this.authMethod = given(apiKey) ? "api_key" : "password";
    this.quietDeprecations = opts.quietDeprecations === true;
    // credentials are not enumerable: they never print with the client or serialise with it
    const hidden = (name: string, value: unknown) => Object.defineProperty(this, name, { value, enumerable: false, writable: false });
    hidden("apiKey", given(apiKey) ? (apiKey as string) : null);
    hidden("email", opts.email ?? "");
    hidden("password", opts.password ?? "");
    if (this.authMethod === "password" && !this.quietDeprecations) warnPasswordDeprecated();
    this.baseUrl = checkBaseUrl(opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.store = opts.tokenStore ?? new MemoryTokenStore();
    const timeout = opts.timeout ?? 30;
    const deadline = opts.deadline ?? DEFAULT_DEADLINE_S;
    if (typeof timeout !== "number" || !(timeout > 0)) throw new InvalidRequestError("timeout: a number of seconds above 0");
    if (typeof deadline !== "number" || !(deadline > 0)) throw new InvalidRequestError("deadline: a number of seconds above 0");
    this.timeoutMs = timeout * 1000;
    this.deadlineMs = deadline * 1000;
    this.clock = opts.clock ?? (() => performance.now());
    this.maxRetries = opts.maxRetries ?? 3;
    this.loginWaitS = opts.loginRateLimitWait ?? LOGIN_RATE_LIMIT_WAIT_S;
    this.keepUnknown = opts.keepUnknownFields ?? false;
    this.userAgent = opts.userAgent ?? `intelligence-cloud-sdk-typescript/${SDK_VERSION}`;
    const f = opts.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!f) throw new TypeError("No fetch implementation found. Use Node 20+ or pass `fetch`.");
    this.fetchImpl = f;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  // -------------------------------------------------------------- public core
  /** Call one documented operation and return its projected response body. */
  async call<K extends OperationId>(operationId: K, pathArgs: string[], opts: CallOptions = {}): Promise<any> {
    const op = OPERATIONS[operationId] as OperationSpec;
    const query = buildQuery(operationId, op.query, opts.query ?? {});
    const url = this.url(op, pathArgs, query);
    if (op.hasBody) checkBody(operationId, op.body, opts.body); // the JSON types of the top-level fields: before any request
    if (this.apiKey !== null && refusedWithKey(operationId, op.hasBody ? opts.body : undefined)) {
      const what = `${op.method} ${op.path}`;
      throw new ApiKeyNotAllowedError(403, "API_KEY_NOT_ALLOWED", apiErrorText(403, "API_KEY_NOT_ALLOWED", null, `${what} is not available with an API key.`), {
        operationId,
        operation: what,
        serverMessage: null,
      });
    }
    if (op.method !== "GET") this.writes++;
    const res = await this.send(op.method, url, {
      body: op.hasBody ? opts.body ?? {} : undefined,
      headers: opts.headers,
      idempotencyKey: opts.idempotencyKey,
      auth: true,
      operationId,
      budget: this.newBudget(),
    });
    if (res.status < 200 || res.status >= 300) throw this.toError(res, operationId, op.hasBody ? opts.body : undefined);
    if (res.status === 204 || res.text === "") return undefined;
    if (!this.keepUnknown || ALWAYS_PROJECT.has(operationId)) return project(res.json, op.response);
    const out = projectKeepingUnknown(res.json, op.response) as any;
    if (operationId === "getCall" && out?.data?.vcon && typeof out.data.vcon === "object") {
      const v = out.data.vcon as Record<string, unknown>;
      out.data.vcon = Object.fromEntries(RECORDING_FIELDS.filter((k) => k in v).map((k) => [k, v[k]]));
    }
    return out;
  }

  /** Call a paged list operation and return one page. */
  async page<K extends OperationId>(operationId: K, pathArgs: string[], opts: CallOptions = {}): Promise<Page<any, any>> {
    const body = await this.call(operationId, pathArgs, opts);
    const p = extractPage(body);
    return { items: p.items.map(unwrapRow), nextCursor: p.nextCursor, hasMore: p.hasMore, total: p.total, raw: body };
  }

  /** Iterate every row of a paged list operation, following cursors with limit=100. */
  async *iterate<K extends OperationId>(
    operationId: K,
    pathArgs: string[],
    query: Record<string, unknown> & { maxItems?: number } = {},
  ): AsyncGenerator<any> {
    const { maxItems, ...rest } = query;
    const q: Record<string, unknown> = { limit: 100, ...rest };
    let yielded = 0;
    const seen = new Set<string>();
    for (;;) {
      const body = await this.call(operationId, pathArgs, { query: q });
      const page = extractPage(body);
      for (const item of page.items) {
        if (maxItems !== undefined && yielded >= maxItems) return;
        yielded++;
        yield unwrapRow(item);
      }
      if (!page.hasMore || !page.nextCursor || seen.has(page.nextCursor)) return;
      if (maxItems !== undefined && yielded >= maxItems) return;
      seen.add(page.nextCursor);
      q.cursor = page.nextCursor;
    }
  }

  /** Ends ALL sessions of this user (web app too) and forgets the tokens. */
  async logout(): Promise<void> {
    if (this.apiKey !== null) throw new InvalidRequestError("logout() is for email and password sign-in; a client with an API key needs none.");
    const t = await this.store.get();
    if (t && t.accessToken) {
      const res = await this.send("POST", `${this.baseUrl}/auth/logout`, { auth: true, operationId: "logout", body: {}, budget: this.newBudget() });
      if (res.status >= 300 && res.status !== 401) throw this.toError(res, "logout");
    }
    await this.store.set(null);
  }

  /** Forget the tokens held by this client. Does not sign out on the server. */
  async close(): Promise<void> {
    await this.store.set(null);
  }

  // -------------------------------------------------------------- the deadline
  private newBudget(): Budget {
    return { at: this.clock() + this.deadlineMs };
  }

  private remainingS(b: Budget): number {
    return (b.at - this.clock()) / 1000;
  }

  /** Sleep `seconds` if the deadline leaves room; otherwise return false without sleeping. */
  private async wait(b: Budget, seconds: number): Promise<boolean> {
    if (seconds > this.remainingS(b)) return false;
    await this.sleep(seconds * 1000);
    return true;
  }

  /** Seconds to wait before the next try, or null when Retry-After asks for more than 60 seconds. */
  private backoff(attempt: number, retryAfter: string | null | undefined): number | null {
    const w = parseRetryAfter(retryAfter);
    if (w !== null) return w > MAX_RETRY_AFTER_MS / 1000 ? null : w;
    const base = Math.min(8, 0.5 * 2 ** attempt);
    return base + this.random() * (base / 2);
  }

  // -------------------------------------------------------------- auth
  private async accessToken(b: Budget): Promise<string> {
    const t = await this.store.get();
    if (!t || !t.accessToken) return (await this.renew(null, b)).accessToken;
    if (t.expiresAt - this.now() < RENEW_MARGIN_MS) return (await this.renew(t.accessToken, b)).accessToken;
    return t.accessToken;
  }

  /**
   * Get fresh tokens. Serialised: concurrent callers share one refresh or login.
   * `failed` is the access token that was rejected (null = none yet); if another caller has
   * already replaced it, the new tokens are reused.
   */
  private renew(failed: string | null, b: Budget): Promise<Tokens> {
    if (this.renewing) return this.renewing;
    const work = async (): Promise<Tokens> => {
      // inside the store's lock (when it has one): another process may already have renewed
      const cur = await this.store.get();
      if (cur && cur.accessToken && cur.accessToken !== failed && cur.expiresAt - this.now() >= RENEW_MARGIN_MS) {
        return cur;
      }
      if (cur && cur.refreshToken && !this.spentRefresh.has(cur.refreshToken)) {
        const spent = cur.refreshToken;
        // a refresh token is single use: mark it spent before it leaves the process
        await this.store.set({ ...cur, refreshToken: "" });
        let fresh: Tokens | null;
        try {
          fresh = await this.refreshWith(spent, b);
        } catch (err) {
          // rate limited for good: the token was never used, so put it back for the next try
          if (err instanceof RateLimitError) await this.store.set(cur);
          throw err;
        }
        if (fresh) return fresh;
      }
      return await this.login(b);
    };
    this.renewing = (async () => {
      try {
        return this.store.withLock ? await this.store.withLock(work) : await work();
      } finally {
        this.renewing = null;
      }
    })();
    return this.renewing;
  }

  /**
   * Swap a refresh token for a new pair. A refresh token is used once, and sending a used one ends every
   * session of the login. It is sent again only after a 429 (the server did not use it) or after a
   * failure where the request provably never left this machine. After a 5xx, a failure after the
   * request left, or an unreadable answer it is never sent again: this returns null and the caller
   * signs in instead.
   */
  private async refreshWith(refreshToken: string, b: Budget): Promise<Tokens | null> {
    let attempt = 0;
    let res: RawResponse | null;
    for (;;) {
      try {
        res = await this.send("POST", `${this.baseUrl}/auth/refresh`, {
          body: { refresh_token: refreshToken },
          auth: false,
          operationId: "refresh",
          budget: b,
          retry429: false,
          retryFailures: true,
          onlyUnsent: true,
        });
      } catch (err) {
        if (!(err instanceof NetworkError)) throw err;
        res = null;
      }
      if (res === null || res.status !== 429) break;
      const wait = this.backoff(attempt, res.headers.get("retry-after"));
      if (attempt >= this.maxRetries || wait === null || !(await this.wait(b, wait))) throw this.toError(res, "refresh");
      attempt++;
    }
    this.spentRefresh.add(refreshToken);
    if (res && res.status === 200) {
      const j = res.json as Record<string, unknown> | null;
      if (j && typeof j.access_token === "string" && typeof j.refresh_token === "string") return this.saveTokens(j);
    }
    return null;
  }

  private async login(b: Budget): Promise<Tokens> {
    let waited = false;
    let res: RawResponse;
    for (;;) {
      res = await this.send("POST", `${this.baseUrl}/auth/login`, {
        body: { email: this.email, password: this.password },
        auth: false,
        operationId: "login",
        budget: b,
        retry429: false,
        retryFailures: true,
        networkUnsentOnly: true,
      });
      if (res.status === 429 && !waited && this.loginWaitS > 0) {
        // wait once, but only when the server's Retry-After fits the configured wait: a longer one fails
        // at once with RateLimitError.retryAfter instead of blocking first
        const ra = retryAfterMs(res.headers);
        if (ra === null || ra / 1000 <= this.loginWaitS) {
          waited = true;
          if (!(await this.wait(b, ra !== null ? ra / 1000 : this.loginWaitS))) break;
          continue;
        }
      }
      break;
    }
    if (res.status !== 200) throw this.toError(res, "login");
    const body = res.json as Record<string, unknown> | null;
    if (body && body.status === "mfa_required") throw new MfaRequiredError();
    if (body && body.password_expired === true) throw new PasswordExpiredError();
    return this.saveTokens(body);
  }

  private async saveTokens(body: unknown): Promise<Tokens> {
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b.access_token !== "string" || typeof b.refresh_token !== "string") {
      throw new AuthError(200, null, "Sign-in returned no tokens.");
    }
    const tokens: Tokens = {
      accessToken: b.access_token,
      refreshToken: b.refresh_token,
      expiresAt: this.now() + (typeof b.expires_in === "number" ? b.expires_in : 900) * 1000,
    };
    // write the new pair before anyone uses it
    await this.store.set(tokens);
    return tokens;
  }

  // -------------------------------------------------------------- transport
  private url(op: OperationSpec, pathArgs: string[], query: Record<string, string>): string {
    let i = 0;
    const path = op.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      return encodeURIComponent(pathArg(pathArgs[i++], `path parameter "${name}"`));
    });
    const qs = new URLSearchParams(query).toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
  }

  /**
   * Send with the retry policy (README "Retries"). Network failures and 5xx are retried up to
   * `maxRetries` with backoff for idempotent requests (reads, updates, deletes, user create and
   * signing-secret create with their idempotency key) and for sign-in and token renewal (`retryFailures`; renewal retries a network
   * failure only when the request never left, `onlyUnsent`, so a refresh token is never sent twice).
   * 429 honours Retry-After up to 60 seconds; a longer one is returned at once. The deadline caps the
   * whole call, sign-in and renewal included.
   */
  private async send(
    method: string,
    url: string,
    o: {
      body?: unknown;
      headers?: Record<string, string>;
      idempotencyKey?: string;
      auth: boolean;
      operationId: string;
      budget: Budget;
      retry429?: boolean;
      retryFailures?: boolean;
      onlyUnsent?: boolean;
      /** Retry a network failure only when the request provably never left (a 5xx is still retried). */
      networkUnsentOnly?: boolean;
    },
  ): Promise<RawResponse> {
    let idempotent = RETRY_METHODS.has(method) || Boolean(o.idempotencyKey);
    if (o.retryFailures !== undefined) idempotent = o.retryFailures;
    const retry429 = o.retry429 ?? true;
    let attempt = 0;
    let refreshed = false;
    for (;;) {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "User-Agent": this.userAgent,
        ...(o.headers ?? {}),
      };
      if (o.body !== undefined) headers["Content-Type"] = "application/json";
      if (o.idempotencyKey) headers["Idempotency-Key"] = o.idempotencyKey;
      if (attempt > 0 && o.idempotencyKey) headers["Accept-Encoding"] = "identity";
      let token: string | null = null;
      if (o.auth && this.apiKey !== null) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      } else if (o.auth) {
        token = await this.accessToken(o.budget);
        headers.Authorization = `Bearer ${token}`;
      }

      let res: RawResponse;
      try {
        res = await this.fetchOnce(method, url, headers, o.body, o.budget);
      } catch (err) {
        if (
          err instanceof NetworkError &&
          err.kind !== "decoding" &&
          idempotent &&
          attempt < this.maxRetries &&
          !((o.onlyUnsent || o.networkUnsentOnly) && err.requestSent)
        ) {
          if (!(await this.wait(o.budget, this.backoff(attempt, null) ?? 0))) {
            throw new NetworkError("timeout", "deadline reached", err.requestSent);
          }
          attempt++;
          continue;
        }
        throw err;
      }

      // with an API key a 401 is final: no renewal, no retry
      if (res.status === 401 && o.auth && !refreshed && this.apiKey === null) {
        refreshed = true;
        await this.renew(token, o.budget);
        continue;
      }
      // onlyUnsent (token renewal): a 5xx may come after the server used the request, so never resend
      const retryable = (res.status === 429 && retry429) || (res.status >= 500 && idempotent && !o.onlyUnsent);
      if (retryable && attempt < this.maxRetries) {
        const wait = this.backoff(attempt, res.headers?.get?.("retry-after"));
        // Retry-After above the limit, or past the deadline: fail now, never wait first
        if (wait === null || !(await this.wait(o.budget, wait))) return res;
        attempt++;
        continue;
      }
      return res;
    }
  }

  private async fetchOnce(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: unknown,
    budget: Budget,
  ): Promise<RawResponse> {
    const remaining = this.remainingS(budget);
    if (remaining < 0.005) throw new NetworkError("timeout", "deadline reached", false); // too little time to send
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(this.timeoutMs, remaining * 1000));
    let r: Response;
    try {
      try {
        r = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctrl.signal,
          redirect: "manual",
          cache: "no-store",
        } as RequestInit);
      } catch (err) {
        // thrown outside this block, so the underlying error (it can hold the request) is not kept
        const f = classifyFetchFailure(err, ctrl.signal.aborted);
        throw new NetworkError(f.kind, f.detail, f.sent);
      }
      let text: string;
      try {
        text = await r.text();
      } catch (err) {
        const f = classifyFetchFailure(err, ctrl.signal.aborted);
        throw new NetworkError(f.kind === "timeout" ? "timeout" : "decoding", f.detail, true);
      }
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      return { status: r.status, headers: r.headers, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------- errors
  toError(res: RawResponse, operationId: string, requestBody?: unknown): ApiError {
    const { code, message: serverText, requestId, hint } = normaliseErrorBody(res);
    // the exception text never carries the server's message (it can echo numbers or names)
    let message = apiErrorText(res.status, code, requestId, hint ?? (res.status === 404 ? NOT_FOUND_HINT : null));
    let serverMessage = serverText;
    if (SUPPRESS_ERROR_TEXT.has(operationId)) {
      message = `Request failed with HTTP ${res.status}.`;
      serverMessage = null;
    }
    let extensions: string[] = [];
    if (res.status === 409) {
      const requested = requestedNumbers(requestBody);
      if (NUMBER_MAPPING_OPS.has(operationId) || requested.length) {
        extensions = extensionConflictNumbers(serverText ?? "", requested);
        message = EXTENSION_CONFLICT_MESSAGE;
        serverMessage = null; // it can name other companies' locations
      }
    }
    const extra = { requestId, operationId, serverMessage };
    if (res.status === 403 && code === "API_KEY_NOT_ALLOWED") {
      const op = (OPERATIONS as Record<string, OperationSpec | undefined>)[operationId];
      const what = op ? `${op.method} ${op.path}` : operationId;
      return new ApiKeyNotAllowedError(res.status, code, apiErrorText(res.status, code, requestId, `${what} is not available with an API key.`), { ...extra, operation: what });
    }
    if (res.status === 401 && this.apiKey !== null) {
      return new AuthError(res.status, code ?? "API_KEY_INVALID", apiErrorText(res.status, code ?? "API_KEY_INVALID", requestId, "The API key cannot be used: it is not valid, has expired or was revoked. Ask for a new key."), extra);
    }
    switch (true) {
      case res.status === 401:
        return new AuthError(res.status, code, message, extra);
      case res.status === 404:
        return new NotFoundError(res.status, code, message, extra);
      case res.status === 409:
        return new ConflictError(res.status, code, message, { ...extra, extensions, location: res.headers.get("location") });
      case res.status === 400 || res.status === 422:
        return new ValidationError(res.status, code, message, extra);
      case res.status === 429:
        return new RateLimitError(res.status, code, message, secondsOrNull(retryAfterMs(res.headers)), extra);
      default:
        return new ApiError(res.status, code, message, extra);
    }
  }
}

// ---------------------------------------------------------------- helpers
/** Every number listed under `monitored_numbers` anywhere in a request body. */
export function requestedNumbers(body: unknown, out: string[] = []): string[] {
  if (Array.isArray(body)) {
    for (const v of body) requestedNumbers(v, out);
  } else if (body && typeof body === "object") {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (k === "monitored_numbers" && Array.isArray(v)) {
        for (const n of v) if (!out.includes(String(n))) out.push(String(n));
      } else {
        requestedNumbers(v, out);
      }
    }
  }
  return out;
}

/** The requested extensions that a 409 message mentions. Nothing else from the message is kept. */
export function extensionConflictNumbers(message: string, requested: string[]): string[] {
  const wanted = new Set(requested);
  const seen: string[] = [];
  for (const tok of (message ?? "").match(/[0-9*#+]+/g) ?? []) {
    if (wanted.has(tok) && !seen.includes(tok)) seen.push(tok);
  }
  return seen;
}

const NOT_FOUND_HINT = "Not found, or outside what this login can see.";

/**
 * The three error shapes, normalised. `message` is the server's own text (null when it sent none);
 * `hint` is SDK-written text that is safe to show.
 */
export function normaliseErrorBody(res: { status: number; json: unknown; text: string; headers: Headers }): {
  code: string | null;
  message: string | null;
  requestId: string | null;
  hint: string | null;
} {
  const b = res.json as Record<string, unknown> | null;
  if (b && typeof b === "object") {
    const e = b.error;
    if (e && typeof e === "object") {
      const eo = e as Record<string, unknown>;
      return { code: str(eo.code) ?? str(eo.type), message: str(eo.message), requestId: str(eo.request_id), hint: null };
    }
    if (typeof e === "string") return { code: null, message: e, requestId: null, hint: null };
    if (typeof b.message === "string") {
      return { code: str(b.code) ?? null, message: b.message, requestId: null, hint: null };
    }
  }
  const ct = res.headers?.get?.("content-type") ?? "";
  if (res.status === 404 && !ct.includes("json")) {
    return {
      code: "not_json",
      message: null,
      requestId: null,
      hint: "Non-JSON 404: the request was refused before reaching the API. Long query strings (e.g. many location ids) cause this.",
    };
  }
  return { code: null, message: null, requestId: null, hint: null };
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** Retry-After in seconds: only `[0-9]{1,9}(.[0-9]+)?` counts; anything else (a date, a sign, an exponent, a huge number) is absent. */
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !/^[0-9]{1,9}(\.[0-9]+)?$/.test(value)) return null;
  return Number(value);
}

function retryAfterMs(h: Headers | undefined): number | null {
  const s = parseRetryAfter(h?.get?.("retry-after"));
  return s === null ? null : s * 1000;
}

function secondsOrNull(ms: number | null): number | null {
  return ms === null ? null : Math.round(ms / 1000);
}

/** A list row: resource `attributes` when present, else the row itself. */
export function unwrapRow(item: any): any {
  return item && typeof item === "object" && item.attributes && typeof item.attributes === "object" ? item.attributes : item;
}

/** Pull rows and paging fields out of any list response. */
export function extractPage(body: any): { items: any[]; nextCursor: string | null; hasMore: boolean; total: number | null } {
  const data = body?.data;
  const items: any[] = Array.isArray(data)
    ? data
    : Array.isArray(data?.calls)
      ? data.calls
      : Array.isArray(data?.alerts)
        ? data.alerts
        : [];
  const paging = body?.pagination ?? body?.meta ?? body ?? {};
  const nextCursor = typeof paging.next_cursor === "string" && paging.next_cursor ? paging.next_cursor : null;
  const hasMore = Boolean(paging.has_more);
  const total =
    typeof paging.total_count === "number"
      ? paging.total_count
      : typeof paging.total === "number"
        ? paging.total
        : typeof data?.summary?.total === "number"
          ? data.summary.total
          : typeof data?.summary?.total_calls === "number"
            ? data.summary.total_calls
            : null;
  return { items, nextCursor, hasMore, total };
}
