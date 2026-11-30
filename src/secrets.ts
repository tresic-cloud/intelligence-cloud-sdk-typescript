// Connector settings carry a connection key. Values whose names look like secrets are hidden wherever
// the object is printed or serialised: JSON.stringify, util.inspect / console.log, String(). The real
// values are still there for the SDK to send to the API (`plainConfig`).

import { InvalidRequestError } from "./errors.js";

const SECRET_WORDS = ["key", "secret", "token", "password", "passwd", "pwd", "credential", "auth"];
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/** True when a setting's name contains key, secret, token, password, passwd, pwd, credential or auth. */
export function isSecretName(name: unknown): boolean {
  const low = String(name).toLowerCase();
  return SECRET_WORDS.some((w) => low.includes(w));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A copy with every value under a secret-like name replaced by `***`, at any depth. */
export function maskedConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskedConfig);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) out[k] = isSecretName(k) ? "***" : maskedConfig(value[k]);
    return out;
  }
  return value;
}

/** A deep copy holding the real values, for the request body. */
export function plainConfig<T = Record<string, unknown>>(value: unknown): T {
  if (Array.isArray(value)) return value.map((v) => plainConfig(v)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) out[k] = plainConfig(value[k]);
    return out as T;
  }
  return value as T;
}

const guarded = new WeakSet<object>();
const BRAND = Symbol.for("intelligence-cloud.ConnectorSpec");

/** True for a ConnectorSpec, also one made by the other build (ESM or CommonJS) of this package. */
export function isConnectorSpec(v: unknown): v is ConnectorSpec {
  return v !== null && typeof v === "object" && (v as Record<symbol, unknown>)[BRAND] === true;
}

const UNSAFE_KEYS = ["__proto__", "constructor", "prototype"];

function assertSafeKeys(value: unknown): void {
  if (Array.isArray(value)) value.forEach(assertSafeKeys);
  else if (value !== null && typeof value === "object") {
    for (const k of Object.keys(value)) {
      if (UNSAFE_KEYS.includes(k)) throw new InvalidRequestError(`ConnectorSpec.config: "${k}" is not allowed as a setting name`);
      assertSafeKeys((value as Record<string, unknown>)[k]);
    }
  }
}

function hide(target: object, show: () => unknown): void {
  const text = () => JSON.stringify(show());
  Object.defineProperty(target, "toJSON", { value: show, enumerable: false });
  Object.defineProperty(target, "toString", { value: text, enumerable: false });
  Object.defineProperty(target, INSPECT, {
    value: (_depth: number, options: unknown, inspect?: (v: unknown, o: unknown) => string) =>
      inspect ? inspect(show(), options) : text(),
    enumerable: false,
  });
}

/**
 * Wrap settings so they print masked at any depth, including values assigned later
 * (`config.extra = { password: "…" }`). Reading a value returns it as given.
 */
export function guardConfig<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (guarded.has(value as object)) return value;
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  assertSafeKeys(value);
  const target: any = Array.isArray(value) ? [] : Object.create(null);
  for (const k of Object.keys(value as object)) target[k] = guardConfig((value as any)[k]);
  hide(target, () => maskedConfig(target));
  const proxy = new Proxy(target, {
    set(t, k, v) {
      if (typeof k === "string" && UNSAFE_KEYS.includes(k)) throw new InvalidRequestError(`ConnectorSpec.config: "${k}" is not allowed as a setting name`);
      t[k] = typeof k === "string" ? guardConfig(v) : v;
      return true;
    },
  });
  guarded.add(proxy);
  return proxy as T;
}

/**
 * A connection to a phone system. `type` is the platform as the API names it
 * (`connectors.listConnectorTypes()`); `config` is that platform's own settings, sent to the API as
 * given. The connection key is sent when the connector is created or repaired and is never kept,
 * logged or shown: give it in full each time.
 */
export class ConnectorSpec {
  type: string;
  /** Default `"<team name> phone system"`. */
  name?: string;
  /** Seconds to wait for a new connector to settle. Default 600. */
  timeout: number;
  private declare _config: Record<string, unknown>;

  constructor(type: string, config: Record<string, unknown>, options: { name?: string; timeout?: number } = {}) {
    this.type = type;
    this.name = options.name;
    this.timeout = options.timeout ?? 600;
    Object.defineProperty(this, "_config", { value: undefined, writable: true, enumerable: false });
    this.config = config;
  }

  /** The platform's settings. Values whose names contain key, secret, token, password, passwd, pwd, credential or auth print as `***`. */
  get config(): Record<string, unknown> {
    return this._config;
  }
  set config(value: Record<string, unknown>) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new InvalidRequestError("ConnectorSpec.config must be an object");
    }
    this._config = guardConfig({ ...value });
  }

  /** The documented phone system: its API root (ending in /ns-api/v2), its domain and a read/write key. */
  static netsapiens(
    apiUrl: string,
    domain: string,
    apiKey: string,
    options: { name?: string; timeout?: number } = {},
  ): ConnectorSpec {
    return new ConnectorSpec("netsapiens", { api_url: apiUrl, domain, api_key: apiKey }, options);
  }

  get [BRAND](): boolean {
    return true;
  }

  toJSON(): unknown {
    return { type: this.type, config: maskedConfig(this._config), name: this.name ?? null, timeout: this.timeout };
  }

  toString(): string {
    return `ConnectorSpec(${JSON.stringify(this.toJSON())})`;
  }

  [INSPECT](_depth: number, options: unknown, inspect?: (v: unknown, o: unknown) => string): string {
    return inspect ? `ConnectorSpec ${inspect(this.toJSON(), options)}` : this.toString();
  }
}
