# Intelligence Cloud SDK for TypeScript

`@intelligence-cloud/sdk` 0.2.0. The partner API for Node.js 20+ and Next.js server code (route handlers, server actions).

- **Customers** (administrator login): the account layer, `client.accounts`, creates and maintains a customer on Base User and Base Manager licenses, beside one method per API operation (companies, locations, users, products, connectors, First Alert rules, Insights Hub).
- **Conversations** (a user's own login): the conversation layer, `client.conversations`, gives a signed-in person their own calls, tasks and alerts; `client.intelligence` reads calls, transcripts, recording links, alerts, tasks and insights; and the After Call and First Alert webhooks.

Zero runtime dependencies (uses the global `fetch`). ESM and CommonJS builds with full types.

The API reference is at https://docs.intelligence.cloud/reference.html; the source of truth is https://docs.intelligence.cloud/openapi.yaml.

## Install

```bash
npm install @intelligence-cloud/sdk
```

The package holds only the compiled SDK and pulls in no dependencies.

Alternative, from the source download: it includes a packed build, `intelligence-cloud-sdk-0.2.0.tgz`.

```bash
unzip typescript.zip -d vendor-src          # creates vendor-src/typescript
npm install ./vendor-src/typescript/intelligence-cloud-sdk-0.2.0.tgz    # from your project
```

```ts
import { Client } from "@intelligence-cloud/sdk";        // ESM
const { Client } = require("@intelligence-cloud/sdk");   // CommonJS
```

To rebuild from source: `npm install && npm run build && npm pack` in the SDK folder (the dev tools stay in that folder). `npm run generate` regenerates the types and operation table from `openapi.yaml` (download it from https://docs.intelligence.cloud/openapi.yaml and pass its path: `node scripts/generate.mjs openapi.yaml`).

## Credentials

Today every integration signs in with the email and password of a **dedicated integration user**. Turn MFA off for that user's company (`mfa_enforced: false`). **API keys arrive in December 2026.**

Use one client per credential:

| Client | Login | For |
|---|---|---|
| Admin (`IC_ADMIN_EMAIL`, `IC_ADMIN_PASSWORD` in the examples) | a reseller admin login (`reseller_admin`) | `client.accounts`, `client.companies`, `client.users`, … |
| Data (`IC_DATA_EMAIL`, `IC_DATA_PASSWORD` in the examples) | a frontline login (`frontline_user`), a person's own or an integration user mapped to the lines you need | `client.conversations` and `client.intelligence` (calls, alerts, tasks, insights) |

Admin logins get empty lists from the conversation-data endpoints by design. The intelligence helpers check the role once and throw `FrontlineRequiredError` instead of returning nothing; `client.conversations` throws `WrongLoginError`, and `client.accounts` throws it for a user login.

```ts
const ic = new Client({
  email: process.env.IC_DATA_EMAIL!,
  password: process.env.IC_DATA_PASSWORD!,
  // baseUrl: "https://app.intelligence.cloud/api/v1",  (default; https only, plain http for localhost only)
  // timeout: 30,                                        (seconds)
  // tokenStore: new FileTokenStore("/var/lib/my-app/ic-tokens.json"),   (default: memory)
  // loginRateLimitWait: 60,                             (seconds to wait once on a sign-in 429; 0 throws at once)
  // keepUnknownFields: false,                           (true keeps fields the reference doesn't list yet)
  // maskNumbers: true,                                  (client.conversations shows caller numbers as their last four digits; false shows them in full)
  // appUrl: "https://app.intelligence.cloud",           (links on call and alert briefs; https only)
  // userAgent: "riverbend-bi-sync/1.0",
});
```

If you pass your own `fetch`, keep certificate verification on.

`keepUnknownFields: true` passes on response fields the reference doesn't list yet, so you can use a new field before you update the SDK. It applies to the customer-lifecycle (admin) reads: `/me`, sign-in and every conversation-data read (calls, transcripts, alerts, tasks, insights) always keep only the documented fields, and the one-time sign-in link is never passed on.

### How the client signs in

- It signs in on the first call and keeps the access and refresh tokens in its token store.
- It renews the access token before it expires and once after a 401. Refresh tokens are **single use**: the SDK marks the old one spent before sending it and stores the new pair before using it. Renewals are serialised, so concurrent calls share one refresh.
- Sign-in is rate limited. On a 429 at sign-in the client waits `loginRateLimitWait` seconds (60) once; set it to 0 inside a web request to fail at once.
- A rate-limited renewal (429) waits and retries the same refresh token; it never falls back to a sign-in. Any `Retry-After` over 60 seconds is not waited on: the client throws `RateLimitError` (`retryAfter` in seconds).
- An integration user with MFA on gets `MfaRequiredError`: "Integration users need MFA off for their company. API keys arrive in December 2026."
- A sign-in with an expired password throws `PasswordExpiredError`: a person must set a new password for the integration user in the app; then update your secret store.

### Several workers or serverless

Use one integration user per worker, or share one user's tokens through a store that **locks**. Without a lock, two processes can renew with the same refresh token, and the second renewal signs the user out everywhere. Never create a client per request: each one signs in.

```ts
interface TokenStore {
  get(): Tokens | null | Promise<Tokens | null>;
  set(tokens: Tokens | null): void | Promise<void>;   // { accessToken, refreshToken, expiresAt }
  withLock?<T>(fn: () => Promise<T>): Promise<T>;      // held by every process sharing the store
}
```

The client signs in and renews inside `withLock`, and re-reads the store first, so a pair another process just renewed is reused. `FileTokenStore(path)` does this for every process on one machine (a `.lock` file beside the token file, mode 0600). For several machines, implement `withLock` over your shared cache (for example a lock key with an expiry).

`client.close()` forgets the tokens. `client.logout()` **ends every session of that user**, the web app and other jobs included; the SDK never calls it on its own, and most integrations never need it.

## Quick start: conversation intelligence

```ts
import { Client } from "@intelligence-cloud/sdk";

const ic = new Client({ email: process.env.IC_DATA_EMAIL!, password: process.env.IC_DATA_PASSWORD! });
await ic.requireFrontline();

const since = new Date(Date.now() - 24 * 3600 * 1000);

// one page, with totals for the whole filter
const page = await ic.searchCalls({ dateFrom: since, sentiment: "negative" });
console.log(page.summary.total_calls, page.items.length, page.nextCursor);

// every match, following cursors 100 at a time
for await (const call of ic.iterCalls({ dateFrom: since, phone: "555-0142" })) {
  const detail = await ic.getCall(call.id!);
  const lines = await ic.getTranscript(call.id!);
}

// the recording: a signed WAV link, valid 120 minutes
const { url, expiresAt } = await ic.getRecordingUrl(callId);

// alerts for one rule, one alert with its call
const alerts = await ic.searchAlerts({ alertName: "Upset Customer", dateFrom: since });
const alert = await ic.getAlert(alertId, { withCall: true });   // null when not visible
```

The same helpers are on `ic.intelligence` (`ic.intelligence.searchCalls(…)`).

### Calls

| Method | Does |
|---|---|
| `searchCalls(filters)` | One page: `items`, `summary` (totals for all pages), `total`, `nextCursor`, `hasMore` |
| `iterCalls(filters)` | Every match, newest first (`maxItems` stops early) |
| `getCall(callId)` | Full detail: analysis, tasks, recording fields. `NotFoundError` when outside the login's view |
| `getTranscript(callId)` | Lines in order: `time`, `speaker` ("Speaker 1" … "Speaker N"), `name`, `text` |
| `getRecordingUrl(callId)` | `{ url, expiresAt }` only |

Call filters:

| Filter | Notes |
|---|---|
| `phone` | A number or extension in any format; partial digits match. Sent as the API's `search` |
| `text` | Names (typo-tolerant), summary, key points, transcript. Sent as `search`. At least 2 characters. Give `phone` **or** `text` |
| `dateFrom`, `dateTo` | `Date` or full RFC 3339 timestamp; sent as UTC. Date-only strings are refused. Default window: 00:00 UTC seven days ago until now. At most 366 days when both are given |
| `status` | `completed`, `missed`, `voicemail`, `failed`, `cancelled` |
| `sentiment` | `crisis`, `very_negative`, `negative`, `mildly_negative`, `below_neutral`, `neutral`, `positive`, `none` |
| `hasOpenTasks` | `true` only |
| `multiLeg` | `true`: more than one leg; `false`: single leg |
| `locationIds` | Up to 50 location ids |
| `companyId` | One company |
| `limit`, `cursor` | Page size 1–100 (default 10) and the next-page cursor |

**Recording links** are signed HTTPS links to the WAV audio. Fetch with a plain `GET` and no `Authorization` header; `Range` requests work. They expire 120 minutes after issue. Treat them as secrets: never log or store them; call `getRecordingUrl` again for a fresh link.

### Alerts

| Method | Does |
|---|---|
| `searchAlerts(filters)` | One page of First Alert hits; `total` counts every match |
| `iterAlerts(filters)` | Every match |
| `getAlert(alertId, { withCall })` | One alert by id (searched by id, no date window), with the call when asked; `null` when not visible |
| `getAlertsDashboard({ dateFrom, dateTo, locationIds, companyId })` | `kpis`, `top_triggered`, `recent_alerts` |

Alert filters: `alertName` (exact, case-sensitive rule name), `numbers` (up to 25; formatting is stripped to digits; substring match on caller or callee), `text` (names, numbers, summary, or an alert id), `sentiment`, `dateFrom`, `dateTo`, `locationIds`, `topic` (exact topic slug), `companyId`, `limit`, `cursor`.

Use these for look-ups. Alerts as they fire arrive on the [First Alert webhook](#receiving-the-first-alert-webhook); calls arrive on the After Call webhook. Don't poll the API for new data: read it when a person asks for something or when a webhook tells you to fetch details, and run scheduled jobs (exports, digests) at most once a day over a bounded date window.

### Tasks and insights

| Method | Filters |
|---|---|
| `listTasks(filters)` / `iterTasks` | `status` (`pending`, `in_progress`, `done`, `overdue`, `open`), `todayStart`, `callId`, `taskId`, `dueOn` (`YYYY-MM-DD` or Date), `dateFrom`, `dateTo` (creation time; no default window), `search`, `locationIds`, `companyId`, `limit`, `cursor`. `summary` counts by display status |
| `getInsightsDashboard({ start, end, trendingLimit, locationIds, companyId })` | `start` and `end` required, at most 366 days apart |
| `listTopicCalls(slug, filters)` / `iterTopicCalls` | `dateFrom`, `dateTo`, `sentiment` (`positive`, `neutral`, `negative`), `outcome` (`completed`, `missed`, `pending`), `search`, `locationIds`, `companyId`, `limit`, `cursor` |

### Webhook configuration

| Method | Credential | Does |
|---|---|---|
| `getAfterCallWebhook(locationId)` | any | The location's After Call webhook, or `null` |
| `setAfterCallWebhook(locationId, url, enabled = true)` | admin | One HTTPS URL per location. `enabled: false` pauses it (there is no delete) |
| `testAfterCallWebhook(locationId)` | admin | Sends the test event to the saved URL. Returns `{ success, http_status }` |
| `getFirstAlertWebhook(locationId)` | admin | The location alert webhook URL, or `null` |
| `setFirstAlertWebhook(locationId, url \| null)` | admin | Read → merge → write, so monitored numbers are kept |
| `testFirstAlertWebhook(locationId, url?)` | admin | Returns `{ success, http_status }` |

## Receiving the After Call webhook

Each processed call at the location is POSTed to the URL (`type: "end_of_call_summary"`). The webhook covers **every call at the location**, whatever users' number mappings say.

- Use HTTPS and a token of at least 32 random characters in the URL **path** (never a query string), one per location. Compare it in constant time (`crypto.timingSafeEqual`). Deliveries are not signed: the URL is the secret. Keep the path out of your proxy, CDN and APM logs.
- Answer 2xx within 2 seconds and do the work after responding. Redirects count as failures.
- Answer 2xx to event types you don't handle (`isUnknownEvent`) and ignore them. Answer 400 only for a body that isn't JSON, 413 for a body over 256 KB, 404 for a wrong token.
- Treat the event as a notification: read the call with `getCall(event.call.id)` before you write anything from it into another system. A 404 means drop it.
- Three attempts in all, then the delivery is dropped. Expect duplicates (retries, calls with several legs): upsert on `call.id`.

```ts
import { Deduplicator, isUnknownEvent, parseAfterCallEvent } from "@intelligence-cloud/sdk";

const dedup = new Deduplicator();             // in-memory LRU; pass { store } for a shared store (a database or cache)

const event = parseAfterCallEvent(rawBody);   // WebhookPayloadError (400) / PayloadTooLargeError (413)
if (isUnknownEvent(event)) return;            // a type you don't handle: answer 2xx
if (!event.is_test && !(await dedup.isDuplicate(event.call.id))) {
  queue.push(event.call.id);                  // read the call later with getCall(event.call.id)
}
```

`parseAfterCallEvent(body, { maxBytes })` refuses bodies over `MAX_EVENT_BYTES` (262144). `Deduplicator.isDuplicate(id)` is true for a repeat (the same name and meaning in the Python and PHP SDKs; the older `seen` still works). `examples/after-call-sample.json` is a sample event: post it to your receiver locally, e.g. `curl -X POST http://localhost:3000/api/ic-webhook/$IC_WEBHOOK_TOKEN -H 'Content-Type: application/json' -d @examples/after-call-sample.json`.

The Next.js route handler in `examples/nextjs/app/api/ic-webhook/[token]/route.ts` shows the whole receiver: path token, size cap, parse, de-duplicate, respond, then read the call with `after()`.

## Receiving the First Alert webhook

Webhooks are how your integration hears about new calls and alerts: the After Call webhook for every call, the First Alert webhook for each alert as it fires. Subscribe to them; don't poll the API for new data.

The First Alert webhook posts the alert that fired: the alert id, the rule, the location, the call and the time. Read only the alert id, answer 2xx at once, then fetch the alert and its call with a frontline integration user in every alert group:

```ts
const alertId = alertIdFrom(await request.text());   // parseFirstAlertEvent(body).alertId; see examples/nextjs/app/api/ic-alert-webhook/[token]/route.ts
if (alertId && !(await alertDedup.isDuplicate(alertId))) {  // a second Deduplicator, keyed on the alert id
  after(async () => {
    const alert = await ic.getAlert(alertId, { withCall: true });   // null when this login can't see it
    if (alert?.id && alert.call_id) await pageOnCallManager(alert.id, alert.call_id);   // ids only
  });
}
```

If your receiver was unavailable, read the window you missed once and skip alerts you have already handled. Alerts are dated by their call, so start the window 30 minutes before the receiver went down:

```ts
for await (const a of ic.iterAlerts({ dateFrom: new Date(wentDown.getTime() - 30 * 60_000), dateTo: cameBack })) {
  if (a.id && !(await alertDedup.isDuplicate(a.id))) await handleAlert(a.id);
}
```

## Account layer: `client.accounts` (admin)

A customer is one company with one or more **teams** (each a location in the API) and a **Management** location named `<Company> - Management`.

- Each team has a connector to the phone system, five groups (Customer Threats, Upset Customers, Low Sentiment Calls, Insights Hub Access, Insights Hub Weekly Reports) and three alerts, each routed to its group: Customer Threat (priority high, sentiment below -20 and its phrases), Upset Customer (medium, below -20 and its phrases) and Low Sentiment (low, below -40).
- Management has its own connector, which captures the managers' own lines, and the Insights Hub Weekly Reports group for the company-wide reports. It has no alerts.
- A **Base User** has After Call on their own line at one team. A **Base Manager** has all three products, their own line at Management, every Base User line of the teams they run, and those teams' groups.

```ts
import { Client, ConnectorSpec } from "@intelligence-cloud/sdk";

const admin = new Client({ email: process.env.IC_ADMIN_EMAIL!, password: process.env.IC_ADMIN_PASSWORD! });
const phoneSystem = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend.example.com", phoneSystemKey);

const customer = await admin.accounts.createCustomer({
  companyId: savedCompanyId,                 // null the first time; store customer.companyId and pass it on re-runs
  companyName: "Riverbend Dental",
  admin: { email: "pat.lee@example.com", firstName: "Pat", lastName: "Lee", phoneNumber: "+15555550100" },
  team: { name: "Riverbend - Main", street: "1 River Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "<vertical id or key>" },
  connector: phoneSystem,                    // used for the team and for Management
  alerts: { customerThreat: { phrases: threatPhrases }, upsetCustomer: { phrases: upsetPhrases } },
  mfaOff: true,                              // the company has an integration user
});
const team = customer.teams[0]!;

await admin.accounts.addBaseUser(customer, { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" }, { team, line: "2101" });
await admin.accounts.addBaseManager(customer, { email: "dana.cho@example.com", firstName: "Dana", lastName: "Cho" }, { teams: [team], line: "2001" });
await admin.accounts.activateAlerts(customer);   // once each team has a manager in its alert groups
```

Optional settings go in one options object as the last argument; names are the camelCase form of the field names in the other SDKs.

- **Phrase lists come from you.** The SDK holds none; ask your Tresic contact for them. A customer can be created without them: Low Sentiment and every group are created, `customer.pending` lists `"customerThreat"` and `"upsetCustomer"`, and `setAlerts` creates those alerts when the lists arrive. `AlertSetting` sets `phrases` and `sentimentBelow` (a whole number from -100 to -1); leaving one out keeps what is there.
- **Safe to re-run.** Every helper finds what exists before it writes; a second run with the same input writes nothing. A company is never adopted by its name alone: pass `companyId` from the first run. Without it, a same-named company is used only when its primary contact email is `admin.email`; otherwise `ConflictError` (`code: "company_name_conflict"`) is thrown before anything is written.
- **Stops are reported.** A helper that fails part-way throws `AccountError` with `.step`, `.result` (so far) and `.cause`. Run it again with the same input to continue; `changeLicense` and `moveUser` also recognise a person they left part-way. A connector that does not become active stops `createCustomer`, `addTeam` and `setConnector` at the end, once everything else is built: `.step` is `"connectors"` and `.cause` is `ConnectorTimeoutError` or `ConnectorError` (with `stateReason`).
- **Existing people keep their license.** `addBaseUser`, `addBaseManager` and `addIntegrationUser` refuse (`InvalidRequestError`, before any write) a person already set up with another license; use `changeLicense`.
- **Alerts start switched off.** `activateAlerts` switches them on for every team. A team does not need a manager: its alerts then show in the app only, and it is listed under `noManager` with the alert groups that have none.
- **One at a time.** The helpers for one customer run one at a time within a client (each waits for the one before it). Do not run them at the same time from several clients or processes: lists are read, merged and written back, and two writers lose each other's lines.
- **Alert email is off** for every person the helpers create, managers included. People switch it on in their own settings.
- **Insights Hub "monitor all numbers" stays off.** The helpers never switch it on and switch it off where they find it on.
- **Nothing is deleted.** Companies, locations and people are deactivated; connectors are stopped.
- **Invitations go last.** People are created without one; it is emailed once their products, groups and lines are in place (`invite: false` holds it back; `sendInvitations` sends it later).
- **Connectors.** `new ConnectorSpec(type, config, { name, timeout })` takes the phone platform as the API names it and that platform's own settings; `ConnectorSpec.netsapiens(apiUrl, domain, apiKey)` is the shortcut for the documented one. Give the key in full each time: it is sent when a connector is created or repaired and is never kept or logged. Any setting whose name contains key, secret, token, password, passwd, pwd, credential or auth is hidden at any depth from `JSON.stringify`, `console.log` / `util.inspect` and `String()`; `spec.config` is for sending: copying it out (spread, `Object.entries`) exposes its values. Setting names `__proto__`, `constructor` and `prototype` are refused. A new connector is checked every 10 seconds until it settles (`active` or `connected`); its status is recorded on the team (`connectorStatus`, `connectorStateReason`). A re-run with a corrected key repairs a connector in `error`; it never creates a second one.

| Helper | Does | Returns |
|---|---|---|
| `createCustomer(spec)` | Company with all three products, SSO domain claim (optional), first team and Management, connector on each (if given), groups, alerts (switched off), Insights Hub | `Customer` |
| `getCustomer(companyId)` | Reads the layout back; a layout it does not recognise is listed in `pending` | `Customer` |
| `addTeam(customer, team, connector, { alerts?, reactivate? })` | A further team with its connector, groups, alerts (copying the first team's phrases and levels unless `alerts` sets them) and Insights Hub | `Team` |
| `setAlerts(customer, alerts, { team? })` | Phrases and sentiment levels on one team or all; alerts keep their on or off state | rule ids changed |
| `setConnector(customer, connector, { team? })` | Attaches a phone system to the named team, or the first team and Management; refuses where an active one exists | `Team[]` |
| `addBaseUser(customer, person, { team, line, invite? })` | After Call, their line on the team's connector, First Alert and Insights Hub lists and the team's managers | `Member` |
| `addBaseManager(customer, person, { teams, line?, companyReports?, invite? })` | All three products on each team and Management, own line at Management, the teams' lines and groups; `companyReports: true` adds the company-wide reports group | `Member` |
| `addIntegrationUser(customer, person, { invite? })` | A data-reading user across every team: password sign-in, tagged `department: "integration"`, every line | `Member` |
| `changeLicense(customer, userId, to, { teams?, line? })` | `"base_manager"` or `"base_user"`, moving their own line between the team and Management | `Member` |
| `moveUser(customer, userId, { fromTeam, toTeam })` | Moves a Base User's membership and line, or swaps one of a manager's teams; call history stays with the old team | `Member` |
| `changeLine(customer, userId, old, new)` | A Base User's line: their mapping and the team's lists (a line another Base User still holds stays listed). A manager's own line at Management only | `Member` |
| `removeUser(customer, userId, { keepLines? })` | Clears groups and lines, then deactivates; `notes` names teams left with no manager in an alert group (alerts are not changed) | summary |
| `activateAlerts(customer, { team? })` | Switches alerts on where each alert group has a manager | `{ switchedOn, noManager }` (noManager: teams whose alert groups have no manager, with those groups) |
| `sendInvitations(customer, { userIds? })` | Sends invitations not yet sent or expired; re-sends to `userIds` | user ids |
| `listMembers(customer, { license?, team? })` | Everyone, with license (`base_user`, `base_manager`, `integration`, `other`), teams and lines | `Member[]` |
| `licenseReport(customer)` | People by license and the number of teams (Management not counted) | counts and members |
| `syncLines(customer, { dryRun? })` | Makes every line list match the people. Someone with After Call and one line who reads back as `other` keeps their line and is listed under `other` | changes |
| `offboardCustomer(customer, { deactivateCompany? })` | Pauses webhooks, stops every connector, deactivates integration users and the company | summary |

Every helper that takes `customer` also takes a company id. `team` is a `Team`, its location id or its name. Lines need a **running** connector: a refused mapping throws `AccountError` whose `.cause` is `ExtensionMappingError`, and no invitation is sent. An extension belongs to one location only: a clash throws `ConflictError` with the message "Extension is already monitored at another location."

A customer built with 0.1.x is not converted: `getCustomer` lists what its layout is missing in `pending`.

## Conversation layer: `client.conversations` (user login)

Sign in as the person. The platform decides what each call returns: a Base User gets their own calls, a Base Manager their teams'.

```ts
const me = new Client({ email: process.env.IC_USER_EMAIL!, password: process.env.IC_USER_PASSWORD! });

for (const brief of await me.conversations.calls()) {       // today, newest first
  console.log(String(brief));                                // CallBrief(id='…', when='…'): no content
}
const history = await me.conversations.callerHistory("5555550142", { limit: 5 });
const detail = await me.conversations.brief(callId);         // summary, key points, tasks, sentiment, topics, alerts
const tasks = await me.conversations.openTasks();
const board = await me.conversations.teamView(teamId);       // for a manager: counts, alerts, open tasks, briefs
```

| Helper | Returns | Limits |
|---|---|---|
| `me()`, `teams()` | Who is signed in and the teams they can see. `me().lines` is `null`: the API gives a user login no way to read its own lines | |
| `calls({ day?, since?, until?, team?, number?, search?, limit? = 50 })` | `CallBrief[]`, newest first; default today | window at most 31 days, `limit` at most 200 |
| `brief(callId)` | One `CallBrief` with key points, tasks, topics and the alerts it raised (read from one page of that day's alerts, so a day with more than 100 alerts can miss some) | no transcript, no recording |
| `transcript(callId)` | The transcript of one call | one call per request |
| `recordingLink(callId)` | A `RecordingLink` that expires (`null` without a recording); the SDK never downloads the audio | |
| `callerHistory(number, { limit? = 10 })` | Recent briefs for one caller (last 31 days) | `limit` at most 50 |
| `openTasks({ due?, team? })` | Open tasks with the id of the call each came from | up to 200 |
| `alerts({ since?, until?, team?, limit? = 50 })` | `AlertBrief[]` on this person's teams. `status` throws `InvalidRequestError` and `holder` is `null`: the API has no alert status or holder yet | as `calls` |
| `alert(alertId)` | One alert with its call brief (`null` when this login cannot see it) | |
| `teamView(team, { day?, since?, until? })` | Counts, alerts, open tasks and briefs for one team | as `calls` |
| `topics({ since?, until?, team? })` | Topic volumes and rising topics (default last 7 days) | needs Insights Hub access |
| `reference(callOrAlert)` | The id and its page in the app, to pass to another system in place of content | |
| `parseFirstAlertEvent(payload)` | A `FirstAlertEvent` | |

- **Caller numbers are masked** to their last four digits (`***0142`) unless the client was created with `maskNumbers: false`, also where a digit run of five or more appears in a name. Extensions are shown as they are.
- **Links**: `CallBrief.link`, `AlertBrief.link` and `reference()` give the page in the app, `<app>/after-call-copilot/calls/<id>` or `<app>/first-alert-copilot/alerts/<id>`; they carry only the id. `<app>` is `https://app.intelligence.cloud` unless you pass your own address: `new Client({ …, appUrl: "https://…" })` (https only).
- **Limits are checked before any request**: a longer window, a larger limit, `number` with `search`, or a date without a time zone offset throws `InvalidRequestError`. Dates are a `Date` or an RFC 3339 string with an offset; `day` is a `Date` (its local calendar day) or `"YYYY-MM-DD"`. "Today" and `day` are midnight to midnight in this machine's time zone, worked out for that date, daylight saving included.
- `JSON.stringify` of a brief returns all its fields, so do not hand briefs to a JSON logger.
- **Nothing is logged.** Printing a brief (`String()`, `console.log`) shows its id and time only. Keep summaries, names and numbers out of your own logs too.
- An administrator login throws `WrongLoginError`. There is no helper that walks every call; for a bounded daily job use `client.intelligence.iterCalls`.

## Low-level methods

Every documented operation is a method named after its `operationId`, grouped by the reference's sections. Path parameters come first, then the JSON body, then the query filters. Responses are returned as documented, with any undocumented field removed.

- **Paged lists** (`list*` with a cursor) return one `Page`: `{ items, nextCursor, hasMore, total, raw }`, with each row's `attributes` unwrapped into `items`.
- Each paged list has an `iter*` twin that follows cursors with `limit=100` and yields rows (`maxItems` stops early).
- Query filters accept the reference's names (`is_active`) or camelCase (`isActive`).

```ts
const page = await admin.companies.listCompanies(resellerId, { search: "Riverbend", isActive: true });
for await (const loc of admin.locations.iterCompanyLocations(companyId)) console.log(loc.location_name);
await admin.firstAlert.updateAlertRule(locationId, ruleId, { enabled: true });
```

| Namespace | Methods |
|---|---|
| `resellers` | `getResellerBranding` `updateResellerBranding` `getResellerSmtpSettings` `saveResellerSmtpSettings` `deleteResellerSmtpSettings` |
| `companies` | `listCompanies` `iterCompanies` `createCompany` `getCompaniesMfaSummary` `getCompany` `updateCompany` `deactivateCompany` `reactivateCompany` `getCompanyBranding` `updateCompanyBranding` · helpers `addProducts` `removeProducts` `findCompany` `findCompanies` |
| `sso` | `listCompanyDomains` `claimCompanyDomain` `removeCompanyDomain` `listDomainVerifications` `verifyDomain` `getIdentityProvider` `connectIdentityProvider` `disconnectIdentityProvider` `testIdentityProvider` |
| `products` | `listProducts` `listCompanyProducts` `listUserProducts` `enableUserProduct` `disableUserProduct` |
| `locations` | `listVerticals` `listCompanyLocations` `iterCompanyLocations` `createLocation` `getLocation` `updateLocation` `deactivateLocation` `reactivateLocation` · helpers `addProducts` `removeProducts` `findLocation` |
| `groups` | `listUserGroups` `iterUserGroups` `createUserGroup` `getUserGroup` `updateUserGroup` `deleteUserGroup` `getUserGroupMembership` `setUserGroupMembership` · helpers `addMembers` `removeMembers` `userGroupIds` `addUserToGroups` `removeUserFromGroups` `findGroup` |
| `connectors` | `listConnectorTypes` `testConnector` `listLocationConnectors` `iterLocationConnectors` `createConnector` `getConnector` `updateConnector` `deactivateConnector` `reactivateConnector` `listCompanyConnectors` `iterCompanyConnectors` · helpers `waitForStatus` `findConnector` |
| `firstAlert` | `listAlertRules` `iterAlertRules` `createAlertRule` `getAlertRule` `updateAlertRule` `deleteAlertRule` `duplicateAlertRule` `getFirstAlertConfig` `saveFirstAlertConfig` `testFirstAlertWebhook` `getAlertNotificationPreferences` `setAlertEmailPreferences` `setAlertDigestPreferences` · helpers `addMonitoredNumbers` `removeMonitoredNumbers` `setMonitoredNumbers` `setWebhookUrl` `addRuleGroups` `removeRuleGroups` `findRule` |
| `insightsHub` | `getInsightsHubSetup` `saveInsightsHubSetup` `updateInsightsHubSetup` `getInsightsHubConfig` `updateInsightsHubConfig` `getUserInsightsHubAccess` · helpers `addNumbers` `removeNumbers` `setNumbers` `addGroups` `removeGroups` |
| `users` | `listCompanyUsers` `iterCompanyUsers` `createCompanyUser` `getCompanyUser` `updateCompanyUser` `deactivateCompanyUser` `reactivateCompanyUser` `resendInvitation` `resetPassword` `getUserNumberMappings` `setUserNumberMappings` `listLocationUsers` `iterLocationUsers` `getLocationUser` · helpers `findUserByEmail` `addLocations` `removeLocations` `userNumbers` `addNumbers` `removeNumbers` `setNumbers` `replaceNumber` |
| `afterCallSettings` | `getUserAfterCallSettings` `updateUserAfterCallSettings` |
| `account` | `getMe` `listVisibleLocations` `iterVisibleLocations` |
| `calls` | `listCalls` `iterCalls` `getCall` `getCallTranscript` |
| `alerts` | `listAlerts` `iterAlerts` `getAlertsDashboard` |
| `tasks` | `listTasks` `iterTasks` |
| `insights` | `getInsightsDashboard` `listTopicCalls` `iterTopicCalls` |
| `webhooks` | `getAfterCallWebhook` `saveAfterCallWebhook` `testAfterCallWebhook` |

What the SDK does for you on these:

- **Full-replacement writes** (`enabled_products`, `member_ids`, `group_ids`, rule triggers and groups, First Alert numbers and webhook URL, Insights Hub numbers and groups, user number mappings, user locations) have `add*` / `remove*` / `set*` helpers that read, merge, then write.
- `users.createCompanyUser` always sends an `Idempotency-Key` (a new UUID per call unless you pass `{ idempotencyKey }`) and reuses it on retries. After a 422 it looks the user up by email and fixes the half-created user with PATCH.
- Webhook test results and connector dry runs never carry the server's error text.
- `connectors.createConnector`, `reactivateConnector` and `updateConnector` (when it reconnects) wait until the connector is running (`active` or `connected`), and throw `ConnectorError` with `stateReason` (for example `invalid_permissions` for a key without the permissions the connector needs) when it lands in `error`. If it has not settled in time they throw `ConnectorTimeoutError`. `deactivateConnector` waits for `inactive`. They check the status every 10 seconds for up to 10 minutes. Pass `{ wait: false }` to return at once, or `{ timeout, checkInterval }` in seconds.
- The connector dry run and the webhook tests return only `success` and the HTTP status.
- `client.intelligence` holds the read helpers; the same methods are also on the client itself. `client.accounts` and `client.conversations` are the two layers above.

## Filters and validation

The API ignores parameters it doesn't know and returns unfiltered data. The SDK accepts only the documented filters and checks them **before** sending:

- An unknown filter throws `InvalidRequestError` (`FilterError` is kept as an alias).
- Dates: a `Date` or a full RFC 3339 timestamp, always sent as UTC. `2026-11-01` alone is refused; use `2026-11-01T00:00:00Z`. A `Date` passed as `dueOn` is sent as its local calendar date.
- `numbers`: at most 25, stripped to digits; a North American number with its leading 1 is sent as the last 10 digits (`+1 555-555-0142` → `5555550142`), because some numbers are stored without the 1. `locationIds`: at most 50 (longer query strings are refused before they reach the API).
- Enum values, UUIDs, page sizes (1–100) and required filters are checked.

## Errors

```
IntelligenceCloudError
├── ApiError (status, code, message, requestId, operationId, serverMessage)
│   ├── AuthError            401 (MfaRequiredError: MFA on; PasswordExpiredError: password expired)
│   ├── NotFoundError        404, also for records outside your login's scope
│   ├── ConflictError        409 (extensions: the refused extensions on a number conflict; code company_name_conflict)
│   ├── ValidationError      400, 422
│   └── RateLimitError       429 after retries (retryAfter in seconds)
├── InvalidRequestError      bad input, refused by the SDK before sending (FilterError is an alias)
├── WrongLoginError          an account helper with a user login, or a conversation helper with an administrator login
├── FrontlineRequiredError   conversation data requested with an admin login (client.intelligence)
├── AccountError             an account helper stopped part-way (step, result, cause); run it again
├── ConnectorError           connector ended in error (stateReason)
├── ConnectorTimeoutError    a new connector did not settle in time
├── ExtensionMappingError    a helper could not map a user's numbers (userId, cause)
└── WebhookPayloadError      body isn't a JSON object, or a malformed After Call or First Alert event (400)
    └── PayloadTooLargeError body over 256 KB (413)
```

- 429 and 5xx are retried up to 3 times with backoff and jitter, honouring `Retry-After` up to 60 seconds (a longer `Retry-After` is thrown at once). A `POST` is retried on 5xx only when it carries an `Idempotency-Key`.
- The API's different error shapes are normalised into `status`, `code` and `requestId`. The exception text (`message`) never carries the server's error text, which can echo phone numbers or names: it reads e.g. `HTTP 422 VALIDATION_ERROR (request_id …)`. The server's text is on `serverMessage`.
- Log `status`, `code` and `requestId`, not exception text or response bodies.
- The text of a 409 on number mappings is replaced with "Extension is already monitored at another location." and `extensions` lists the requested extensions that were refused.
- Show your own messages to end users.

```ts
import { ConflictError, NotFoundError, ValidationError } from "@intelligence-cloud/sdk";

try {
  await admin.users.addNumbers(companyId, userId, connectorId, ["2101"]);
} catch (err) {
  if (err instanceof ConflictError) { /* release the extension at the other location first */ }
  else if (err instanceof ValidationError && err.code === "CONNECTOR_NOT_VALID") { /* connector not active */ }
  else throw err;
}
```

## Secrets

Never log access or refresh tokens, passwords, phone-system keys, webhook URLs or recording links. The SDK logs nothing and never returns the one-time sign-in link the API can include when a user is created. A connector's key is sent once and never kept: it is hidden from `JSON.stringify`, `console.log` and `String()` on `ConnectorSpec`, and it is not in any error message. A `RecordingLink` hides its URL the same way.

## Build from source

```bash
npm run typecheck && npm run build
```

## Support

Partner support: your Tresic contact. Security reports: security@tresic.cloud.

Intelligence Cloud SDK Licence. Copyright (c) 2026 Creo Solutions, Inc. d/b/a Tresic. Partners, their customers and contractors working for either may use, copy, modify and distribute the SDK solely to access Intelligence Cloud. Use of the API is governed by the Intelligence Cloud API and SDK Terms (https://docs.intelligence.cloud/terms/api) and your agreement with Tresic or your provider. Provided as is. See `LICENSE`.
