// The conversation layer against the in-memory fake API.
import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import {
  Client,
  InvalidRequestError,
  MAX_EVENT_BYTES,
  PayloadTooLargeError,
  WebhookPayloadError,
  WrongLoginError,
  maskNumber,
  parseFirstAlertEvent,
} from "../../src/index.js";
import { FakeAPI, newId as id } from "../../src/testing/index.js";

const LOC = "0193b6c2-6b29-7a51-b0e4-1c8f3d5e7a02";
const MGMT = "0193b6c2-6b29-7a51-b0e4-1c8f3d5e7a03";
const CALL = "0193b6d0-1e2f-7a3b-8c4d-5e6f7a8b9c01";
const ALERT = "0193b6e1-1e2f-7a3b-8c4d-5e6f7a8b9c02";
const SUMMARY = "Caller asked about a billing question.";

function callRow(i = 0, kw: Record<string, unknown> = {}) {
  return {
    id: i === 0 ? CALL : id(), call_date: "2026-11-02T16:41:07Z", call_type: "inbound", status: "completed", duration: 284,
    caller_name: "Morgan Diaz", caller_number: "+15555550142", callee_name: "Jordan Reyes", callee_number: "2102",
    location_id: LOC, summary: SUMMARY, sentiment: "negative", sentiment_score: -46, task_count: 1, ...kw,
  };
}

let api: FakeAPI;

beforeEach(() => {
  api = new FakeAPI({ role: "user" });
  api._meExtra = { email: "jordan.reyes@example.com", first_name: "Jordan", last_name: "Reyes", company_id: id(), location_ids: [LOC] };
  api._visibleLocations = [
    { id: LOC, location_name: "Riverbend - Main" },
    { id: MGMT, location_name: "Riverbend Auto Group - Management" },
  ];
  api._callRows = [callRow()];
  api._callDetails.set(CALL, {
    ...callRow(),
    analysis: { summary: { text: SUMMARY, key_points: ["Billed twice"], action_items: ["Refund"] }, sentiment: { overall: "negative" }, topics: [{ name: "Billing" }] },
    tasks: [{ id: id(), title: "Call back", status: "pending", due_date: "2026-11-03" }],
    vcon: { recording_url: "https://media.example.com/rec?sig=SECRET", recording_url_expires_at: "2026-11-02T18:41:07Z" },
  });
  api._alertRows = [
    {
      id: ALERT, call_id: CALL, call_date: "2026-11-02T16:41:07Z", caller_name: "Morgan Diaz", caller_number: "+15555550142",
      callee_name: "Jordan Reyes", callee_number: "2102", summary: SUMMARY, sentiment: "negative", sentiment_score: -46,
      keywords: ["Upset Customer"], topics: [],
    },
  ];
  api._taskRows = [
    { id: id(), title: "Call back", status: "pending", due_date: "2026-11-03", call_id: CALL },
    { id: id(), title: "Done", status: "done", call_id: CALL },
  ];
  api._insights = {
    stats: { total_calls: 10, answered_calls: 8, unanswered_calls: 2 },
    topic_call_volumes: [{ name: "Billing", slug: "billing", call_count: 4 }],
    trending_topics: [
      { name: "Billing", slug: "billing", call_count: 4, percentage_change: 50, previous_call_count: 2, trend_data: [] },
      { name: "Hours", slug: "hours", call_count: 1, percentage_change: -20 },
    ],
  };
});

/** Requests other than sign-in and the role check. */
const dataRequests = () => api.requests.filter((x) => !x.path.startsWith("/auth/") && x.path !== "/me").map((x) => x.path);

