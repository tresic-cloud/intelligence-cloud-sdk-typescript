// A person's day: today's call briefs, open tasks and alerts. Use the person's own API key.
//   IC_USER_API_KEY=... node examples/node/my-day.mjs
// Without IC_USER_API_KEY it signs in with IC_USER_EMAIL and IC_USER_PASSWORD (deprecated; retired 31 March 2027).
// Caller numbers are masked to their last four digits and a brief prints only its id and time.
// Nothing is logged beyond ids, counts and times; keep summaries, names and numbers out of your own logs too.
import { Client, WrongLoginError } from "../../dist/index.js";

const userAgent = "my-day/1.0";
const me = process.env.IC_USER_API_KEY
  ? new Client({ apiKey: process.env.IC_USER_API_KEY, userAgent })
  : new Client({ email: process.env.IC_USER_EMAIL, password: process.env.IC_USER_PASSWORD, userAgent });

try {
  const teams = await me.conversations.teams();
  console.log(`Signed in with ${teams.length} team(s).`);

  const calls = await me.conversations.calls(); // today, newest first
  console.log(`Calls today: ${calls.length}`);
  for (const brief of calls.slice(0, 5)) console.log(String(brief)); // CallBrief(id='…', when='…')

  const tasks = await me.conversations.openTasks();
  console.log(`Open tasks: ${tasks.length}`);

  const alerts = await me.conversations.alerts();
  console.log(`Alerts today: ${alerts.length}`);
  for (const a of alerts.slice(0, 5)) {
    const ref = me.conversations.reference(a); // the id and the app page, to pass on instead of content
    console.log(ref.kind, ref.id);
  }
} catch (err) {
  if (err instanceof WrongLoginError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
