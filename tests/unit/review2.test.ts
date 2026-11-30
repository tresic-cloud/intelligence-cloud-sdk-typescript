import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileTokenStore,
  InvalidRequestError,
  PasswordExpiredError,
  RateLimitError,
} from "../../src/index.js";
import { FakeApi, id } from "./fake.js";

describe("transport and auth", () => {
  it("refuses a non-https base URL except on localhost", () => {
    const api = new FakeApi();
    expect(() => api.client({ baseUrl: "http://api.example.com/api/v1" })).toThrow(InvalidRequestError);
    expect(() => api.client({ baseUrl: "http://localhost:8080/api/v1" })).not.toThrow();
    expect(() => api.client({ baseUrl: "http://127.0.0.1:8080/api/v1" })).not.toThrow();
  });

  it("does not wait on a Retry-After over 60 seconds: raises RateLimitError", async () => {
    const api = new FakeApi();
    const sleeps: number[] = [];
    api.on("GET", "/products", () => ({ status: 429, body: {}, headers: { "retry-after": "3600" } }));
    const err = await api.client({ sleep: async (ms) => void sleeps.push(ms) }).products.listProducts().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfter).toBe(3600);
    expect(sleeps).toEqual([]);
    expect(api.count("GET", "/products")).toBe(1);
  });

  it("a rate-limited refresh retries the same refresh token and never signs in", async () => {
    const api = new FakeApi();
    const sleeps: number[] = [];
    const c = api.client({ sleep: async (ms) => void sleeps.push(ms) });
    await c.account.getMe();
    let n = 0;
    const seen: string[] = [];
    api.on("POST", "/auth/refresh", (req) => {
      seen.push(req.body.refresh_token);
      if (n++ < 2) return { status: 429, body: {}, headers: { "retry-after": "2" } };
      api.liveRefresh.delete(req.body.refresh_token);
      return { status: 200, body: api.tokens() };
    });
    api.tokenN++;
    await c.account.getMe();
    expect(seen).toEqual(["refresh-1", "refresh-1", "refresh-1"]);
    expect(api.count("POST", "/auth/login")).toBe(1);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it("raises RateLimitError when the refresh stays rate limited, and keeps the token for later", async () => {
    const api = new FakeApi();
    const store = new (await import("../../src/index.js")).MemoryTokenStore();
    const c = api.client({ tokenStore: store });
    await c.account.getMe();
    api.on("POST", "/auth/refresh", () => ({ status: 429, body: {} }));
    api.tokenN++;
    const err = await c.account.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(api.count("POST", "/auth/login")).toBe(1);
    expect(store.get()?.refreshToken).toBe("refresh-1");
  });

  it("loginRateLimitWait: 0 raises at once on a login 429", async () => {
    const api = new FakeApi();
    api.loginStatus = { status: 429, body: {} };
    const sleeps: number[] = [];
    const err = await api.client({ loginRateLimitWait: 0, sleep: async (ms) => void sleeps.push(ms) }).account.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(sleeps).toEqual([]);
  });

  it("raises PasswordExpiredError on a password_expired sign-in", async () => {
    const api = new FakeApi();
    api.loginStatus = { status: 200, body: { ...api.tokens(), password_expired: true } };
    const err = await api.client().account.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(PasswordExpiredError);
    expect(err.code).toBe("password_expired");
  });

  it("runs sign-in and renewal inside the store's lock", async () => {
    const api = new FakeApi();
    const events: string[] = [];
    let t: any = null;
    const store = {
      get: () => t,
      set: (x: any) => void (t = x),
      withLock: async <T>(fn: () => Promise<T>) => {
        events.push("lock");
        try {
          return await fn();
        } finally {
          events.push("unlock");
        }
      },
    };
    const c = api.client({ tokenStore: store });
    await c.account.getMe();
    api.tokenN++;
    await c.account.getMe();
    expect(events).toEqual(["lock", "unlock", "lock", "unlock"]);
  });

  it("reuses tokens another process renewed while it waited for the lock", async () => {
    const api = new FakeApi();
    let t: any = null;
    const store = { get: () => t, set: (x: any) => void (t = x), withLock: async <T>(fn: () => Promise<T>) => {
      // another process renewed first
      t = { accessToken: `access-${api.tokenN}`, refreshToken: "refresh-other", expiresAt: Date.now() + 900_000 };
      return fn();
    } };
    const c = api.client({ tokenStore: store });
    await c.account.getMe();
    expect(api.count("POST", "/auth/login")).toBe(0);
  });
});

describe("keepUnknownFields", () => {
  it("keeps unknown fields but always removes the deny-list and reduces vcon", async () => {
    const api = new FakeApi();
    api.role = "frontline_user";
    const callId = id();
    api.on("GET", "/calls/{c}", () => ({
      status: 200,
      body: { data: { id: callId, new_field: "kept", analysis: { unexpected_field: 1, nested: [{ ok: 1 }] }, unexpected_ref: "x", vcon: { unexpected_id: "x", recording_url: "https://r.example.com/a.wav" } } },
    }));
    const loc = id();
    const cid = api.addConnector(loc);
    api.connectors.get(cid).config.secret_ref = "secret-value";
    api.connectors.get(cid).new_field = "kept";
    const c = api.client({ keepUnknownFields: true });
    const call: any = await c.calls.getCall(callId);
    expect(call.data).not.toHaveProperty("new_field"); // conversation data is always projected
    expect(JSON.stringify(call)).not.toMatch(/unexpected_field|_ref|unexpected_id/);
    expect(call.data.vcon).toEqual({ recording_url: "https://r.example.com/a.wav" });
    const conn: any = await c.connectors.getConnector(loc, cid);
    expect(JSON.stringify(conn)).not.toMatch(/secret-value/);
    expect(conn.data.new_field).toBe("kept"); // lifecycle reads keep new fields
    const me: any = await c.whoami();
    expect(me).not.toHaveProperty("unexpected_ref"); // /me is always projected
    const plain: any = await api.client().calls.getCall(callId);
    expect(plain.data).not.toHaveProperty("new_field");
  });
});

describe("filters", () => {
  it("dueOn sends the local calendar date", async () => {
    const api = new FakeApi();
    api.role = "frontline_user";
    api.on("GET", "/tasks", () => ({ status: 200, body: { data: [], pagination: { has_more: false } } }));
    const c = api.client();
    await c.listTasks({ dueOn: new Date(2026, 10, 2, 23, 30) });
    expect(api.calls.filter((x) => x.path === "/tasks").at(-1)!.query.due_on).toBe("2026-11-02");
  });
});

describe("FileTokenStore", () => {
  it("stores tokens with mode 0600, and the lock serialises callers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ic-tokens-"));
    try {
      const path = join(dir, "t.json");
      const a = new FileTokenStore(path, { retryMs: 5 });
      const b = new FileTokenStore(path, { retryMs: 5 });
      expect(await a.get()).toBeNull();
      await a.set({ accessToken: "A", refreshToken: "R", expiresAt: 1 });
      expect(await b.get()).toEqual({ accessToken: "A", refreshToken: "R", expiresAt: 1 });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const order: string[] = [];
      const slow = (name: string) => async () => {
        order.push(`${name}:in`);
        await new Promise((r) => setTimeout(r, 30));
        order.push(`${name}:out`);
      };
      await Promise.all([a.withLock(slow("a")), b.withLock(slow("b"))]);
      expect(order[1]).toBe(`${order[0]!.split(":")[0]}:out`);
      await a.set(null);
      expect(await a.get()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
