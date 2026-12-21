// The After Call automation methods are deprecated (IDB-3486): they still work, and each one warns at run
// time (a DeprecationWarning, once per method per process) naming its replacement and the route's Sunset
// date, as the Python and PHP SDKs do. The SDK's own helpers that still need the route (offboardCustomer)
// stay quiet, so the warning is only ever about the caller's own code.
import { afterEach, describe, expect, it, vi } from "vitest";

const LOC = "0193a000-0000-7000-8000-00000000000a";
const KEY = "ic_live_" + "a".repeat(40);
const HOOK = { id: "0193f2a0-0000-7000-8000-000000000001", location_id: LOC, webhook_url: "https://hooks.example.com/x", enabled: true };

type Warn = [string, { type: string; code: string }];

async function fresh() {
  vi.resetModules();
  const sdk = await import("../../src/index.js");
  const testing = await import("../../src/testing/index.js");
  const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const sent: string[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    sent.push(`${init.method ?? "GET"} ${new URL(String(input)).pathname.replace(/^\/api\/v1/, "")}`);
    const test = String(input).endsWith("/test");
    return new Response(JSON.stringify({ data: test ? { success: true, http_status: 200 } : HOOK }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = (extra: Record<string, unknown> = {}) =>
    new sdk.Client({ apiKey: testing.FAKE_API_KEY ?? KEY, fetch: fetchFn as typeof fetch, sleep: async () => {}, ...extra });
  const warnings = () => (spy.mock.calls as unknown as Warn[]).filter((w) => w[1]?.code === "IC_AFTER_CALL_WEBHOOK");
  return { sdk, testing, spy, sent, client, warnings };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the deprecated After Call methods warn at run time", () => {
  it.each([
    ["client.webhooks.getAfterCallWebhook", (c: any) => c.webhooks.getAfterCallWebhook(LOC), "client.webhooks.listLocationWebhooks", "GET"],
    ["client.webhooks.saveAfterCallWebhook", (c: any) => c.webhooks.saveAfterCallWebhook(LOC, { webhook_url: HOOK.webhook_url, enabled: true }), "client.webhooks.createLocationWebhook", "PUT"],
    ["client.webhooks.testAfterCallWebhook", (c: any) => c.webhooks.testAfterCallWebhook(LOC), "client.webhooks.testWebhook", "POST"],
    ["client.intelligence.getAfterCallWebhook", (c: any) => c.intelligence.getAfterCallWebhook(LOC), "client.webhooks.listLocationWebhooks", "GET"],
    ["client.intelligence.setAfterCallWebhook", (c: any) => c.intelligence.setAfterCallWebhook(LOC, HOOK.webhook_url), "client.webhooks.createLocationWebhook", "PUT"],
    ["client.intelligence.testAfterCallWebhook", (c: any) => c.intelligence.testAfterCallWebhook(LOC), "client.webhooks.testWebhook", "POST"],
    ["client.getAfterCallWebhook", (c: any) => c.getAfterCallWebhook(LOC), "client.webhooks.listLocationWebhooks", "GET"],
    ["client.setAfterCallWebhook", (c: any) => c.setAfterCallWebhook(LOC, HOOK.webhook_url), "client.webhooks.createLocationWebhook", "PUT"],
    ["client.testAfterCallWebhook", (c: any) => c.testAfterCallWebhook(LOC), "client.webhooks.testWebhook", "POST"],
  ])("%s still works and warns once", async (name, run, replacement, method) => {
    const { sent, client, warnings } = await fresh();
    const c = client();
    await run(c);
    await run(c);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(new RegExp(`^${method} /locations/${LOC}/after-call/automation`));
    const w = warnings();
    expect(w).toHaveLength(1); // once per method per process, and never a second warning for the route underneath
    expect(w[0]![0]).toContain(`${name} is deprecated`);
    expect(w[0]![0]).toContain(replacement);
    expect(w[0]![0]).toContain("5 April 2027");
    expect(w[0]![1]).toEqual({ type: "DeprecationWarning", code: "IC_AFTER_CALL_WEBHOOK" });
  });

  it("each deprecated method warns for itself", async () => {
    const { client, warnings } = await fresh();
    const c = client();
    await c.webhooks.getAfterCallWebhook(LOC);
    await c.intelligence.getAfterCallWebhook(LOC);
    expect(warnings().map((w) => w[0].split(" ")[0])).toEqual(["client.webhooks.getAfterCallWebhook", "client.intelligence.getAfterCallWebhook"]);
  });

  it("the new methods and the First Alert helpers do not warn", async () => {
    const { client, warnings } = await fresh();
    const c = client();
    await c.webhooks.getWebhook(HOOK.id);
    await c.intelligence.getFirstAlertWebhook(LOC).catch(() => undefined);
    expect(warnings()).toHaveLength(0);
  });

  it("a client made with quietDeprecations does not warn", async () => {
    const { client, warnings, sent } = await fresh();
    const c = client({ quietDeprecations: true });
    await c.webhooks.getAfterCallWebhook(LOC);
    await c.intelligence.getAfterCallWebhook(LOC);
    expect(sent).toHaveLength(2);
    expect(warnings()).toHaveLength(0);
  });

  it("offboardCustomer pauses the webhook through the old route without warning about the caller's code", async () => {
    vi.resetModules();
    const testing = await import("../../src/testing/index.js");
    const { spec } = await import("./support.js");
    const api = new testing.FakeAPI();
    const c = api.client({ apiKey: testing.FAKE_API_KEY });
    const cust = await c.accounts.createCustomer(spec({ mfaOff: false }));
    const loc = cust.teams[0]!.locationId;
    api._afterCallHooks.set(loc, { location_id: loc, webhook_url: "https://hooks.example.com/ic/" + "x".repeat(32), enabled: true });
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const out = await c.accounts.offboardCustomer(cust);
    expect(out.webhooksPaused).toEqual([loc]);
    expect(api._afterCallHooks.get(loc).enabled).toBe(false);
    expect((spy.mock.calls as unknown as Warn[]).filter((w) => w[1]?.code === "IC_AFTER_CALL_WEBHOOK")).toHaveLength(0);
  });
});
