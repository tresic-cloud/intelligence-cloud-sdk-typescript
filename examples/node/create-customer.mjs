// Create a customer, add a Base User and a Base Manager, then switch the alerts on. Administrator login.
//   IC_ADMIN_EMAIL=... IC_ADMIN_PASSWORD=... node examples/node/create-customer.mjs          (dry run)
//   IC_ADMIN_EMAIL=... IC_ADMIN_PASSWORD=... node examples/node/create-customer.mjs --apply  (make the changes)
// Phrase lists come from you (ask your Tresic contact): put each list, one phrase per line, in the files
// named by IC_THREAT_PHRASES_FILE and IC_UPSET_PHRASES_FILE. Without them the customer is still created,
// and the two phrase alerts are listed in customer.pending until setAlerts adds them.
// Running it again with the same input changes nothing.
import { readFileSync } from "node:fs";
import { AccountError, Client, ConnectorSpec } from "../../dist/index.js";

const phrases = (name) => {
  const path = process.env[name];
  if (!path) return null;
  const lines = readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines : null;
};

const threat = phrases("IC_THREAT_PHRASES_FILE");
const upset = phrases("IC_UPSET_PHRASES_FILE");
const spec = {
  companyId: process.env.IC_COMPANY_ID || null, // store customer.companyId after the first run
  companyName: "Riverbend Auto Group",
  admin: { email: "pat.lee@example.com", firstName: "Pat", lastName: "Lee", phoneNumber: "+15555550100" },
  team: {
    name: "Riverbend - Main", street: "1 River Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701",
    vertical: process.env.IC_VERTICAL ?? "<vertical id or key>",
  },
  connector: ConnectorSpec.netsapiens(
    process.env.IC_PBX_API_URL ?? "https://pbx.example.com/ns-api/v2",
    process.env.IC_PBX_DOMAIN ?? "riverbend.example.com",
    process.env.IC_PBX_API_KEY ?? "",
  ),
  alerts: { customerThreat: threat ? { phrases: threat } : null, upsetCustomer: upset ? { phrases: upset } : null },
  mfaOff: true,
};
const user = { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" };
const manager = { email: "dana.cho@example.com", firstName: "Dana", lastName: "Cho" };

if (!process.argv.includes("--apply")) {
  console.log(`Would create "${spec.companyName}" with team "${spec.team.name}" and "${spec.companyName} - Management", a connector on each,`);
  console.log("five groups on the team, the weekly reports group at Management, and the alerts switched off;");
  console.log(`then add Base User ${user.email} on line 2101 and Base Manager ${manager.email} (own line 2001),`);
  console.log("and switch the alerts on. Phrase lists:", threat && upset ? "loaded" : "missing (those alerts stay pending)");
  console.log("Run with --apply to make the changes.");
  process.exit(0);
}

const admin = new Client({ email: process.env.IC_ADMIN_EMAIL, password: process.env.IC_ADMIN_PASSWORD });
try {
  const customer = await admin.accounts.createCustomer(spec);
  const team = customer.teams[0];
  console.log("company", customer.companyId, "team", team.locationId, "connector", team.connectorStatus, team.connectorStateReason ?? "");
  if (customer.pending.length) console.log("pending:", customer.pending.join(", "));
  // Invitations are emailed last, once each person's lines are mapped. invite: false holds them back.
  await admin.accounts.addBaseUser(customer, user, { team, line: "2101", invite: false });
  await admin.accounts.addBaseManager(customer, manager, { teams: [team], line: "2001", invite: false });
  const result = await admin.accounts.activateAlerts(customer);
  console.log("alerts switched on:", result.switchedOn.length, "teams with no manager yet:", result.noManager.length);
  console.log("invitations sent:", (await admin.accounts.sendInvitations(customer)).length);
} catch (err) {
  if (err instanceof AccountError) {
    // Log the step, not the content. Run the script again to continue.
    console.error(`stopped at ${err.step}: ${err.cause?.name ?? "error"}`);
    process.exit(1);
  }
  throw err;
}
