import { redactKeys } from "./apikey.js";

const brandOf = (name: string): symbol => Symbol.for(`intelligence-cloud.error.${name}`);

/**
 * Base class for every error this SDK throws.
 *
 * `instanceof` also works across module formats: an ESM application whose CommonJS dependency made the
 * error (or the other way round) has two copies of these classes, so each class carries a
 * `Symbol.for` brand on its prototype and `instanceof` looks for it. A NotFoundError is an ApiError is
 * an IntelligenceCloudError in either copy.
 */
export class IntelligenceCloudError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    if (value === null || typeof value !== "object") return false;
    if ((value as Record<symbol, unknown>)[brandOf(this.name)] === true) return true;
    return Function.prototype[Symbol.hasInstance].call(this, value);
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(redactKeys(message), options);
    this.name = new.target.name;
    // API keys never appear in an error's text, also when a subclass sets `message` later
    let text = this.message;
    Object.defineProperty(this, "message", {
      get: () => text,
      set: (v: string) => {
        text = redactKeys(String(v));
      },
      enumerable: false,
      configurable: true,
    });
  }
}

/** Extra fields carried by an API error. */
export interface ApiErrorExtra {
  requestId?: string | null;
  operationId?: string | null;
  cause?: unknown;
  /** The server's own error text. Kept off `message` (see ApiError). */
  serverMessage?: string | null;
}

/**
 * An error response from the API. `status` is the HTTP status; `code` is the normalised error code.
 *
 * `message` (the exception text) never carries the server's error text, which can echo phone
 * numbers or other customer data: it holds the status, code, request id and, where the SDK has
 * one, a fixed hint. The server's text is on `serverMessage`; don't log it. Log `status`, `code`
 * and `requestId`.
 */
export class ApiError extends IntelligenceCloudError {
  readonly status: number;
  readonly code: string | null;
  readonly requestId: string | null;
  readonly operationId: string | null;
  /** The server's error text, when it sent one. May contain customer data: don't log it. */
  readonly serverMessage: string | null;

  constructor(status: number, code: string | null, message: string, extra: ApiErrorExtra = {}) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.status = status;
    this.code = code;
    this.requestId = extra.requestId ?? null;
    this.operationId = extra.operationId ?? null;
    this.serverMessage = extra.serverMessage == null ? null : redactKeys(extra.serverMessage);
  }
}

/** The exception text for an API error: status, code, request id and an optional SDK-written hint. */
export function apiErrorText(status: number, code: string | null, requestId: string | null, hint?: string | null): string {
  let text = `HTTP ${status}${code ? ` ${code}` : ""}`;
  if (hint) text += `: ${hint}`;
  if (requestId) text += ` (request_id ${requestId})`;
  return text;
}

/**
 * 401: the API key is not valid (expired, revoked, or its user deactivated: code `API_KEY_INVALID`), or the
 * token is missing, invalid or expired, or the sign-in was refused. With an API key a 401 is final: the SDK
 * does not retry it. Ask for a new key.
 */
export class AuthError extends ApiError {}

/**
 * 403 `API_KEY_NOT_ALLOWED`: the request is not available with an API key (sign-in, the MFA settings, and a few
 * catalogue reads). `operation` names it as `<METHOD> <path template>`, and so does `message`. The client
 * throws it before sending only for requests no key will ever make (sign-in, MFA settings, a person's own
 * webhooks on `/me/webhooks`); otherwise it comes
 * from the platform's answer. Do it in the Admin UI.
 */
export class ApiKeyNotAllowedError extends ApiError {
  /** The refused request as `<METHOD> <path template>`, for example `PATCH /companies/{companyId}`. */
  readonly operation: string;
  constructor(status: number, code: string | null, message: string, extra: ApiErrorExtra & { operation?: string } = {}) {
    super(status, code, message, extra);
    this.operation = extra.operation ?? extra.operationId ?? "";
  }
}

/**
 * The integration user has MFA on. No tokens were issued.
 * Turn MFA off for the integration user's company (`mfa_enforced: false`).
 */
export class MfaRequiredError extends AuthError {
  constructor() {
    super(200, "mfa_required", "Integration users need MFA off for their company, or use an API key.");
  }
}

/**
 * The integration user's password has expired. No tokens were issued.
 * A person must set a new password in the app for that user; then update your secret store.
 */
export class PasswordExpiredError extends AuthError {
  constructor() {
    super(200, "password_expired", "The password has expired. Change it in the app, then sign in again.");
  }
}

/**
 * The request did not complete: no connection, a timeout, or a response that could not be read.
 * `status` is 0 and `code` is `network_error` or `timeout`. `kind` is `transport`, `timeout` or
 * `decoding`. `requestSent` is false when the request provably never left this machine (no connection
 * was made), so the server cannot have acted on it. The underlying error and the request are
 * deliberately not attached: a request can hold a password, a token or a connection key.
 */
