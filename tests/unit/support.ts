// Shared fixtures for the account-layer and conversation-layer tests.
import { expect } from "vitest";
import { ConnectorSpec, type CustomerSpec, type PersonSpec, type TeamSpec } from "../../src/index.js";
import { FakeAPI, newId } from "../../src/testing/index.js";

export const COMPANY = "Riverbend Auto Group";
export const MGMT = COMPANY + " - Management";
export const TEAM: TeamSpec = { name: "Riverbend - Main", street: "1 River Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "service-providers" };
export const EAST: TeamSpec = { name: "Riverbend - East", street: "9 Lake St", city: "Springfield", state: "IL", country: "US", zipcode: "62702", vertical: "service-providers" };
export const CONN = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend.example.com", "test-key-123");
export const EAST_CONN = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend-east.example.com", "test-key-456");
export const THREAT = ["example threat one", "example threat two"];
export const UPSET = ["example upset one"];
export const ALERTS = { customerThreat: { phrases: THREAT }, upsetCustomer: { phrases: UPSET } };
export const ALERT_GROUPS = ["Customer Threats", "Upset Customers", "Low Sentiment Calls"];
export const TEAM_GROUPS = ["Customer Threats", "Upset Customers", "Low Sentiment Calls", "Insights Hub Access", "Insights Hub Weekly Reports"];

export function spec(over: Partial<CustomerSpec> = {}): CustomerSpec {
  return {
    companyName: COMPANY,
    admin: { email: "pat@example.com", firstName: "Pat", lastName: "Lee", phoneNumber: "+15555550100" },
    team: TEAM,
    connector: CONN,
    alerts: ALERTS,
    mfaOff: true,
    ssoDomain: "riverbend.example.com",
    ...over,
  };
}

export function person(n: number): PersonSpec {
  return { email: `user${n}@example.com`, firstName: "U", lastName: String(n) };
}

export function rule(api: FakeAPI, lid: string, name: string): any {
  return [...api._rules.values()].find((r) => r.location_id === lid && r.name === name);
}

/** Monitor-all off everywhere, no alert email on for anyone, no rules at Management. */
export function invariants(api: FakeAPI): void {
  expect([...api._ihConfig.values()].some(Boolean)).toBe(false);
  expect([...api._emailPrefs.values()].every((p) => p.masterEnabled === false)).toBe(true);
  const mgmt = [...api._locations.values()].filter((l) => l.location_name.endsWith(" - Management")).map((l) => l.id);
  expect([...api._rules.values()].filter((r) => mgmt.includes(r.location_id))).toEqual([]);
}

/** A same-named company that is not ours. */
export function addCompany(api: FakeAPI, name: string, email: string): string {
  const cid = newId();
  api._companies.set(cid, { id: cid, reseller_id: "00000000-0000-4000-8000-0000000000aa", company_name: name, primary_admin_contact_email: email, enabled_products: ["after-call-copilot"], is_active: true, mfa_enforced: true });
  return cid;
}

/** A location created directly in the fake's state (an old layout). */
export function addLocation(api: FakeAPI, companyId: string, name: string): string {
  const lid = newId();
  api._locations.set(lid, { id: lid, company_id: companyId, location_name: name, enabled_products: [], is_active: true, created_at: api._tick() });
  return lid;
}

export const sorted = (xs: string[]) => [...xs].sort();