describe("conversation layer", () => {
  it("masks caller numbers by default", async () => {
    const b = (await api.client().conversations.calls())[0]!;
    expect(b.callerNumber).toBe("***0142");
    expect(b.calleeNumber).toBe("2102");
    const full = (await api.client({ maskNumbers: false }).conversations.calls())[0]!;
    expect(full.callerNumber).toBe("+15555550142");
    expect(maskNumber("+1 (555) 555-0199")).toBe("***0199");
    expect(maskNumber(null)).toBeNull();
  });

  it("a brief prints only its id and time", async () => {
    const c = api.client();
    const b = await c.conversations.brief(CALL);
    expect(String(b)).toBe(`CallBrief(id='${CALL}', when='2026-11-02T16:41:07Z')`);
    expect(inspect(b)).toBe(String(b));
    const a = (await c.conversations.alert(ALERT))!;
    expect(String(a)).toBe(`AlertBrief(id='${ALERT}', when='2026-11-02T16:41:07Z')`);
    expect(inspect(a)).toBe(String(a));
    for (const text of [String(b), inspect(b), `${b}`, inspect(a), inspect(await c.conversations.calls())]) {
      expect(text).not.toContain(SUMMARY);
      expect(text).not.toContain("5555550142");
      expect(text).not.toContain("Morgan");
    }
  });

  it("brief fields", async () => {
    const b = await api.client().conversations.brief(CALL);
    expect(b.when).toEqual(new Date(Date.UTC(2026, 10, 2, 16, 41, 7)));
    expect([b.direction, b.durationSeconds, b.callerName, b.calleeNumber]).toEqual(["inbound", 284, "Morgan Diaz", "2102"]);
    expect(b.summary).toBe(SUMMARY);
    expect(b.keyPoints).toEqual(["Billed twice"]);
    expect(b.topics).toEqual(["Billing"]);
    expect(b.tasks.map((t) => t.title)).toEqual(["Call back"]);
    expect(b.tasks[0]!.callId).toBe(CALL);
    expect([b.sentiment, b.sentimentScore]).toEqual(["negative", -46]);
    expect(b.alerts).toEqual(["Upset Customer"]);
  });

  it("enforces limits before any request", async () => {
    const conv = api.client().conversations;
    const now = new Date();
    const ago = (days: number, extraSeconds = 0) => new Date(now.getTime() - days * 86_400_000 - extraSeconds * 1000);
    const cases: (() => Promise<unknown>)[] = [
      () => conv.calls({ limit: 201 }),
      () => conv.calls({ limit: 0 }),
      () => conv.calls({ since: ago(32) }),
      () => conv.calls({ since: ago(1), until: ago(2) }),
      () => conv.calls({ day: "2026-11-02", since: now }),
      () => conv.calls({ since: "2026-11-01T00:00:00" }), // no time zone
      () => conv.calls({ since: "2026-11-01" }), // date only
      () => conv.calls({ number: "5555550142", search: "billing" }),
      () => conv.alerts({ limit: 500 }),
      () => conv.alerts({ since: ago(40) }),
      () => conv.alerts({ status: "open" }),
      () => conv.callerHistory("5555550142", { limit: 51 }),
      () => conv.teamView(LOC, { since: ago(31, 1) }),
      () => conv.topics({ since: ago(60) }),
    ];
    for (const run of cases) await expect(run()).rejects.toBeInstanceOf(InvalidRequestError);
    expect(dataRequests()).toEqual([]);
    expect((await conv.calls({ since: ago(31), until: now })).length).toBeGreaterThan(0); // 31 days is allowed
  });

  it("follows pages up to the limit", async () => {
    api._callRows = Array.from({ length: 260 }, (_, i) => callRow(i));
    const conv = api.client().conversations;
    expect((await conv.calls({ limit: 150 })).length).toBe(150);
    expect(api.count("GET", "/calls")).toBe(2);
    expect((await conv.calls({ limit: 200 })).length).toBe(200);
  });

  it("day window", async () => {
    await api.client().conversations.calls({ day: "2026-11-02", team: LOC });
    const last = api.requests.at(-1)!;
    expect(last.path).toBe("/calls");
    expect(last.query.location_id).toBe(LOC);
    const span = Date.parse(last.query.date_to!) - Date.parse(last.query.date_from!);
    expect(span).toBeGreaterThanOrEqual(24 * 3600_000 - 1000 - 3600_000);
    expect(span).toBeLessThanOrEqual(25 * 3600_000 - 1000);
  });

  it("an administrator login gets WrongLoginError", async () => {
    api._role = "reseller_admin";
    const conv = api.client().conversations;
    const fns: (() => Promise<unknown>)[] = [
      () => conv.calls(), () => conv.me(), () => conv.teams(), () => conv.openTasks(), () => conv.alerts(),
      () => conv.brief(CALL), () => conv.transcript(CALL), () => conv.callerHistory("5555550142"),
      () => conv.teamView(LOC), () => conv.topics(), () => conv.recordingLink(CALL), () => conv.alert(ALERT),
    ];
    for (const fn of fns) {
      const e: any = await fn().catch((x) => x);
      expect(e).toBeInstanceOf(WrongLoginError);
      expect(String(e.message)).toContain("user login");
    }
    expect(dataRequests()).toEqual([]);
  });

  it("me and teams", async () => {
    const me = await api.client().conversations.me();
    expect([me.email, me.name, me.lines]).toEqual(["jordan.reyes@example.com", "Jordan Reyes", null]);
    expect(me.teams.map((t) => [t.name, t.kind])).toEqual([["Riverbend - Main", "team"], ["Riverbend Auto Group - Management", "management"]]);
  });

  it("transcript, recording link, history, tasks, alerts", async () => {
    const conv = api.client().conversations;
    expect((await conv.transcript(CALL))[0]!.speaker).toBe("Speaker 1");
    const link = (await conv.recordingLink(CALL))!;
    expect(link.url!.startsWith("https://media.example.com/")).toBe(true);
    for (const text of [String(link), inspect(link), JSON.stringify(link)]) expect(text).not.toContain("SECRET");
    expect((await conv.callerHistory("5555550142")).map((b) => b.id)).toEqual([CALL]);
    const tasks = await conv.openTasks({ team: "Riverbend - Main" });
    expect(tasks.map((t) => t.title)).toEqual(["Call back"]);
    expect(tasks[0]!.callId).toBe(CALL);
    const alerts = await conv.alerts({ since: new Date(Date.UTC(2026, 10, 1)), until: new Date(Date.UTC(2026, 10, 20)) });
    expect(alerts[0]!.alerts).toEqual(["Upset Customer"]);
    expect(alerts[0]!.callerNumber).toBe("***0142");
    expect(alerts[0]!.holder).toBeNull();
    const one = (await conv.alert(ALERT))!;
    expect(one.call!.id).toBe(CALL);
    expect(one.call!.keyPoints).toEqual(["Billed twice"]);
    expect(await conv.alert(id())).toBeNull();
  });

  it("team view and topics", async () => {
    const conv = api.client().conversations;
    const view = await conv.teamView(LOC, { day: "2026-11-02" });
    expect(view.counts.totalCalls).toBe(1);
    expect(view.briefs.map((b) => b.id)).toEqual([CALL]);
    expect(view.alerts.length).toBe(1);
    expect(view.openTasks.map((t) => t.title)).toEqual(["Call back"]);
    const topics = await conv.topics();
    expect(topics.calls).toEqual({ total: 10, answered: 8, unanswered: 2 });
    expect(topics.rising.map((t) => t.slug)).toEqual(["billing"]);
    expect(topics.rising[0]).not.toHaveProperty("trendData");
    expect(topics.rising[0]).not.toHaveProperty("trend_data");
  });

  it("reference carries the id and its page", async () => {
    const conv = api.client().conversations;
    const ref = conv.reference(await conv.brief(CALL));
    expect([ref.kind, ref.id]).toEqual(["call", CALL]);
    expect(ref.link).toBe(`https://app.intelligence.cloud/after-call-copilot/calls/${CALL}`);
    expect(conv.reference((await conv.alert(ALERT))!).kind).toBe("alert");
    expect(conv.reference(CALL).id).toBe(CALL);
  });
});

