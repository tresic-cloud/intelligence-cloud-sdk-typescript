// Runs the scenarios of fake_behaviour_vectors.json (shared with the Python and PHP SDKs) against the testing
// module. The format is documented in the reference interpreter that ships with the vectors; this is the same
// interpreter for TypeScript. A scenario is never edited here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as sdk from "../../src/index.js";
import { ConnectorSpec, MemoryTokenStore } from "../../src/index.js";
import { FakeAPI } from "../../src/testing/index.js";

type Json = Record<string, any>;
const scenarios: Json[] = JSON.parse(readFileSync(new URL("./fixtures/fake_behaviour_vectors.json", import.meta.url), "utf8"));
const BASE = "https://app.intelligence.cloud/api/v1";

const camel = (k: string): string => k.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
const camelKeys = (v: any): any =>
  Array.isArray(v) ? v.map(camelKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [camel(k), camelKeys(x)])) : v;

function fill(value: any, ctx: Record<string, string>): any {
  if (typeof value === "string") return value.replace(/\{([a-z_]+(?::[^}]+)?)\}/g, (m, k: string) => ctx[k] ?? m);
  if (Array.isArray(value)) return value.map((v) => fill(v, ctx));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)]));
  return value;
}

async function callNamed(client: sdk.Client, name: string, args: Json): Promise<any> {
  switch (name) {
    case "login": // the client signs in on first use: a first request makes it do so (no request is sent if sign-in fails)
    case "account.get_me":
      return client.account.getMe();
    case "conversations.calls":
      return client.conversations.calls();
    case "groups.create_user_group":
      return client.groups.createUserGroup(args.location_id, args.body);
    case "connectors.create_connector":
      return client.connectors.createConnector(args.location_id, args.body, { wait: !!args.wait });
    case "accounts.add_team": {
      const cn = args.connector;
      return client.accounts.addTeam(args.company_id, camelKeys(args.team), new ConnectorSpec(cn.type, cn.config, { timeout: cn.timeout ?? 600 }));
    }
  }
  throw new Error(`unknown call ${name}`);
}

async function run(scenario: Json): Promise<Json> {
  const setup = scenario.setup ?? {};
  const api = new FakeAPI({ strict: setup.strict ?? true, connectorOutcome: setup.connector_outcome ?? "active" });
  const ctx: Record<string, string> = {};
  const seed: string = setup.seed ?? "none";
  if (seed.startsWith("customer")) {
    const s = await api.seedCustomer();
    ctx.company_id = s.companyId;
    ctx.location_id = s.customer.teams[0]!.locationId;
    for (const p of s.people) ctx["email:" + p.email.split("@")[0]] = p.email;
    if (seed.endsWith("+calls")) api.seedCalls(2, { locationId: ctx.location_id });
  }
  const clients: Record<string, sdk.Client> = {};
  const stores: Record<string, MemoryTokenStore> = {};
  for (const [key, spec] of Object.entries<Json>(setup.clients ?? { a: { role: "user" } })) {
    stores[key] = new MemoryTokenStore();
    clients[key] = api.client({ role: spec.role ?? "user", asUser: fill(spec.as_user, ctx) ?? undefined, maxRetries: spec.max_retries ?? 3, tokenStore: stores[key] });
  }
  const observed: Json = { steps: [] };
  for (const step of scenario.steps as Json[]) {
    if ("knob" in step) {
      if (step.knob === "copy_tokens") await stores[step.to]!.set((await stores[step.from]!.get())!);
      else if (step.knob === "connector_outcome") api.connectorOutcome = step.args.value;
      else {
        const args = camelKeys(fill(step.args ?? {}, ctx));
        (api as any)[camel(step.knob)](...(step.knob === "expire_access_tokens" || step.knob === "network_down" ? [] : [args]));
      }
      continue;
    }
    const args = fill(step.args ?? {}, ctx);
    if (step.call === "raw") {
      const token = api._issue("reseller_admin", "raw.caller@example.com").access_token;
      const qs = args.query ? "?" + new URLSearchParams(args.query) : "";
      const r = await api.fetch(BASE + args.path + qs, { method: args.method, headers: { Authorization: `Bearer ${token}` }, body: args.body === undefined || args.body === null ? undefined : JSON.stringify(args.body) });
      await r.text();
      observed.steps.push({ status: r.status });
      continue;
    }
    try {
      const result = await callNamed(clients[step.client ?? "a"]!, step.call, args);
      const out: Json = { ok: true };
      if (result && typeof result === "object" && !Array.isArray(result) && "connectorStatus" in result) out.connector_status = result.connectorStatus;
      if (Array.isArray(result)) out.count = result.length;
      observed.steps.push(out);
    } catch (exc: any) {
      if (!(exc instanceof sdk.IntelligenceCloudError)) throw exc;
      const e = exc as any;
      const out: Json = { error: exc.constructor.name, request_sent: e.requestSent ?? null, status: e.status ?? null };
      if (exc instanceof sdk.AccountError) out.cause = (exc.cause as any)?.constructor?.name;
      observed.steps.push(out);
    }
  }
  observed.requests = api.requests.length;
  observed.auth_log = api.authLog.map(([k]) => k);
  observed.counts = ((scenario.expect ?? {}).counts ?? []).map((c: Json) => ({ method: c.method, path: c.path, count: api.count(c.method, fill(c.path, ctx)) }));
  return observed;
}

describe("fake_behaviour_vectors.json", () => {
  it("has the 21 scenarios of version 4", () => expect(scenarios.length).toBe(21));
  it.each(scenarios.map((s) => [s.name, s] as const))("%s", async (_name, scenario) => {
    const got = await run(scenario);
    const callSteps = (scenario.steps as Json[]).filter((s) => "call" in s);
    callSteps.forEach((step, i) => {
      for (const [k, v] of Object.entries(step.expect ?? {})) expect(got.steps[i][k], `step ${i} (${step.call}) ${k}`).toEqual(v);
    });
    const exp = scenario.expect ?? {};
    if ("requests" in exp) expect(got.requests, "requests").toBe(exp.requests);
    if ("auth_log" in exp) expect(got.auth_log, "auth_log").toEqual(exp.auth_log);
    (exp.counts ?? []).forEach((want: Json, i: number) => expect(got.counts[i].count, `${want.method} ${want.path}`).toBe(want.count));
  });
});
