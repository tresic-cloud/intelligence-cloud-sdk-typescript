// The testing module's failure kinds produce the error shapes Node's fetch gives, and the client reads them as
// the documented meaning says: "connect" never left; the others may have.
import net from "node:net";
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { classifyFetchFailure } from "../../src/core.js";
import { FakeAPI } from "../../src/testing/index.js";

async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function realFailure(host: string): Promise<unknown> {
  const port = await closedPort();
  return fetch(`http://${host}:${port}/`).then(() => null, (e) => e);
}

describe("a real refused connection", () => {
  it.each(["127.0.0.1", "localhost"])("%s: ECONNREFUSED is classified as never sent", async (host) => {
    const err = await realFailure(host);
    expect(err).toBeInstanceOf(TypeError);
    expect(classifyFetchFailure(err).sent).toBe(false);
  });

  it("the client raises NetworkError with requestSent false (localhost, the AggregateError form)", async () => {
    const port = await closedPort();
    const client = new sdk.Client({ email: "a@example.com", password: "pw", baseUrl: `http://localhost:${port}/api/v1`, maxRetries: 0 } as never);
    const e = await client.conversations.calls().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(sdk.NetworkError);
    expect((e as sdk.NetworkError).requestSent).toBe(false);
  });
});

describe("failNext network kinds", () => {
  it("connect has the shape of a real refused connection and is classified as never sent", async () => {
    const api = new FakeAPI({ role: "user" });
    api.failNext({ network: "connect" });
    const err: any = await api.fetch("https://api.example.com/api/v1/me").catch((x: unknown) => x);
    const real: any = await realFailure("127.0.0.1");
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toBe(real.message);
    expect(err.cause.code).toBe(real.cause.code);
    expect(err.cause.syscall).toBe("connect");
    expect(typeof err.cause.errno).toBe("number");
    expect(classifyFetchFailure(err).sent).toBe(false);
  });

  it("requestSent per kind", async () => {
    const want: Record<string, [string, boolean]> = {
      connect: ["transport", false],
      read_timeout: ["timeout", true],
      write_timeout: ["transport", true],
      reset: ["transport", true],
    };
    for (const [kind, [errKind, sent]] of Object.entries(want)) {
      const api = new FakeAPI({ role: "user" });
      const me = api.client({ maxRetries: 0 } as never);
      await me.conversations.calls();
      api.failNext({ network: kind as never, path: "/calls" });
      const e: any = await me.conversations.calls().catch((x: unknown) => x);
      expect(e, kind).toBeInstanceOf(sdk.NetworkError);
      expect([e.kind, e.requestSent], kind).toEqual([errKind, sent]);
    }
    const api = new FakeAPI({ role: "user" });
    const me = api.client();
    await me.conversations.calls();
    api.failNext({ network: "undecodable", path: "/calls" });
    const e: any = await me.conversations.calls().catch((x: unknown) => x);
    expect([e.kind, e.requestSent]).toEqual(["decoding", true]);
  });

  it("the raised error of a connect failure says requestSent false", async () => {
    const api = new FakeAPI({ role: "user" });
    const me = api.client({ maxRetries: 0 } as never);
    await me.conversations.calls();
    api.failNext({ network: "connect", path: "/calls" });
    const e: any = await me.conversations.calls().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(sdk.NetworkError);
    expect(e.requestSent).toBe(false);
  });

  it("sign-in is retried after a connect failure", async () => {
    const api = new FakeAPI({ role: "user" });
    api.seedCalls(1);
    api.failNext({ network: "connect", path: "/auth/login" });
    expect((await api.client().conversations.calls()).length).toBe(1);
    expect(api.authLog.map(([k]) => k)).toEqual(["login", "login"]); // every attempt is logged
  });

  it("after a connect failure on renewal the refresh token is sent again", async () => {
    const api = new FakeAPI({ role: "user" });
    api.seedCalls(1);
    const me = api.client();
    await me.conversations.calls();
    api.expireAccessTokens();
    api.failNext({ network: "connect", path: "/auth/refresh" });
    expect((await me.conversations.calls()).length).toBe(1);
    expect(api.authLog.map(([k]) => k)).toEqual(["login", "refresh", "refresh"]);
  });
});