export class NetworkError extends ApiError {
  readonly kind: "transport" | "timeout" | "decoding";
  readonly requestSent: boolean;
  constructor(kind: "transport" | "timeout" | "decoding", detail: string, requestSent = true) {
    const code = kind === "timeout" ? "timeout" : "network_error";
    super(0, code, apiErrorText(0, code, null, `the request did not complete (${detail})`), {
      serverMessage: "The request did not complete.",
    });
    this.kind = kind;
    this.requestSent = requestSent;
  }
}

/** 404. Also returned for records outside your login's scope: treat as absent. */
export class NotFoundError extends ApiError {}

/** 409: duplicate name or email, already active or inactive, extension already monitored. */
export class ConflictError extends ApiError {
  /** On an extension conflict: the requested extensions the API refused. Empty otherwise. */
  readonly extensions: string[];
  /**
   * The reply's `Location` header, or null when it has none. A repeated signing-secret create
   * (`SECRET_ALREADY_CREATED`) names there the secret the first request made.
   */
  readonly location: string | null;
  constructor(status: number, code: string | null, message: string, extra: ApiErrorExtra & { extensions?: string[]; location?: string | null } = {}) {
    super(status, code, message, extra);
    this.extensions = extra.extensions ?? [];
    this.location = extra.location ?? null;
  }
}

/** 400 or 422: malformed request or invalid value. */
export class ValidationError extends ApiError {}

/** 429: rate limited, after the SDK's own retries. `retryAfter` is in seconds when the API sent it. */
export class RateLimitError extends ApiError {
  readonly retryAfter: number | null;
  constructor(status: number, code: string | null, message: string, retryAfter: number | null, extra: ApiErrorExtra = {}) {
    super(status, code, message, extra);
    this.retryAfter = retryAfter;
  }
}

/** A request the SDK refused before sending it: an unknown filter, a bad date, a window or limit that is too large, bad input to a helper. */
export class InvalidRequestError extends IntelligenceCloudError {}

/** The old name of `InvalidRequestError`, kept as an alias. */
export const FilterError = InvalidRequestError;
export type FilterError = InvalidRequestError;

/** The connector ended in `error`. `stateReason` says why (for example `invalid_permissions`). */
export class ConnectorError extends IntelligenceCloudError {
  readonly connectorId: string | null;
  readonly stateReason: string | null;
  readonly statusMessage: string | null;
  readonly status: string | null;
  readonly connector: Record<string, unknown> | null;
  constructor(connector: Record<string, unknown> | null) {
    const c = connector ?? {};
    const id = typeof c.id === "string" ? c.id : null;
    const reason = typeof c.state_reason === "string" ? c.state_reason : null;
    super(`Connector ${id ?? "unknown"} is in error: ${reason ?? "unknown reason"}`);
    this.connector = connector;
    this.connectorId = id;
    this.status = typeof c.status === "string" ? c.status : null;
    this.stateReason = reason;
    this.statusMessage = typeof c.status_message === "string" ? c.status_message : null;
  }
}

/**
 * The connector did not reach a final status in time. Check it again later with `connectors.getConnector`.
 * A `ConnectorError`: `stateReason` is usually empty, the connector is still settling.
 */
export class ConnectorTimeoutError extends ConnectorError {
  readonly waited: number;
  constructor(connector: Record<string, unknown> | null, waitedSeconds: number) {
    super(connector);
    const c = connector ?? {};
    this.message = `Connector ${typeof c.id === "string" ? c.id : "unknown"} still "${this.status ?? "unknown"}" after ${Math.round(waitedSeconds)} s`;
    this.waited = waitedSeconds;
  }
}

/** The result types an account helper returns; an `AccountError` carries one of them as `result`. */
export type AccountResult =
  | import("./accounts.js").Customer
  | import("./accounts.js").Team
  | import("./accounts.js").Team[]
  | import("./accounts.js").Member
  | import("./accounts.js").RemoveResult
  | import("./accounts.js").ActivateResult
  | import("./accounts.js").SyncResult
  | import("./accounts.js").OffboardResult
  | string[];

/**
 * An account helper stopped part-way. `step` names the step it reached, `result` is the result so far
 * (the same type the helper returns) and `cause` is the error that stopped it. Run the helper again
 * with the same input: it finds what exists and carries on. `find(ErrorClass)` returns the first error
 * of that class in the cause chain.
 */
export class AccountError<T = AccountResult> extends IntelligenceCloudError {
  readonly step: string;
  readonly result: T;
  constructor(step: string, result: T, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(`Stopped at step "${step}": ${why}. Run the helper again to continue.`, { cause });
    this.step = step;
    this.result = result;
  }

