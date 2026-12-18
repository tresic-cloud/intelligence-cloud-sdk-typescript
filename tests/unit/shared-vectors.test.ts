// The cross-language rules: vector files shared with the Python and PHP SDKs (tests/unit/fixtures/*.json,
// copied unchanged). Every entry is asserted; an expected value is never edited to make this pass.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InvalidRequestError, WebhookPayloadError, isUnknownEvent, parseAfterCallEvent } from "../../src/index.js";
import { parseRetryAfter } from "../../src/core.js";
import { canonicalJson, deliveryKey, parseIJson } from "../../src/webhooks.js";
import { FakeAPI } from "../../src/testing/index.js";
import { pathArg } from "../../src/util.js";
import { jsonResponse, makeClient } from "./mock-fetch.js";

const fixtures = new URL("./fixtures/", import.meta.url);
const load = (name: string): any[] => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const BASE = "https://app.intelligence.cloud/api/v1";

describe("delivery_key_vectors.json", () => {
  const vectors = load("delivery_key_vectors.json");
  it.each(vectors.map((v) => [v.name, v]))("%s", async (_name, v) => {
    for (const raw of [v.raw as string, new TextEncoder().encode(v.raw)]) {
      if (v.error) await expect(deliveryKey(raw)).rejects.toBeInstanceOf(WebhookPayloadError);
      else expect(await deliveryKey(raw)).toBe(v.key);
    }
  });
  it("covers the rule", async () => {
    expect(vectors.length).toBeGreaterThanOrEqual(20);
    expect(vectors.filter((v) => v.error).length).toBeGreaterThanOrEqual(4);
    const by = Object.fromEntries(vectors.map((v) => [v.name, v.key]));
    expect(by["duration 9007199254740993 (beyond 2^53)"]).toBe(by["duration 9007199254740992 (2^53): collides with the next one by rule, numbers are doubles"]);
    expect(by["unknown fields are dropped before hashing"]).toBe(by["sample event"]);
  });
});

describe("canonical_vectors.json", () => {
  it.each(load("canonical_vectors.json").map((v) => [v.name, v]))("%s", (_name, v) => {
    if (v.error) expect(() => canonicalJson(parseIJson(v.value_json))).toThrow(WebhookPayloadError);
    else expect(canonicalJson(parseIJson(v.value_json))).toBe(v.canonical);
  });
});

describe("retry_after_vectors.json", () => {
  it.each(load("retry_after_vectors.json").map((v) => [JSON.stringify(v.header), v]))("%s", (_h, v) => {
    expect(parseRetryAfter(v.header)).toBe(v.seconds);
  });
});

describe("after_call_parse_vectors.json", () => {
  it.each(load("after_call_parse_vectors.json").map((v) => [v.name, v]))("%s", (_name, v) => {
    if (v.result === "refused") {
      expect(() => parseAfterCallEvent(v.raw)).toThrow(WebhookPayloadError);
    } else {
      const ev = parseAfterCallEvent(v.raw);
      expect(isUnknownEvent(ev)).toBe(v.result === "unknown");
    }
  });
});

describe("fake_strictness_vectors.json", () => {
  it.each(load("fake_strictness_vectors.json").map((v) => [v.name, v]))("%s", async (_name, v) => {
    const api = new FakeAPI();
    const seeded = await api.seedCustomer({ people: false });
    const token = api._issue("reseller_admin", "admin.vectors@example.com").access_token;
    const path = (v.path as string).replace("{company_id}", seeded.companyId).replace("{location_id}", seeded.customer.teams[0]!.locationId);
    const qs = v.query ? "?" + new URLSearchParams(v.query as Record<string, string>) : "";
    const r = await api.fetch(`${BASE}${path}${qs}`, {
      method: v.method,
      headers: { Authorization: `Bearer ${token}` },
      body: v.body === null ? undefined : JSON.stringify(v.body),
    });
    const text = await r.text();
    expect(r.status, text).toBe(v.status);
    if (r.status >= 400) expect(Object.keys(JSON.parse(text).error)).toEqual(expect.arrayContaining(["code", "message"]));
  });
});

describe("path_argument_vectors.json", () => {
  const vectors = load("path_argument_vectors.json");
  it.each(vectors.map((v) => [JSON.stringify(v.value), v]))("%s", async (_n, v) => {
    if (v.accepted) {
      expect(pathArg(v.value)).toBe(v.value);
    } else {
      expect(() => pathArg(v.value)).toThrow(InvalidRequestError);
      let sent = 0;
      const { client } = makeClient(() => { sent++; return jsonResponse(200, {}); });
      await expect(client.calls.getCall(v.value)).rejects.toBeInstanceOf(InvalidRequestError);
      await expect(client.conversations.brief(v.value)).rejects.toBeInstanceOf(InvalidRequestError);
      expect(sent).toBe(0);
    }
  });
});

describe("the copies", () => {
  it("the ten vector files are all here", () => {
    expect(readdirSync(fixtures).filter((f) => f.endsWith(".json")).sort()).toEqual([
      "after_call_parse_vectors.json", "api_key_vectors.json", "canonical_vectors.json", "delivery_key_vectors.json", "fake_behaviour_vectors.json", "fake_strictness_vectors.json",
      "line_vectors.json", "path_argument_vectors.json", "retry_after_vectors.json", "webhook_signature_vectors.json",
    ]);
  });
  it("match the reference copies when IC_SHARED_VECTORS_DIR is set", () => {
    const dir = process.env.IC_SHARED_VECTORS_DIR;
    if (!dir || !existsSync(dir)) return;
    const shared = dir.endsWith("/") ? dir : dir + "/";
    for (const f of readdirSync(fixtures).filter((x) => x.endsWith(".json"))) {
      expect(readFileSync(new URL(f, fixtures)).equals(readFileSync(shared + f)), f).toBe(true);
    }
  });
});
