// API key sign-in (0.4.0): the shape and checksum check, the header, a final 401, the 403 refusal, redaction,
// the password deprecation warning, mfaOff and the fake.
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  ApiKeyNotAllowedError,
  AuthError,
  Client,
  FrontlineRequiredError,
  IntelligenceCloudError,
  InvalidRequestError,
  NotFoundError,
  WrongLoginError,
} from "../../src/index.js";
import { apiKeyChecksum, isApiKey, redactKeys } from "../../src/apikey.js";
import { FAKE_API_KEY, FAKE_REVOKED_API_KEY, FakeAPI } from "../../src/testing/index.js";
import { jsonResponse, type Seen } from "./mock-fetch.js";
import { person, spec } from "./support.js";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/api_key_vectors.json", import.meta.url), "utf8")) as {
  valid: string[];
  invalid: { name: string; key: string }[];
};
const KEY = vectors.valid[0]!;

function keyClient(handler: (r: Seen) => Response | Promise<Response>, options: Record<string, unknown> = {}) {
  const requests: Seen[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const seen: Seen = { method: init.method ?? "GET", path: url.pathname.replace(/^\/api\/v1/, ""), headers, body: init.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(seen);
    return handler(seen);
  };
  const client = new Client({ apiKey: KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, random: () => 0.5, ...options } as never);
  return { client, requests };
}

const me = () => jsonResponse(200, { data: { id: "u1", role: "reseller_admin", reseller_id: "r1", user_type: "reseller_user" } });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the key check (shared vectors)", () => {
  it.each(vectors.valid)("accepts %s", (key) => {
    expect(isApiKey(key)).toBe(true);
    expect(() => new Client({ apiKey: key, fetch: (async () => me()) as typeof fetch })).not.toThrow();
  });

  it.each(vectors.invalid.map((v) => [v.name, v.key] as const))("refuses %s before any request, without echoing the value", (_name, key) => {
    let sent = 0;
    const f = (async () => {
      sent++;
      return me();
    }) as typeof fetch;
    expect(isApiKey(key)).toBe(false);
    let err: unknown;
    try {
      new Client({ apiKey: key, fetch: f });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect((err as Error).message).toBe("apiKey: this is not an Intelligence Cloud API key. Check that it was copied whole.");
    if (key.length > 8) expect((err as Error).message).not.toContain(key.trim().slice(4, 30));
    expect(sent).toBe(0);
  });

  it("the checksum is CRC-32 in base62, padded to 6", () => {
    const parts = KEY.split("_");
    expect(apiKeyChecksum(parts.slice(0, 4).join("_"))).toBe(parts[4]);
  });
});

describe("credentials", () => {
  it("apiKey with email or password is refused", () => {
    expect(() => new Client({ apiKey: KEY, email: "a@example.com", password: "pw" })).toThrow("Use either apiKey or email and password, not both.");
    expect(() => new Client({ apiKey: KEY, email: "a@example.com" })).toThrow(InvalidRequestError);
  });

  it("apiKey with a token store is refused", async () => {
    const { MemoryTokenStore } = await import("../../src/index.js");
    expect(() => new Client({ apiKey: KEY, tokenStore: new MemoryTokenStore() })).toThrow(/tokenStore is not used with an API key/);
  });

  it("reads IC_API_KEY when no credentials are given; explicit arguments win", async () => {
    vi.stubEnv("IC_API_KEY", KEY);
    const seen: string[] = [];
    const f = (async (_u: unknown, init: RequestInit = {}) => {
      seen.push((init.headers as Record<string, string>).Authorization!);
      return me();
    }) as typeof fetch;
    const c = new Client({ fetch: f });
    expect(c.authMethod).toBe("api_key");
    await c.account.getMe();
    expect(seen).toEqual([`Bearer ${KEY}`]);
    const p = new Client({ email: "a@example.com", password: "pw", fetch: f, quietDeprecations: true } as never);
    expect(p.authMethod).toBe("password");
  });

  it("a bad IC_API_KEY is refused like a bad argument", () => {
    vi.stubEnv("IC_API_KEY", "icl_live_nope");
    expect(() => new Client()).toThrow(InvalidRequestError);
  });

  it("no credentials at all is refused", () => {
    vi.stubEnv("IC_API_KEY", "");
    expect(() => new Client()).toThrow(/Give apiKey/);
  });

  it("the key is never printed with the client", () => {
    const { client } = keyClient(() => me());
    expect(inspect(client, { depth: 6 })).not.toContain(KEY.split("_")[3]!);
    expect(JSON.stringify(client.core)).not.toContain(KEY.split("_")[3]!);
  });
});