  /**
   * The first error of `type` in the cause chain (`cause`, its `cause` ...), or undefined. A line another
   * location holds arrives as AccountError, then ExtensionMappingError, then ConflictError:
   * `err.find(ConflictError)` returns the ConflictError.
   */
  find<E extends Error>(type: abstract new (...args: any[]) => E): E | undefined {
    const seen = new Set<unknown>();
    let err: unknown = (this as { cause?: unknown }).cause;
    while (err !== undefined && err !== null && !seen.has(err)) {
      seen.add(err);
      if (err instanceof type) return err;
      err = typeof err === "object" ? (err as { cause?: unknown }).cause : undefined;
    }
    return undefined;
  }
}

/**
 * The helper needs the other kind of login. Account helpers (`client.accounts`) need an administrator
 * login. Conversation helpers (`client.conversations`) need the person's own user login: their own API key,
 * or their sign-in (email and password, deprecated). Admin and reseller keys get no conversation data.
 */
export class WrongLoginError extends IntelligenceCloudError {
  readonly role: string | null;
  readonly needed: "admin" | "user";
  constructor(role: string | null, needed: "admin" | "user") {
    super(
      needed === "admin"
        ? `This login has role "${role ?? "unknown"}". Account helpers need an administrator login: create the client with an administrator's API key.`
        : `This login has role "${role ?? "unknown"}". Conversation helpers need a user login: a frontline user's own API key (the person whose calls, tasks and alerts you want), or their sign-in.`,
    );
    this.role = role;
    this.needed = needed;
  }
}

/**
 * `client.intelligence` conversation data needs a frontline login: the frontline user's own API key, or their
 * sign-in. Admin logins and admin keys see empty lists by design. A `WrongLoginError`, kept under this name for
 * `client.intelligence`.
 */
export class FrontlineRequiredError extends WrongLoginError {
  constructor(role: string | null) {
    super(role, "user");
    this.message = `This login has role "${role ?? "unknown"}". Conversation data (calls, alerts, tasks, insights) needs a frontline_user login, such as a frontline user's own API key; admin logins get empty lists.`;
  }
}

/**
 * A helper created or updated the user, but the API refused the user's number mapping
 * (usually a connector that is not running yet, or an extension another location monitors).
 * Fix the cause, then run the helper again (it finds the user and carries on) or call `accounts.syncLines`.
 */
export class ExtensionMappingError extends IntelligenceCloudError {
  readonly userId: string | null;
  constructor(userId: string | null, cause: unknown) {
    super(
      `User ${userId ?? "unknown"}: numbers not mapped (${cause instanceof Error ? cause.message : String(cause)}). ` +
        "Number mappings need an active connector and extensions no other location monitors.",
      { cause },
    );
    this.userId = userId;
  }
}

/** The webhook body is not JSON, not a JSON object, or a malformed After Call event. Answer 400. */
export class WebhookPayloadError extends IntelligenceCloudError {}

/** The webhook body is larger than the limit (`MAX_EVENT_BYTES`, 256 KB by default). Answer 413. */
export class PayloadTooLargeError extends WebhookPayloadError {}

/** Why a webhook request did not verify (`WebhookSignatureError.reason`). */
export type WebhookSignatureReason =
  | "missing_headers"
  | "invalid_timestamp"
  | "timestamp_too_old"
  | "timestamp_too_new"
  | "no_matching_signature";

const VERIFICATION_TEXT: Record<WebhookSignatureReason, string> = {
  missing_headers: "The request has no webhook-id, webhook-timestamp or webhook-signature header.",
  invalid_timestamp: "webhook-timestamp is not a Unix time in seconds.",
  timestamp_too_old: "webhook-timestamp is older than the tolerance.",
  timestamp_too_new: "webhook-timestamp is further ahead than the tolerance.",
  no_matching_signature: "No signature matches the signing secret.",
};

/**
 * The webhook request did not verify (`verifyWebhook`): headers missing, a timestamp outside the tolerance,
 * or no signature made with your secret. Answer 401 and do nothing with the body. `reason` says why; the
 * message never contains the secret or a signature.
 */
export class WebhookSignatureError extends IntelligenceCloudError {
  readonly reason: WebhookSignatureReason;
  constructor(reason: WebhookSignatureReason) {
    super(VERIFICATION_TEXT[reason]);
    this.reason = reason;
  }
}

export const EXTENSION_CONFLICT_MESSAGE = "Extension is already monitored at another location.";

// brand every error class (the prototype chain carries the parents' brands)
for (const cls of [
  IntelligenceCloudError, ApiError, AuthError, ApiKeyNotAllowedError, MfaRequiredError, PasswordExpiredError, NotFoundError, ConflictError,
  ValidationError, RateLimitError, NetworkError, InvalidRequestError, ConnectorError, ConnectorTimeoutError,
  AccountError, WrongLoginError, FrontlineRequiredError, ExtensionMappingError, WebhookPayloadError, PayloadTooLargeError, WebhookSignatureError,
]) {
  Object.defineProperty(cls.prototype, brandOf(cls.name), { value: true, enumerable: false });
}