// ---------------------------------------------------------------------- First Alert event

describe("First Alert event", () => {
  it("parses the published shapes", () => {
    const flat = { alert_id: ALERT.toUpperCase(), rule_name: "Customer Threat", location_id: LOC, call_id: CALL, timestamp: "2026-11-02T16:46:12Z" };
    const ev = parseFirstAlertEvent(JSON.stringify(flat));
    expect([ev.alertId, ev.rule, ev.locationId, ev.callId]).toEqual([ALERT.toUpperCase(), "Customer Threat", LOC, CALL]); // kept as sent
    expect(ev.timestamp).toEqual(new Date(Date.UTC(2026, 10, 2, 16, 46, 12)));
    expect(String(ev)).toBe(`FirstAlertEvent(alertId='${ALERT.toUpperCase()}', timestamp='2026-11-02T16:46:12Z')`);
    expect(ev.raw).toEqual(flat); // the whole payload, as received
    const nested = {
      alert: { id: ALERT }, rule: { name: "Upset Customer" }, location: { id: LOC },
      call: { id: CALL, caller_number: "+15555550142" }, fired_at: "2026-11-02T16:46:12Z",
    };
    const ev2 = new Client({ email: "x@example.com", password: "pw" }).conversations.parseFirstAlertEvent(new TextEncoder().encode(JSON.stringify(nested)));
    expect([ev2.alertId, ev2.rule, ev2.callId]).toEqual([ALERT, "Upset Customer", CALL]);
    expect(String(ev2)).not.toContain("5555550142");
    expect(inspect(ev2)).not.toContain("5555550142");
    expect(JSON.stringify(ev2)).not.toContain("5555550142");
    expect(parseFirstAlertEvent({ id: ALERT }).rule).toBeNull();
    // the payload is not final: any id of letters, digits, - and _ is accepted
    expect(parseFirstAlertEvent('{"alert_id": "fa-12345"}').alertId).toBe("fa-12345");
  });

  it("refuses bad bodies", () => {
    for (const bad of ["not json", "[1]", '{"alert_id": ""}', '{"alert_id": 5}', "{}"]) {
      expect(() => parseFirstAlertEvent(bad)).toThrow(WebhookPayloadError);
    }
    expect(() => parseFirstAlertEvent(`{"alert_id": "${ALERT}", "pad": "${"x".repeat(MAX_EVENT_BYTES)}"}`)).toThrow(PayloadTooLargeError);
  });
});