describe("requests with a key", () => {
  it("sends the key on every request and never signs in", async () => {
    const { client, requests } = keyClient((r) => (r.path === "/me" ? me() : jsonResponse(200, { data: [], pagination: { has_more: false } })));
    await client.account.getMe();
    await client.companies.listCompanies("r1");
    expect(requests.map((r) => r.path)).toEqual(["/me", "/resellers/r1/companies"]);
    expect(requests.every((r) => r.headers.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(requests.some((r) => r.path.startsWith("/auth/"))).toBe(false);
  });

  it("a 401 is final: AuthError API_KEY_INVALID, one request, no sign-in", async () => {
    const { client, requests } = keyClient(() =>
      jsonResponse(401, { error: { code: "API_KEY_INVALID", message: "The API key cannot be used." } }, { "www-authenticate": 'Bearer error="invalid_token"' }),
    );
    const err = await client.account.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe("API_KEY_INVALID");
    expect(err.message).toContain("Ask for a new key");
    expect(requests).toHaveLength(1);
  });

  it("403 API_KEY_NOT_ALLOWED from the platform is ApiKeyNotAllowedError naming the operation", async () => {
    const { client, requests } = keyClient(() => jsonResponse(403, { error: { code: "API_KEY_NOT_ALLOWED", message: "API keys cannot be used for this request.", request_id: "req-1" } }));
    const err = await client.products.listProducts().catch((e) => e);
    expect(requests).toHaveLength(1); // sent: the platform may open it to keys later
    expect(err).toBeInstanceOf(ApiKeyNotAllowedError);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.operation).toBe("GET /products");
    expect(err.message).toBe("HTTP 403 API_KEY_NOT_ALLOWED: GET /products is not available with an API key. (request_id req-1)");
  });

  it("requests no key may make are refused before sending, as in every SDK", async () => {
    const { client, requests } = keyClient(() => me());
    const cid = "0193b6d0-0000-7a3b-8c4d-00000000abcd";
    const mfa = await client.companies.updateCompany(cid, { mfa_enforced: false } as never).catch((e) => e);
    expect(mfa).toBeInstanceOf(ApiKeyNotAllowedError);
    expect(mfa.operation).toBe("PATCH /companies/{companyId}");
    expect(mfa.message).not.toContain("abcd");
    const summary = await client.companies.getCompaniesMfaSummary(cid).catch((e) => e);
    expect(summary).toBeInstanceOf(ApiKeyNotAllowedError);
    expect(summary.operation).toBe("GET /resellers/{resellerId}/companies/mfa");
    expect(requests).toHaveLength(0);
  });

  it("another 403 stays an ApiError", async () => {
    const { client } = keyClient(() => jsonResponse(403, { error: { code: "FORBIDDEN", message: "no" } }));
    const err = await client.account.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(ApiKeyNotAllowedError);
  });

  it("a 503 is retried as before", async () => {
    let n = 0;
    const { client, requests } = keyClient(() => (++n < 3 ? jsonResponse(503, { error: { code: "SERVICE_UNAVAILABLE", message: "x" } }) : me()));
    await client.account.getMe();
    expect(requests).toHaveLength(3);
  });

  it("logout() on a key client is InvalidRequestError, as in every SDK", async () => {
    const { client, requests } = keyClient(() => me());
    await expect(client.logout()).rejects.toBeInstanceOf(InvalidRequestError);
    expect(requests).toHaveLength(0);
  });
});

describe("redaction", () => {
  it("replaces keys in any text", () => {
    const [, env, lookup] = KEY.split("_");
    expect(redactKeys(`key ${KEY} end`)).toBe(`key icl_${env}_${lookup}_[REDACTED] end`);
    expect(redactKeys("bad icl_live_short_x")).toBe("bad icl_[REDACTED]");
    expect(redactKeys("no keys here")).toBe("no keys here");
  });

  it("error messages, later messages, server text and nested errors never hold a key", () => {
    const secret = KEY.split("_")[3]!;
    const e = new InvalidRequestError(`value ${KEY}`);
    expect(e.message).not.toContain(secret);
    expect(String(e.stack)).not.toContain(secret);
    e.message = `again ${KEY}`;
    expect(e.message).not.toContain(secret);
    const a = new ApiError(400, "X", "m", { serverMessage: `echo ${KEY}` });
    expect(a.serverMessage).not.toContain(secret);
    const outer = new IntelligenceCloudError(`wrapped: ${new NotFoundError(404, null, `id ${KEY}`).message}`);
    expect(outer.message).not.toContain(secret);
    expect(inspect(outer)).not.toContain(secret);
  });

  it("the Authorization header never appears in an error", async () => {
    const { client } = keyClient(() => jsonResponse(500, { error: { code: "INTERNAL", message: "x" } }), { maxRetries: 0 });
    const err = await client.account.getMe().catch((e) => e);
    expect(inspect(err, { depth: 8 })).not.toContain(KEY.split("_")[3]!);
  });
});

describe("password sign-in is deprecated", () => {
  it("warns once per process", async () => {
    vi.resetModules();
    const fresh = await import("../../src/index.js");
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const f = (async () => me()) as typeof fetch;
    new fresh.Client({ email: "a@example.com", password: "pw", fetch: f });
    new fresh.Client({ email: "b@example.com", password: "pw", fetch: f });
    new fresh.Client({ apiKey: KEY, fetch: f });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toBe(
      "Signing in with an email and password is deprecated and will be retired on 31 March 2027. Use an API key: see https://docs.intelligence.cloud/sdk/moving-from-0-3",
    );
    expect(spy.mock.calls[0]![1]).toEqual({ type: "DeprecationWarning", code: "IC_PASSWORD_SIGN_IN" });
  });
});

describe("mfaOff", () => {
  it("with a key: ApiKeyNotAllowedError before anything is sent", async () => {
    const api = new FakeAPI();
    const c = api.client({ apiKey: FAKE_API_KEY });
    const err = await c.accounts.createCustomer(spec({ mfaOff: true })).catch((e) => e);
    expect(err).toBeInstanceOf(ApiKeyNotAllowedError);
    expect(err.message).toBe("Switching sign-in codes off is not available with an API key.");
    expect(api.requests).toHaveLength(0);
  });

  it("with a password: works, and warns once", async () => {
    vi.resetModules();
    const fresh = await import("../../src/testing/index.js");
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const api = new fresh.FakeAPI();
    // a client built outside the testing module's helpers, so the warning is not silenced
    const c = new (await import("../../src/index.js")).Client({ email: "admin.9@example.com", password: "pw", fetch: api.fetch, sleep: async () => {} });
    const cust = await c.accounts.createCustomer(spec({ mfaOff: true }));
    expect(cust.companyId).toBeTruthy();
    expect(spy.mock.calls.map((x) => (x[1] as { code: string }).code)).toContain("IC_MFA_OFF");
  });
});

describe("the fake and keys", () => {
  it("a key client is the reseller admin and runs the account helpers", async () => {
    const api = new FakeAPI();
    const c = api.client({ apiKey: FAKE_API_KEY });
    expect(c.authMethod).toBe("api_key");
    const cust = await c.accounts.createCustomer(spec({ mfaOff: false }));
    const m = await c.accounts.addBaseUser(cust, person(1), { team: cust.teams[0]!, line: "2101" });
    expect(m.userId).toBeTruthy();
    expect(api.authLog).toEqual([]);
  });

  it("refuses what the platform refuses for a key", async () => {
    const api = new FakeAPI();
    const c = api.client({ apiKey: FAKE_API_KEY });
    const s = await api.seedCustomer({ people: false });
    for (const call of [
      () => c.products.listProducts(),
      () => c.connectors.listConnectorTypes(),
      () => c.companies.getCompaniesMfaSummary("00000000-0000-4000-8000-0000000000aa"),
      () => c.companies.updateCompany(s.companyId, { mfa_enforced: false } as never),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(ApiKeyNotAllowedError);
    }
    await expect(c.companies.updateCompany(s.companyId, { company_name: "Riverbend Auto" } as never)).resolves.toBeTruthy();
  });

  it("FAKE_REVOKED_API_KEY answers 401 API_KEY_INVALID", async () => {
    const api = new FakeAPI();
    const err = await api.client({ apiKey: FAKE_REVOKED_API_KEY }).account.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe("API_KEY_INVALID");
  });

  it("a key client with no role is the reseller admin, whatever role the fake was given", async () => {
    const api = new FakeAPI({ role: "user" });
    const c = api.client({ apiKey: FAKE_API_KEY });
    expect((await c.account.getMe()).data).toMatchObject({ role: "reseller_admin" });
    expect(api.client({ apiKey: FAKE_API_KEY, role: "admin" }).authMethod).toBe("api_key");
  });

  it("a key with a role or asUser the fake does not know is refused before anything is sent", () => {
    const api = new FakeAPI();
    expect(() => api.client({ apiKey: FAKE_API_KEY, role: "location_admin" as never })).toThrow(InvalidRequestError);
    expect(() => api.client({ apiKey: FAKE_API_KEY, role: "admin", asUser: "base.user11@example.com" })).toThrow('asUser needs role: "user"');
    expect(() => api.client({ apiKey: FAKE_API_KEY, asUser: "base.user11@example.com" })).toThrow('asUser needs role: "user"');
    expect(() => api.client({ apiKey: FAKE_API_KEY, role: "user", asUser: "nobody@example.com" })).toThrow(InvalidRequestError);
    expect(() => api.client({ apiKey: 42 as never, role: "user" })).toThrow(InvalidRequestError); // not a key: nothing is recorded
    expect(api.requests).toHaveLength(0);
  });
});

// IDB-3188 (story IDB-3180): a frontline user may own an API key. The key acts exactly as that person, conversation
// data included. Admin and reseller keys still get no conversation data.
describe("the fake and a frontline user's own key", () => {
  async function seeded() {
    const api = new FakeAPI();
    const s = await api.seedCustomer();
    api.seedCalls(4, { locationId: s.customer.teams[0]!.locationId, recording: true, topics: true });
    return { api, s };
  }

  it("a key with role user and asUser reads that person's conversation data, with no sign-in", async () => {
    const { api } = await seeded();
    const key = api.client({ apiKey: FAKE_API_KEY, role: "user", asUser: "base.user11@example.com" });
    const password = api.client({ role: "user", asUser: "base.user11@example.com" });
    expect(key.authMethod).toBe("api_key");
    expect((await key.conversations.me()).email).toBe("base.user11@example.com");
    expect((await key.conversations.calls()).map((b) => b.id)).toEqual((await password.conversations.calls()).map((b) => b.id));
    expect((await key.conversations.calls()).length).toBe(2);
    expect(await key.conversations.alerts()).toEqual([]);
    expect((await key.intelligence.whoami()).role).toBe("frontline_user");
    expect((await key.intelligence.searchCalls()).items.length).toBe(2);
    expect(api.authLog.map(([, email]) => email)).toEqual(["base.user11@example.com"]); // the password client only
  });

  it("a manager's key sees their teams, as their password does", async () => {
    const { api, s } = await seeded();
    const manager = api.client({ apiKey: api.newApiKey(), role: "user", asUser: s.managers["dana.cho@example.com"] });
    expect((await manager.conversations.calls()).length).toBe(4);
    expect((await manager.conversations.alerts()).length).toBe(2);
    expect(api.authLog).toEqual([]);
  });

  it("a key with role user and no asUser is a frontline login that sees every seeded call", async () => {
    const api = new FakeAPI();
    api.seedCalls(3);
    const c = api.client({ apiKey: FAKE_API_KEY, role: "user" });
    expect((await c.account.getMe()).data).toMatchObject({ role: "frontline_user", user_type: "company_user" });
    const same = api.client({ apiKey: FAKE_API_KEY, role: "frontline_user" as never }); // the platform's role name works too
    expect((await same.account.getMe()).data).toMatchObject({ role: "frontline_user" });
    expect((await c.conversations.calls()).length).toBe(3);
    expect(api.authLog).toEqual([]);
  });

  it("two people, each with their own key, see their own calls", async () => {
    const { api } = await seeded();
    const fran = api.client({ apiKey: api.newApiKey(), role: "user", asUser: "base.user11@example.com" });
    const finn = api.client({ apiKey: api.newApiKey(), role: "user", asUser: "base.user12@example.com" });
    const ids = async (c: Client) => (await c.conversations.calls()).map((b) => b.id).sort();
    const franIds = await ids(fran);
    const finnIds = await ids(finn);
    expect(franIds.length).toBe(2);
    expect(franIds).toEqual(await ids(api.client({ role: "user", asUser: "base.user11@example.com" })));
    expect(finnIds).toEqual(await ids(api.client({ role: "user", asUser: "base.user12@example.com" })));
    expect(franIds).not.toEqual(finnIds);
  });

  it("a deactivated person's key answers 401 API_KEY_INVALID on the next call", async () => {
    const { api, s } = await seeded();
    const person = s.people.find((p) => p.email === "base.user11@example.com")!;
    const c = api.client({ apiKey: api.newApiKey(), role: "user", asUser: person.email });
    expect((await c.conversations.calls()).length).toBe(2);
    await api.client({ apiKey: FAKE_API_KEY }).users.deactivateCompanyUser(s.companyId, person.userId);
    const err = await c.conversations.calls().catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe("API_KEY_INVALID");
    expect(api.requests.at(-1)!.answer).toBe(401);
    // another person's key and the admin key keep working
    const other = api.client({ apiKey: api.newApiKey(), role: "user", asUser: "base.user12@example.com" });
    expect((await other.conversations.calls()).length).toBe(2);
    expect((await api.client({ apiKey: FAKE_API_KEY }).account.getMe()).data).toMatchObject({ role: "reseller_admin" });
  });

  it("deactivating a person revokes their key for good: reactivating does not bring it back", async () => {
    const { api, s } = await seeded();
    const person = s.people.find((p) => p.email === "base.user11@example.com")!;
    const c = api.client({ apiKey: api.newApiKey(), role: "user", asUser: person.email });
    expect((await c.conversations.calls()).length).toBe(2);
    const admin = api.client({ apiKey: FAKE_API_KEY });
    await admin.users.deactivateCompanyUser(s.companyId, person.userId);
    await admin.users.reactivateCompanyUser(s.companyId, person.userId);
    const err = await c.conversations.calls().catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe("API_KEY_INVALID");
    // a new key for the reactivated person works
    const fresh = api.client({ apiKey: api.newApiKey(), role: "user", asUser: person.email });
    expect((await fresh.conversations.calls()).length).toBe(2);
  });

  it("deactivating a company revokes the keys of every person in it, for good", async () => {
    const { api, s } = await seeded();
    const fran = api.client({ apiKey: api.newApiKey(), role: "user", asUser: "base.user11@example.com" });
    const dana = api.client({ apiKey: api.newApiKey(), role: "user", asUser: "dana.cho@example.com" });
    const generic = api.client({ apiKey: api.newApiKey(), role: "user" }); // not a seeded person: no company
    expect((await fran.conversations.calls()).length).toBe(2);
    const admin = api.client({ apiKey: FAKE_API_KEY });
    await admin.companies.deactivateCompany(s.companyId);
    for (const c of [fran, dana]) {
      const err = await c.conversations.calls().catch((e) => e);
      expect(err).toBeInstanceOf(AuthError);
      expect(err.code).toBe("API_KEY_INVALID");
    }
    await admin.companies.reactivateCompany(s.companyId);
    const again = await fran.conversations.calls().catch((e) => e);
    expect(again.code).toBe("API_KEY_INVALID");
    expect((await generic.account.getMe()).data).toMatchObject({ role: "frontline_user" });
    expect((await admin.account.getMe()).data).toMatchObject({ role: "reseller_admin" });
  });

  it("the wrong-login messages point to the person's own API key", () => {
    expect(new WrongLoginError("reseller_admin", "user").message).toBe(
      'This login has role "reseller_admin". Conversation helpers need a user login: a frontline user\'s own API key (the person whose calls, tasks and alerts you want), or their sign-in.',
    );
    expect(new FrontlineRequiredError("customer_admin").message).toBe(
      'This login has role "customer_admin". Conversation data (calls, alerts, tasks, insights) needs a frontline_user login, such as a frontline user\'s own API key; admin logins get empty lists.',
    );
    expect(new WrongLoginError("frontline_user", "admin").message).toBe(
      'This login has role "frontline_user". Account helpers need an administrator login: create the client with an administrator\'s API key.',
    );
  });

  it("an admin key still gets no conversation data", async () => {
    const { api } = await seeded();
    const admin = api.client({ apiKey: FAKE_API_KEY });
    await expect(admin.conversations.calls()).rejects.toBeInstanceOf(WrongLoginError);
    await expect(admin.intelligence.searchCalls()).rejects.toBeInstanceOf(FrontlineRequiredError);
    const raw = await admin.calls.listCalls({} as never);
    expect(raw.items).toEqual([]);
  });

  it("a frontline key is refused what every key is refused", async () => {
    const { api } = await seeded();
    const c = api.client({ apiKey: FAKE_API_KEY, role: "user", asUser: "base.user11@example.com" });
    await expect(c.products.listProducts()).rejects.toBeInstanceOf(ApiKeyNotAllowedError);
    const revoked = await api.client({ apiKey: FAKE_REVOKED_API_KEY, role: "user", asUser: "base.user11@example.com" }).conversations.calls().catch((e) => e);
    expect(revoked).toBeInstanceOf(AuthError);
    expect(revoked.code).toBe("API_KEY_INVALID");
  });

  it("one key belongs to one login: giving it to another is refused", async () => {
    const { api } = await seeded();
    const key = api.newApiKey();
    api.client({ apiKey: key, role: "user", asUser: "base.user11@example.com" });
    api.client({ apiKey: key, role: "user", asUser: "base.user11@example.com" }); // the same person again is fine
    const err = (() => {
      try {
        api.client({ apiKey: key, role: "user", asUser: "base.user12@example.com" });
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect(err!.message).toBe("This API key already belongs to another login in this fake; use api.newApiKey() for a second one.");
    expect(err!.message).not.toContain(key.slice(9));
    expect(() => api.client({ apiKey: key })).toThrow(InvalidRequestError);
    api.client({ apiKey: FAKE_API_KEY });
    expect(() => api.client({ apiKey: FAKE_API_KEY, role: "user" })).toThrow(InvalidRequestError);
  });

  it("newApiKey returns a new valid key each time", () => {
    const api = new FakeAPI();
    const keys = [api.newApiKey(), api.newApiKey(), new FakeAPI().newApiKey()];
    for (const k of keys) expect(isApiKey(k)).toBe(true);
    expect(new Set(keys).size).toBe(3);
    expect(keys).not.toContain(FAKE_API_KEY);
    expect(keys).not.toContain(FAKE_REVOKED_API_KEY);
  });

  it("a key the fake never gave to a login still acts as the reseller admin", async () => {
    const api = new FakeAPI();
    api.client({ apiKey: FAKE_API_KEY, role: "user" });
    const raw = new Client({ apiKey: api.newApiKey(), fetch: api.fetch, sleep: async () => {} });
    expect((await raw.account.getMe()).data).toMatchObject({ role: "reseller_admin" });
  });
});
