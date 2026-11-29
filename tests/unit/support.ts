// Shared fixtures for the account-layer and conversation-layer tests.
import { expect } from "vitest";
import { ConnectorSpec, type CustomerSpec, type PersonSpec, type TeamSpec } from "../../src/index.js";
import { FakeApi } from "./fake.js";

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

export function rule(api: FakeApi, lid: string, name: string): any {
  return [...api.rules.values()].find((r) => r.location_id === lid && r.name === name);
}

/** Monitor-all off everywhere, no alert email on for anyone, no rules at Management. */
export function invariants(api: FakeApi): void {
  expect([...api.ihConfig.values()].some(Boolean)).toBe(false);
  expect([...api.emailPrefs.values()].every((p) => p.masterEnabled === false)).toBe(true);
  const mgmt = [...api.locations.values()].filter((l) => l.location_name.endsWith(" - Management")).map((l) => l.id);
  expect([...api.rules.values()].filter((r) => mgmt.includes(r.location_id))).toEqual([]);
}

/** A same-named company that is not ours. */
export function addCompany(api: FakeApi, name: string, email: string): string {
  return api.addCompany(name, { primary_admin_contact_email: email });
}

export const sorted = (xs: string[]) => [...xs].sort();
