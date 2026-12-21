# Intelligence Cloud SDK for TypeScript

`@intelligence-cloud/sdk` 0.6.0 (changes: `CHANGELOG.md`). The partner API for Node.js 20+ and Next.js server code (route handlers, server actions).

- **Customers** (a reseller admin API key): the account layer, `client.accounts`, creates and maintains a customer on Base User and Base Manager licenses, beside one method per API operation (companies, locations, users, products, connectors, First Alert rules, Insights Hub).
- **Conversations** (a frontline user's own API key): the conversation layer, `client.conversations`, gives a signed-in person their own calls, tasks and alerts; `client.intelligence` reads calls, transcripts, recording links, alerts, tasks and insights; and the After Call and First Alert webhooks.

Zero runtime dependencies (uses the global `fetch`). ESM and CommonJS builds with full types.

SDK documentation: overview https://docs.intelligence.cloud/sdk/, quick start https://docs.intelligence.cloud/sdk/quick-start, every helper https://docs.intelligence.cloud/sdk/reference, events https://docs.intelligence.cloud/sdk/events, client options and errors https://docs.intelligence.cloud/sdk/configuration, downloads and versions https://docs.intelligence.cloud/sdk/downloads, testing https://docs.intelligence.cloud/sdk/testing. The API itself: the guide https://docs.intelligence.cloud/api and the API reference https://docs.intelligence.cloud/reference, built from https://docs.intelligence.cloud/openapi.yaml.

## Install

```bash
npm install @intelligence-cloud/sdk
```

The package holds only the compiled SDK and pulls in no dependencies.

Alternative, from the source download: it includes a packed build, `intelligence-cloud-sdk-0.6.0.tgz`.

```bash
unzip typescript.zip -d vendor-src          # creates vendor-src/typescript
npm install ./vendor-src/typescript/intelligence-cloud-sdk-0.6.0.tgz    # from your project
```

```ts
import { Client } from "@intelligence-cloud/sdk";        // ESM
const { Client } = require("@intelligence-cloud/sdk");   // CommonJS
```

The fake API for your tests is a separate entry, `@intelligence-cloud/sdk/testing` (ESM and CommonJS, with types); the main entry does not contain it. See "Testing your code".

To rebuild from source: `npm install && npm run build && npm pack` in the SDK folder (the dev tools stay in that folder). `npm run generate` regenerates the types and operation table from `openapi.yaml` (download it from https://docs.intelligence.cloud/openapi.yaml and pass its path: `node scripts/generate.mjs openapi.yaml`).

## Credentials

Every client signs in with an **API key**. A reseller admin's key manages customers and users; to get one, email support@tresic.cloud. A frontline user's own key reads that person's conversation data; they create it themselves on the web app's API Keys page (see "A frontline user's own key").

```ts
const admin = new Client({ apiKey: process.env.IC_API_KEY! });
const same = new Client();   // with no credentials, the key is read from IC_API_KEY
const data = new Client({ apiKey: process.env.IC_USER_API_KEY! });   // a frontline user's own key
```

- The key is sent as `Authorization: Bearer <key>` on every request. There is no sign-in call, no token and no renewal.
- A key acts as the user it belongs to, with that user's permissions. The account helpers need a full-access reseller admin key. Conversation reads need a frontline user's key: admin and reseller keys get no conversation data. A key stops working when it expires, when it is revoked, or when its user is deactivated.
- The SDK checks the key's shape and checksum before sending anything; a key that fails (a pasted newline, a missing character) throws `InvalidRequestError`, which never contains the key.
- A request with a key that cannot be used throws `AuthError` with `code: "API_KEY_INVALID"`. It is final: the SDK does not retry it. Ask for a new key.
- Some requests are not available with an API key: sign-in, the MFA settings (`mfa_enforced` on `updateCompany`, and `getCompaniesMfaSummary`), the product list and the connector types. They throw `ApiKeyNotAllowedError`; `operation` names the request (`"PATCH /companies/{companyId}"`). The client throws it before sending for sign-in and the MFA settings, which no key will ever make; the product and connector-type lists are sent, so they work once the platform opens them to keys. `CustomerSpec.mfaOff` throws it before anything is sent. `logout()` throws `InvalidRequestError`.
- Keep the key in a secrets manager. Never put it in source code, a repository, a ticket, chat or email. The SDK removes keys from every error message it produces. `client.authMethod` says how a client signs in; the key itself is never exposed.

**Email and password sign-in is deprecated** and will be retired on 31 March 2027. It still works in 0.6.0, and the client emits one `DeprecationWarning` (`IC_PASSWORD_SIGN_IN`) per process. Conversation reads (`client.conversations`, `client.intelligence`) work with a frontline user's own API key; a frontline user's email and password also still work for them until that date. Use either `apiKey` or `email` and `password`, never both.

Use one client per credential:

| Client | Credential | For |
|---|---|---|
| Admin (`IC_API_KEY` in the examples) | a full-access reseller admin API key | `client.accounts`, `client.companies`, `client.users`, … |
| Data (`IC_USER_API_KEY` in the examples) | a frontline user's (`frontline_user`) own API key: a person's own, or an integration user's mapped to the lines you need. Their email and password (`IC_USER_EMAIL`, `IC_USER_PASSWORD`) still work, deprecated | `client.conversations` and `client.intelligence` (calls, alerts, tasks, insights) |

Admin logins and admin or reseller keys get empty lists from the conversation-data endpoints by design. The intelligence helpers check the role once and throw `FrontlineRequiredError` instead of returning nothing; `client.conversations` throws `WrongLoginError`, and `client.accounts` throws it for a user login.

### A frontline user's own key

- A frontline user (`frontline_user`) can create their own personal API key on the web app's API Keys page. It acts exactly as that person does with their password, conversation data included: calls, transcripts, tasks, alerts and Insights.
- A full-access key carries everything that person may do. A restricted key carries only the permission groups chosen when it was made; the groups a frontline user can choose come from what that user may do (today "Read calls and conversations" and "Read alerts").
- Creating a key needs a signed-in session. From 31 March 2027 a session works only in the web app.
- An integration user is a frontline user too: sign in to the web app as the integration user, create its key on the API Keys page, and give that key to your integration in place of the password.
- Admin and reseller keys still get no conversation data, as before.
- Nothing changes in the SDK: `new Client({ apiKey })` with a frontline user's key works with `client.conversations` and `client.intelligence`, and their role check passes.

### Client options

```ts
const ic = new Client({
  email: process.env.IC_USER_EMAIL!,
  password: process.env.IC_USER_PASSWORD!,
  // baseUrl: "https://app.intelligence.cloud/api/v1",  (default; https only, plain http for localhost only)
  // timeout: 30,                                        (seconds)
  // tokenStore: new FileTokenStore("/var/lib/my-app/ic-tokens.json"),   (default: memory)
  // loginRateLimitWait: 60,                             (seconds to wait once on a sign-in 429; 0 throws at once)
  // keepUnknownFields: false,                           (true keeps fields the reference doesn't list yet)
  // deadline: 120,                                      (seconds one API request may take in all: sign-in, renewal, retries and waits included; see "Retries")
  // maxRetries: 3,
  // sleep, clock: test hooks (see below)
  // maskNumbers: true,                                  (client.conversations shows caller numbers as their last four digits; false shows them in full)
  // appUrl: "https://app.intelligence.cloud",           (links on call and alert briefs; https only)
  // userAgent: "riverbend-bi-sync/1.0",
});
```

If you pass your own `fetch`, keep certificate verification on.

Two options are **test hooks**: `sleep` (default a `setTimeout` wait, in milliseconds) is called for every wait (retries, Retry-After, connector checks), and `clock` (default `performance.now`, milliseconds) is read for the deadline. Pass your own to run waits instantly or drive time in a test (`@intelligence-cloud/sdk/testing` passes a no-op `sleep`). `timeout` is the per-attempt HTTP timeout; it is not the connector settle timeout, which `ConnectorSpec.timeout` sets (default 600 seconds).

`keepUnknownFields: true` passes on response fields the reference doesn't list yet, so you can use a new field before you update the SDK. It applies to the customer-lifecycle (admin) reads: `/me`, sign-in and every conversation-data read (calls, transcripts, alerts, tasks, insights) always keep only the documented fields, and the one-time sign-in link is never passed on.

### How the client signs in with an email and password (deprecated)

- It signs in on the first call and keeps the access and refresh tokens in its token store.
- It renews the access token before it expires and once after a 401. Refresh tokens are **single use**: the SDK marks the old one spent before sending it and stores the new pair before using it. Renewals are serialised, so concurrent calls share one refresh.
- Sign-in is rate limited (5 a minute). On a 429 at sign-in the client waits `Retry-After` once, but only when it fits in `loginRateLimitWait` (60 seconds): a longer one throws `RateLimitError` at once with `retryAfter`. Set `loginRateLimitWait` to 0 inside a web request to fail at once. Sign-in is also retried after a failure that never left or a 5xx, but not after a timeout or reset once the request was sent (see "Retries").
- A refresh token is sent again **only** after a 429 or a failure where the request provably never left this machine. After a 5xx, a failure after the request left, or an unreadable answer the client signs in instead: sending a used refresh token ends every session of the login. See "Retries" for which failures count as "never left".
- An integration user with MFA on gets `MfaRequiredError`: "Integration users need MFA off for their company, or use an API key."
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

The samples in this README use top-level `await`. That needs an ES module project (`"type": "module"` in `package.json`, or a `.mjs` file); otherwise wrap them in an async function. In a CommonJS project:

```js
const { Client } = require("@intelligence-cloud/sdk");

async function main() {
  const ic = new Client({ apiKey: process.env.IC_USER_API_KEY });   // a frontline user's own key
  await ic.requireFrontline();
  // ... the rest of the sample
}
main().catch((e) => { console.error(e); process.exit(1); });
```

```ts
import { Client } from "@intelligence-cloud/sdk";

const ic = new Client({ apiKey: process.env.IC_USER_API_KEY! });   // a frontline user's own key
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
| `getAfterCallWebhook(locationId)` | any | **Deprecated** (use `webhooks.listLocationWebhooks`). The location's After Call webhook, or `null` |
| `setAfterCallWebhook(locationId, url, enabled = true)` | admin | **Deprecated** (use `webhooks.createLocationWebhook` / `updateWebhook`). One HTTPS URL per location. `enabled: false` pauses it (there is no delete) |
| `testAfterCallWebhook(locationId)` | admin | **Deprecated** (use `webhooks.testWebhook`). Sends the test event to the saved URL. Returns `{ success, http_status }` |
| `getFirstAlertWebhook(locationId)` | admin | **Deprecated** (use `webhooks.listLocationWebhooks`: the webhook carrying `first_alert_triggered`). The location alert webhook URL, or `null` |
| `setFirstAlertWebhook(locationId, url \| null)` | admin | **Deprecated** (use `webhooks.createLocationWebhook` / `updateWebhook` / `deleteWebhook`). Read → merge → write, so monitored numbers are kept |
| `testFirstAlertWebhook(locationId, url?)` | admin | **Deprecated** (use `webhooks.testWebhook`). Returns `{ success, http_status }` |

The three After Call methods use the routes `/locations/{id}/after-call/automation`, which are deprecated: they keep working until at least 5 April 2027 (the `Sunset` date their replies carry once outbound webhooks are on). Each one emits a `DeprecationWarning` (`IC_AFTER_CALL_WEBHOOK`) the first time it is called in a process, naming its replacement; `accounts.offboardCustomer` uses the route without warning. Move to [Outbound webhooks](#outbound-webhooks-signing-secrets-and-the-delivery-log), which add signing secrets, a delivery log and resend.

The three First Alert methods, and `firstAlert.testFirstAlertWebhook` and `firstAlert.setWebhookUrl`, use the `webhook_url` field of the First Alert configuration and its `test-webhook` route, which are deprecated the same way now that the First Alert location address is a webhook carrying `first_alert_triggered`: each emits a `DeprecationWarning` (`IC_FIRST_ALERT_WEBHOOK`) once per process, and they keep working until they are removed, no sooner than 90 days after the notice, in a new major SDK version. `getFirstAlertConfig`, `saveFirstAlertConfig` and the monitored-number helpers stay: only the `webhook_url` field is deprecated.

## Outbound webhooks: signing secrets and the delivery log

One webhook model for every event Intelligence Cloud sends to your systems: a location's After Call (`end_of_call_summary`) and First Alert (`first_alert_triggered`) webhooks, and a frontline user's personal webhooks (below). These methods are on `client.webhooks` and need the `calls:write` scope: an API key with it, or a reseller admin, customer admin, or location admin login (location admins for their own locations). Frontline and reseller support logins get 403. **The routes answer 404 until outbound webhooks are switched on for your platform**; until then use the After Call methods above.

| Method | Route | Does |
|---|---|---|
| `listLocationWebhooks(locationId)` | `GET /locations/{id}/webhooks` | The location's webhooks (`{ data: [...] }`); never a secret's value |
| `createLocationWebhook(locationId, { url, events, enabled?, receiver_drops_duplicates? })` | `POST /locations/{id}/webhooks` | Creates one. HTTPS only. The reply's `data.signing_secret` (`whsec_…`) is the only time the first secret comes back without a view |
| `getWebhook(webhookId)` | `GET /webhooks/{id}` | One webhook |
| `updateWebhook(webhookId, { url?, events?, enabled?, receiver_drops_duplicates? })` | `PATCH /webhooks/{id}` | Changes only the fields given; `enabled: false` pauses it |
| `deleteWebhook(webhookId)` | `DELETE /webhooks/{id}` | Deletes it; its secrets stop signing at once. Resolves to `undefined` |
| `listWebhookSigningSecrets(webhookId)` | `GET …/signing-secrets` | The secrets, last 4 characters only (`last4`, `created_via`, `expires_at`) |
| `createWebhookSigningSecret(webhookId, { idempotencyKey? })` | `POST …/signing-secrets` | A new secret (`signing_secret`); the one it replaces is in `previous` and keeps signing until its `expires_at` (24 hours). Sends an `Idempotency-Key` and is retried (see below). At most 5 an hour |
| `getWebhookSigningSecret(webhookId, secretId)` | `GET …/signing-secrets/{secretId}` | One secret with its value. Audited; at most 20 views an hour |
| `testWebhook(webhookId)` | `POST …/test-deliveries` | Sends a signed test event (`is_test: true`). Returns `{ status: "delivered" \| "failed", http_status, duration_ms, error_class }`. One every 10 seconds |
| `listWebhookDeliveries(webhookId, { status?, cursor?, limit? })` / `iterWebhookDeliveries` | `GET …/deliveries` | The delivery log, newest first, as a `Page`. `status`: `waiting`, `sending`, `delivered`, `failed`, `cancelled`; `limit` 1 to 100 (default 20) |
| `getWebhookDelivery(webhookId, deliveryId)` | `GET …/deliveries/{id}` | One delivery with its `attempts`, oldest first |
| `resendWebhookDelivery(webhookId, deliveryId)` | `POST …/deliveries/{id}/attempts` | Sends it again (202): same `webhook-id`, same body, signed with the current secret. 409 while it is still `waiting` or `sending`, once its body was cleared after 30 days, or when the webhook is off. At most 30 an hour |

- `events` is `["end_of_call_summary"]` or `["first_alert_triggered"]`. `first_alert_triggered` is refused with 422 `EVENT_NOT_SUPPORTED` until your platform has First Alert on this model; until then keep the First Alert methods above. A First Alert location webhook needs `alert_rules:read` to read and `alert_rules:update` to change. A location has one webhook per event: a second gets 409 (`ConflictError`).
- **Treat a signing secret like a password.** Put it straight into your secret store; never log it or print the reply that carries it. Create and view replies are sent with `Cache-Control: no-store`.
- **Replacing a secret:** call `createWebhookSigningSecret`, deploy the new secret to your receiver, and you are done. For 24 hours every delivery carries two signatures, one per secret, so a receiver holding either one verifies.
- `createLocationWebhook`, `testWebhook` and `resendWebhookDelivery` are never repeated after a 5xx or a lost answer (reads, updates and deletes are, as described under "Retries"); read the webhook or the delivery log before you try again.
- `createWebhookSigningSecret` sends an `Idempotency-Key` (pass `{ idempotencyKey }` to choose it: non-blank, no control characters, or `InvalidRequestError` before anything is sent) and is retried like user create. If an earlier try already made the secret and only its answer was lost, the API answers `409 SECRET_ALREADY_CREATED` with the secret's address; the SDK then reads that secret (an audited view) and returns it, without `previous`. Any other 409 is thrown as `ConflictError`, whose `.location` holds the `Location` header when there is one (null otherwise).
- A delivery's `id` is the `webhook-id` header your receiver saw. `subject_id` is the call id. `last_error_class` is one of `timeout`, `connect`, `tls`, `blocked_address`, `redirect`, `unknown_outcome`, `http_4xx`, `http_5xx`. The body sent is never returned.
- `receiver_drops_duplicates: true` tells the platform your receiver drops repeats by `webhook-id`, so a request that was sent but got no answer may be sent again.
- Errors: 404 `NotFoundError` (unknown, another tenant's, or the routes are off), 409 `ConflictError`, 422 `ValidationError` (a URL that is not HTTPS or points at a private address), 429 `RateLimitError`, 503 `ApiError` with code `SIGNING_UNAVAILABLE` (nothing was sent).

### Personal webhooks

A frontline user can have their own First Alert and After Call webhooks (`owner.type` `"user"`). A personal First Alert webhook receives the alerts that user would get by email (a rule of one of their groups fired on a call they were on); a personal After Call webhook receives the calls the user can see. The user's email settings do not apply: the webhook's own `enabled` decides. Once created, a personal webhook uses the same `getWebhook`, `updateWebhook`, `deleteWebhook`, signing-secret, `testWebhook` and delivery-log methods; a frontline user may call them on their own personal webhooks.

| Method | Route | Does |
|---|---|---|
| `listUserWebhooks(locationId, userId)` | `GET /locations/{id}/users/{userId}/webhooks` | A person's webhooks (admin: `calls:read`, plus `first-alert:read` for `first_alert_triggered`). The person must be assigned to the location |
| `createUserWebhook(locationId, userId, { url, events, enabled?, receiver_drops_duplicates? })` | `POST /locations/{id}/users/{userId}/webhooks` | Creates one for them (admin: `calls:write`, plus `first-alert:write`); the reply carries the first `signing_secret` |
| `listMyWebhooks()` | `GET /me/webhooks` | The signed-in person's own webhooks |
| `createMyWebhook({ url, events, enabled?, receiver_drops_duplicates? })` | `POST /me/webhooks` | Creates one for the signed-in person |

- **Frontline users only.** Creating a personal webhook for a person whose role is not `frontline_user`, or switching one on with `updateWebhook(webhookId, { enabled: true })`, throws `ValidationError` with `code === "WEBHOOK_OWNER_NOT_ELIGIBLE"` (422). Reading, switching off and deleting stay allowed, so a webhook kept after its person's role changed can be removed; it receives nothing.
- **`listMyWebhooks` and `createMyWebhook` need a signed-in person, not an API key**: a key is not a person. With an API key the client throws `ApiKeyNotAllowedError` before sending anything (the platform answers 403 `API_KEY_NOT_ALLOWED` the same way). The only sign-in this SDK has besides a key is the deprecated email and password, retired on 31 March 2027, so a person normally manages their own webhooks in the web app, and an integration uses `listUserWebhooks` / `createUserWebhook` with an admin's key.
- One webhook per event per person (409 `ConflictError`). The same URL for both events is two webhooks. `createUserWebhook` and `createMyWebhook` are never repeated after a 5xx or a lost answer.
- For a company whose email content policy is restricted, a personal webhook receives the restricted body (`content: "restricted"`, see "Receiving the First Alert webhook"). A location webhook always receives the full body.

```ts
const { data: hook } = await admin.webhooks.createLocationWebhook(locationId, {
  url: "https://hooks.example.com/ic/calls",
  events: ["end_of_call_summary"],
});
await secretStore.put("ic-webhook-secret", hook!.signing_secret!); // your secret store; never log it

for await (const d of admin.webhooks.iterWebhookDeliveries(hook!.id, { status: "failed", maxItems: 20 })) {
  if (!d.body_cleared) await admin.webhooks.resendWebhookDelivery(hook!.id, d.id);
}
```

### Verifying a signed delivery

Signed deliveries follow [Standard Webhooks](https://www.standardwebhooks.com/). Each request carries `webhook-id` (the same on every retry and resend of one event), `webhook-timestamp` (Unix seconds, when this attempt was signed) and `webhook-signature` (`v1,<base64>`, space-separated, one per active secret). The body, `Content-Type` and `User-Agent` are what they are today.

`verifyWebhook(body, headers, secret, { toleranceSeconds, now })` checks a request with no network call:

- `body` is the **raw** body, exactly as received: a string, a `Uint8Array` or Node `Buffer`, or an `ArrayBuffer`. Read it before any JSON parsing; a body parsed and serialised again does not verify. A parsed object is refused (`InvalidRequestError`).
- `headers` is a `Headers` object (fetch, Next.js, edge runtimes) or a plain object such as Node's `req.headers`. Names are matched in any case.
- `secret` is the `whsec_…` value, or a list of them (the current and the previous one while you switch).
- The timestamp must be within `toleranceSeconds` (default 300, `WEBHOOK_TOLERANCE_SECONDS`; below 1 is refused with `InvalidRequestError`) of your clock, either way. Signatures are compared in constant time. It uses Web Crypto, so it runs in Node 20+, edge runtimes and workers.
- It resolves to the `webhook-id`. It throws `WebhookSignatureError` when the request does not verify: answer 401 and do nothing with the body. `reason` is `missing_headers`, `invalid_timestamp`, `timestamp_too_old`, `timestamp_too_new` or `no_matching_signature`. A secret that is not `whsec_` + base64 throws `InvalidRequestError`. No message contains the secret or a signature.
- **De-duplicate on `webhook-id`:** a retry or a resend of one event has the same id. Store the event, then remember the id; answer 2xx to an id you have already stored.

```ts
import { verifyWebhook, WebhookSignatureError, parseAfterCallEvent, isUnknownEvent } from "@intelligence-cloud/sdk";

export async function POST(request: Request) {
  const body = new Uint8Array(await request.arrayBuffer());      // raw bytes, before any parsing
  let webhookId: string;
  try {
    webhookId = await verifyWebhook(body, request.headers, process.env.IC_WEBHOOK_SECRET!);
  } catch (err) {
    if (err instanceof WebhookSignatureError) return new Response(null, { status: 401 });
    throw err;
  }
  if (await alreadyStored(webhookId)) return new Response(null, { status: 204 }); // a retry or resend
  const event = parseAfterCallEvent(body);
  if (!isUnknownEvent(event) && !event.is_test) await store(event);                 // keyed on event.call.id
  await rememberStored(webhookId);
  return new Response(null, { status: 204 });
}
```

`examples/node/webhook-receiver.mjs` is the whole receiver on plain Node (`node:http`), and `examples/node/manage-webhooks.mjs` creates a webhook, replaces its secret, sends a test and resends failed deliveries.

## Receiving the After Call webhook

Each processed call at the location is POSTed to the URL (`type: "end_of_call_summary"`). The webhook covers **every call at the location**, whatever users' number mappings say.

- Use HTTPS and a token of at least 32 random characters in the URL **path** (never a query string), one per location. Compare it in constant time (`crypto.timingSafeEqual`). Until signing is on for your platform, deliveries are not signed and the URL is the secret. Once your webhook has a signing secret, check every delivery with `verifyWebhook` ([Verifying a signed delivery](#verifying-a-signed-delivery)). Keep the path out of your proxy, CDN and APM logs.
- Answer 2xx within 2 seconds and do the work after responding. Redirects count as failures.
- Answer 2xx to event types you don't handle (`isUnknownEvent`) and ignore them. Answer 400 only for a body that isn't JSON, 413 for a body over 256 KB, 404 for a wrong token.
- Treat the event as a notification: read the call with `getCall(event.call.id)` before you write anything from it into another system. A 404 means drop it.
- A personal After Call webhook's event is the location event plus `recipient` (`{ user_id }`). For a company whose email content policy is restricted it also carries `content: "restricted"` and leaves out the caller's and callee's names and numbers and `summary` (`isRestricted(event)` is then true). A location webhook's event has neither field.
- Three attempts in all, then the delivery is dropped.
- **Store by call id and upsert.** The same call can arrive again (retries, calls with several legs), and **a later delivery can carry newer data**: it replaces the earlier one. Store each delivery durably under `upsertKey(event)` (the call id) before acknowledging. Never drop a delivery because its call id was seen before.
- **Check, compare, store, remember.** `Deduplicator.seen(event)` only checks whether this exact delivery was remembered; `remember(event)` records it and is called **after** your durable write. In order: parse, then if `seen(event)` answer 2xx, then load what is stored under `upsertKey(event)`, then if `isOlder(event, stored)` call `remember(event)` and answer 2xx without storing, else upsert, then `remember(event)`, then answer 2xx. If the write fails, answer 5xx and do not remember: the sender's retry is then processed. `isOlder(event, stored)` compares the events' own `timestamp` fields (`stored` is the stored event, its body or its timestamp; false when either has none). **Ordering relies on the event's timestamp; when two deliveries carry the same timestamp, the later arrival wins.** Without the comparison, a v1 that failed to store and is retried after v2 was stored would overwrite newer data with older. An exact re-delivery is the same event type, location and call id with the same content (a SHA-256 of the canonical JSON body, because the payload carries no version marker); a later delivery with newer data is not seen. **Limits of the check.** Two identical deliveries that arrive at the same moment can both be "not seen" (neither is remembered yet): that is harmless because storing is an upsert. A delivery that differs from an earlier one only in a field the published event does not list is treated as a duplicate, because unlisted fields are dropped before the key is made. `seen` and `remember` take an event, a parsed body or the raw request body (which must be I-JSON: valid UTF-8, no lone surrogates, no repeated key in one object, only finite numbers; the parsers refuse anything else); a plain id is refused (`InvalidRequestError`), because an id alone cannot tell newer data apart.
- The default store is **in memory and per process**: with more than one worker or process it misses deliveries the others remembered. Pass a shared store with `has(key)` and `add(key)` (both may be async), for example over a key-value store your workers share: `new Deduplicator({ store: { has: async (k) => (await kv.exists("ic:" + k)) === 1, add: async (k) => void (await kv.set("ic:" + k, "1", { expiresIn: 86400 })) } })`, where `kv` is your own client.

```ts
import { Deduplicator, isOlder, isUnknownEvent, parseAfterCallEvent, upsertKey } from "@intelligence-cloud/sdk";

const dedup = new Deduplicator();             // in-memory LRU; pass { store } for a shared store (a database or cache)

const event = parseAfterCallEvent(rawBody);   // WebhookPayloadError (400) / PayloadTooLargeError (413)
if (isUnknownEvent(event)) return;            // a type you don't handle: answer 2xx
if (event.is_test || (await dedup.seen(event))) return;   // an exact re-delivery you already stored: answer 2xx
try {
  const stored = await db.get(upsertKey(event));            // what you stored for this call, or null
  if (stored && isOlder(event, stored.timestamp)) {
    await dedup.remember(event);              // an older delivery arriving late: keep the newer data
    return;                                   // answer 2xx
  }
  await db.upsert(upsertKey(event), event);   // durable, keyed on the call id: newer data replaces older
} catch {
  return new Response(null, { status: 503 }); // not remembered: the sender's retry is processed
}
await dedup.remember(event);                  // only after the write
// answer 2xx; read the call later with getCall(event.call.id)
```

`parseAfterCallEvent(body, { maxBytes })` refuses bodies over `MAX_EVENT_BYTES` (262144). The in-memory store keeps the last 10,000 delivery keys. The key is a SHA-256 of the RFC 8785 (JSON Canonicalization Scheme) text of the event as projected onto the published fields: numbers are IEEE-754 doubles written as in JavaScript, so integers beyond 2^53 collapse to the nearest double by rule, in every SDK language; the key is the same text in the Python and PHP SDKs for the same event (shared test vectors pin it). `examples/after-call-sample.json` is a sample event: post it to your receiver locally, e.g. `curl -X POST http://localhost:3000/api/ic-webhook/$IC_WEBHOOK_TOKEN -H 'Content-Type: application/json' -d @examples/after-call-sample.json`.

The Next.js route handler in `examples/nextjs/app/api/ic-webhook/[token]/route.ts` shows the whole receiver: path token, size cap, parse, check, compare with what is stored, upsert, remember, respond, then read the call with `after()`.

## Receiving the First Alert webhook

Webhooks are how your integration hears about new calls and alerts: the After Call webhook for every call, the First Alert webhook for each alert as it fires. Subscribe to them; don't poll the API for new data.

The First Alert webhook posts the alert that fired (`type: "first_alert_triggered"`): the alert, every rule that fired, the location, the call and the time. `parseFirstAlertEvent` returns a `FirstAlertEvent`:

- `alertId` (letters, digits, `-` and `_`, at most 128 characters, kept as sent, under `alert_id`, else `alert.id`, else `id`; the first present decides, and anything else is refused), and `rule` (the highest-priority rule's name, `alert.rule_name`), `locationId`, `callId` and `timestamp` when the delivery carries them; `raw` holds the whole payload. Bodies in the shape sent before First Alert moved onto the webhook routes parse as they always did.
- `rules`: `FirstAlertRule[]` (`id`, `name`, `priority`: `critical`, `high`, `medium` or `low`, and `matched`, the conditions that matched, for example `Sentiment < -40`), highest priority first; empty when the body has none.
- `recipient`: `{ userId }` on a personal webhook's event; `null` on a location webhook's.
- `content`: `"restricted"` for a personal webhook of a company whose email content policy is restricted, else `"full"` (`event.restricted`, or `isRestricted(event)`, as a boolean). A restricted body keeps the alert (id, status, time, link, rule names and priorities) and the call's id, direction, duration and start time, and leaves out names, numbers, matched conditions, sentiment, summary, keywords and topics.
- Printing or serialising the event shows only the alert id and time.

Take the alert id, answer 2xx at once, then fetch the alert and its call with a login that is in every alert group:

```ts
const event = parseFirstAlertEvent(await request.text());       // WebhookPayloadError (400): no valid alert id
if (!(await alertDedup.seen(event))) {                           // a second Deduplicator
  await alertQueue.put(event.alertId);                           // durable; answer 5xx if this fails
  await alertDedup.remember(event);                              // after the write
  after(async () => {
    const alert = await ic.getAlert(event.alertId, { withCall: true });   // null when this login can't see it
    if (alert?.id && alert.call_id) await pageOnCallManager(alert.id, alert.call_id);   // ids only
  });
}
```

If your receiver was unavailable, read the window you missed once and skip alerts you have already handled. Alerts are dated by their call, so start the window 30 minutes before the receiver went down:

```ts
for await (const a of ic.iterAlerts({ dateFrom: new Date(wentDown.getTime() - 30 * 60_000), dateTo: cameBack })) {
  if (a.id && !handled.has(a.id)) {          // your own store of handled alert ids
    handled.add(a.id);
    await handleAlert(a.id);
  }
}
```

## Account layer: `client.accounts` (admin)

A customer is one company with one or more **teams** (each a location in the API) and a **Management** location named `<Company> - Management`.

- Each team has a connector to the phone system, five groups (Customer Threats, Upset Customers, Low Sentiment Calls, Insights Hub Access, Insights Hub Weekly Reports) and three alerts, each routed to its group: Customer Threat (priority high, sentiment below -20 and its phrases), Upset Customer (medium, below -20 and its phrases) and Low Sentiment (low, below -40).
- Management has its own connector, which captures the managers' own lines, and the Insights Hub Weekly Reports group for the company-wide reports. It has no alerts.
- A **Base User** has After Call on their own line at one team. A **Base Manager** has all three products, their own line at Management, every Base User line of the teams they run, and those teams' groups.

```ts
import { Client, ConnectorSpec } from "@intelligence-cloud/sdk";

const admin = new Client({ apiKey: process.env.IC_API_KEY! });
const phoneSystem = ConnectorSpec.netsapiens("https://pbx.example.com/ns-api/v2", "riverbend.example.com", phoneSystemKey);

const customer = await admin.accounts.createCustomer({
  companyId: savedCompanyId,                 // null the first time; store customer.companyId and pass it on re-runs
  companyName: "Riverbend Auto Group",
  admin: { email: "pat.lee@example.com", firstName: "Pat", lastName: "Lee", phoneNumber: "+15555550100" },
  team: { name: "Riverbend - Main", street: "1 River Rd", city: "Springfield", state: "IL", country: "US", zipcode: "62701", vertical: "<vertical id or key>" },
  connector: phoneSystem,                    // used for the team and for Management
  alerts: { customerThreat: { phrases: threatPhrases }, upsetCustomer: { phrases: upsetPhrases } },
});
const team = customer.teams[0]!;

await admin.accounts.addBaseUser(customer, { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" }, { team, line: "2101" });
await admin.accounts.addBaseManager(customer, { email: "dana.cho@example.com", firstName: "Dana", lastName: "Cho" }, { teams: [team], line: "2001" });
await admin.accounts.activateAlerts(customer);   // every team; a team with no manager is listed in the result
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
| `addIntegrationUser(customer, person, { invite? })` | A data-reading user across every team: password sign-in to the web app, where it creates its own API key on the API Keys page for your integration; tagged `department: "integration"`, every line | `Member` |
| `changeLicense(customer, userId, to, { teams?, line? })` | `"base_manager"` or `"base_user"`, moving their own line between the team and Management | `Member` |
| `moveUser(customer, userId, { fromTeam, toTeam })` | Moves a Base User's membership and line, or swaps one of a manager's teams; call history stays with the old team | `Member` |
| `changeLine(customer, userId, old, new)` | A Base User's line: their mapping and the team's lists (a line another Base User still holds stays listed). A manager's own line at Management only | `Member` |
| `removeUser(customer, userId, { keepLines? })` | Clears groups and lines, then deactivates; `notes` names teams left with no manager in an alert group (alerts are not changed) | `RemovalSummary` (`userId`, `license`, `releasedLines`, `deactivated`, `notes`) |
| `activateAlerts(customer, { team? })` | Switches alerts on for every team | `AlertActivation` (`switchedOn`, `noManager`: `NoManagerTeam[]`, the teams whose alert groups have no manager, with those groups) |
| `sendInvitations(customer, { userIds? })` | Sends invitations not yet sent or expired; re-sends to `userIds` | user ids |
| `listMembers(customer, { license?, team? })` | Everyone, with license (`base_user`, `base_manager`, `integration`, `other`), teams and lines | `Member[]` |
| `licenseReport(customer)` | People by license and the number of teams (Management not counted) | `LicenseReport` (`baseUser`, `baseManager`, `integration`, `other`, `teams`, `members`) |
| `syncLines(customer, { dryRun? })` | Makes every line list match the people. Someone with After Call and one line who reads back as `other` keeps their line and is listed under `other` | `LineSyncReport` (`teams`: `TeamLines` by location id, `applied`) |
| `offboardCustomer(customer, { deactivateCompany? })` | Pauses webhooks, stops every connector, deactivates integration users and the company | `OffboardSummary` |

The results have the same field names in every SDK (camelCase here). A `Member` lists **every** team the person is on after the call, not only the teams named in it. A line (extension or number) must be the whole value `+?[0-9*#]{1,32}`: `"21 10"` or `"21-10"` throws `InvalidRequestError` before any request.

Every helper that takes `customer` also takes a company id. `team` is a `Team`, its location id or its name. Lines need a **running** connector: a refused mapping throws `AccountError` whose `.cause` is `ExtensionMappingError`, and no invitation is sent. An extension belongs to one location only. A line another location already holds reaches you as **`AccountError` → `ExtensionMappingError` → `ConflictError`** (message "Extension is already monitored at another location.", the clashing numbers on `.extensions`). Use `AccountError.find` instead of walking the chain:

```ts
try {
  await admin.accounts.addBaseUser(customer, person, { team, line: "2101" });
} catch (err) {
  if (!(err instanceof AccountError)) throw err;
  const clash = err.find(ConflictError);       // undefined when the stop had another cause
  if (clash) console.log("already captured at another location:", clash.extensions);
}
```

A customer built with 0.1.x is not converted: `getCustomer` lists what its layout is missing in `pending`.

## Conversation layer: `client.conversations` (user login)

Use the person's own API key (or, deprecated, their email and password). The platform decides what each call returns: a Base User gets their own calls, a Base Manager their teams'.

```ts
const me = new Client({ apiKey: process.env.IC_USER_API_KEY! });   // the person's own key

for (const brief of await me.conversations.calls()) {       // today, newest first
  console.log(String(brief));                                // CallBrief(id='…', when='…'): no content
}
const history = await me.conversations.callerHistory("5555550142", { limit: 5 });
const detail = await me.conversations.brief(callId);         // summary, key points, tasks, sentiment, topics, alerts
const tasks = await me.conversations.openTasks();
const myTeam = (await me.conversations.teams()).find((t) => t.kind === "team")!;   // teams first, Management last
const board = await me.conversations.teamView(myTeam);       // for a manager: counts, alerts, open tasks, briefs
```

| Helper | Returns | Limits |
|---|---|---|
| `me()`, `teams()` | Who is signed in and the teams they can see: `kind === "team"` first in name order, Management last. `me().lines` is `null`: the API gives a user login no way to read its own lines | |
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
| `firstAlert` | `listAlertRules` `iterAlertRules` `createAlertRule` `getAlertRule` `updateAlertRule` `deleteAlertRule` `duplicateAlertRule` `getFirstAlertConfig` `saveFirstAlertConfig` `getAlertNotificationPreferences` `setAlertEmailPreferences` `setAlertDigestPreferences` · helpers `addMonitoredNumbers` `removeMonitoredNumbers` `setMonitoredNumbers` `addRuleGroups` `removeRuleGroups` `findRule` · deprecated `testFirstAlertWebhook` `setWebhookUrl` |
| `insightsHub` | `getInsightsHubSetup` `saveInsightsHubSetup` `updateInsightsHubSetup` `getInsightsHubConfig` `updateInsightsHubConfig` `getUserInsightsHubAccess` · helpers `addNumbers` `removeNumbers` `setNumbers` `addGroups` `removeGroups` |
| `users` | `listCompanyUsers` `iterCompanyUsers` `createCompanyUser` `getCompanyUser` `updateCompanyUser` `deactivateCompanyUser` `reactivateCompanyUser` `resendInvitation` `resetPassword` `getUserNumberMappings` `setUserNumberMappings` `listLocationUsers` `iterLocationUsers` `getLocationUser` · helpers `findUserByEmail` `addLocations` `removeLocations` `userNumbers` `addNumbers` `removeNumbers` `setNumbers` `replaceNumber` |
| `afterCallSettings` | `getUserAfterCallSettings` `updateUserAfterCallSettings` |
| `account` | `getMe` `listVisibleLocations` `iterVisibleLocations` |
| `calls` | `listCalls` `iterCalls` `getCall` `getCallTranscript` |
| `alerts` | `listAlerts` `iterAlerts` `getAlertsDashboard` |
| `tasks` | `listTasks` `iterTasks` |
| `insights` | `getInsightsDashboard` `listTopicCalls` `iterTopicCalls` |
| `webhooks` | `listLocationWebhooks` `createLocationWebhook` `listUserWebhooks` `createUserWebhook` `listMyWebhooks` `createMyWebhook` `getWebhook` `updateWebhook` `deleteWebhook` `listWebhookSigningSecrets` `createWebhookSigningSecret` `getWebhookSigningSecret` `testWebhook` `listWebhookDeliveries` `iterWebhookDeliveries` `getWebhookDelivery` `resendWebhookDelivery` · deprecated `getAfterCallWebhook` `saveAfterCallWebhook` `testAfterCallWebhook` |

What the SDK does for you on these:

- **Full-replacement writes** (`enabled_products`, `member_ids`, `group_ids`, rule triggers and groups, First Alert numbers and webhook URL, Insights Hub numbers and groups, user number mappings, user locations) have `add*` / `remove*` / `set*` helpers that read, merge, then write.
- `users.createCompanyUser` always sends an `Idempotency-Key` (a new UUID per call unless you pass `{ idempotencyKey }`) and reuses it on retries. After a 422 it looks the user up by email and fixes the half-created user with PATCH.
- Webhook test results and connector dry runs never carry the server's error text.
- `connectors.createConnector`, `reactivateConnector` and `updateConnector` (when it reconnects) wait until the connector is running (`active` or `connected`), and throw `ConnectorError` with `stateReason` (for example `invalid_permissions` for a key without the permissions the connector needs) when it lands in `error`. If it has not settled in time they throw `ConnectorTimeoutError`. `deactivateConnector` waits for `inactive`. They check the status every 10 seconds for up to 10 minutes. Pass `{ wait: false }` to return at once, or `{ timeout, checkInterval }` in seconds.
- The connector dry run and the webhook tests return only `success` and the HTTP status.
- `client.intelligence` holds the read helpers; the same methods are also on the client itself. `client.accounts` and `client.conversations` are the two layers above.

## Retries

One policy, the same in every SDK:

| Situation | What the client does |
|---|---|
| Network failure (no connection, timeout) or 5xx on a read, update, delete, user create or signing-secret create (each carries an idempotency key, reused on every try) | Retries up to `maxRetries` (3) times with exponential backoff and jitter: about 0.5, 1 and 2 seconds plus up to half again |
| Sign-in | Retried after a failure that provably never left, after a 5xx, and after a 429 whose `Retry-After` is within the wait limit (it waits once). A timeout, a reset or any failure **after** the request was sent is **not** retried: the error is thrown |
| Token renewal | The refresh token is sent again **only** after a 429 (the server did not use it) or after a failure where the request provably never left this machine (see below). Any other outcome (a 5xx, a failure after the request left, an unreadable answer) may have used it: it is never resent, and the client signs in instead |
| Network failure or 5xx on any other create | Not retried: the error is thrown, so nothing is created twice |
| 429 with `Retry-After` within the limit (60 s; for sign-in, `loginRateLimitWait`, default 60 s) | Waits `Retry-After` (backoff when absent or not plain seconds), then retries; sign-in waits once |
| 429 with `Retry-After` above the limit | Throws `RateLimitError` at once with `retryAfter` set; it never waits first and then fails |
| 401 on a request | Renews the token once and retries |

**Which fetch failures "never left".** Node's `fetch` reports a failure as a `TypeError("fetch failed")` whose `cause` carries a code. The SDK treats a failure as *never left this machine* only when every code found says so. An errno-style code (`ENOTFOUND`, `EAI_AGAIN`, `EAI_FAIL`, `ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`, `ETIMEDOUT`) counts only when its `syscall` is `connect` or `getaddrinfo`, because the same codes also come from an established socket after the request was written (`syscall` `read` or `write`). Always counted: `UND_ERR_CONNECT_TIMEOUT` (no connection made in time), `ERR_INVALID_URL` and the TLS certificate refusals (`CERT_HAS_EXPIRED`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `ERR_TLS_CERT_ALTNAME_INVALID`), all of which stop before the request is written. Everything else *may have left*: an errno-style code without that syscall, a reset or closed socket (`ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`), a timeout after the connection was made (`UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, `ETIMEDOUT`, and the SDK's own per-attempt timeout), a body that cannot be read, a failure with no code, or a mix of codes. When in doubt it is "may have left". `NetworkError.requestSent` is `false` only in the first case.

**Bounds.** One API request, including the sign-in or token renewal it needs and every retry and wait, never runs past **`deadline`** (default **120 seconds**). When the time left cannot cover the next wait, the client stops at once: `RateLimitError` (with `retryAfter`) after a 429, `NetworkError` with `kind` `"timeout"` after network failures, or the last 5xx as an `ApiError`. Each attempt is aborted after `timeout` (30 s) or the time left, whichever is less. Helpers that make many requests (`createCustomer`) apply the deadline to each request. Connector settle waits are not counted: they have their own `timeout` (600 s). Inside a web request, pass a smaller `deadline` (for example 10), `loginRateLimitWait: 0` and `maxRetries: 1`.

**Retry-After** counts only as plain decimal seconds, `[0-9]{1,9}` with an optional fraction (`5`, `1.5`); a date, a sign, an exponent, a space or a number of ten digits is treated as absent. `RateLimitError.retryAfter` is a number of seconds.

**Checks first.** Every helper of both layers checks its arguments, types included, before it signs in or sends anything, and before it joins the write queue (the generated methods check the JSON type of every top-level body field against the spec the same way), so a bad argument is refused at once rather than after earlier helpers finish. Bad input throws `InvalidRequestError` with no request made, so it costs no sign-in. An id that goes into a URL (a company, user, call, alert or location id) must be a non-empty string of at most 128 characters (counted as code points) that is not `.` or `..` and has no `/`, `\`, `?`, `#`, `%`, whitespace (nothing is trimmed: a leading or trailing space or newline is refused) or control character (including U+0080 to U+009F and U+FEFF); free text and numbers must be real strings of at most 200 characters. Lists passed as `teams`, `userIds` or `phrases` may be any iterable and are read once.

## Filters and validation

The API ignores parameters it doesn't know and returns unfiltered data. The SDK accepts only the documented filters and checks them **before** sending:

- An unknown filter throws `InvalidRequestError` (`FilterError` is kept as an alias).
- Dates: a `Date` or a full RFC 3339 timestamp, always sent as UTC. `2026-11-01` alone is refused; use `2026-11-01T00:00:00Z`. A `Date` passed as `dueOn` is sent as its local calendar date.
- `numbers`: at most 25, stripped to digits; a North American number with its leading 1 is sent as the last 10 digits (`+1 555-555-0142` → `5555550142`), because some numbers are stored without the 1. `locationIds`: at most 50 (longer query strings are refused before they reach the API).
- Enum values, UUIDs, page sizes (1–100) and required filters are checked.

## Errors

The error tree is the same in every SDK language:

```
IntelligenceCloudError
├─ ApiError (status, code, serverMessage, requestId, operationId)
│   ├─ AuthError (401: the API key cannot be used, code API_KEY_INVALID; or sign-in failed, or the token could not be renewed)
│   │   ├─ MfaRequiredError (the integration user's company has MFA on)
│   │   └─ PasswordExpiredError
│   ├─ ApiKeyNotAllowedError (403 API_KEY_NOT_ALLOWED: not available with an API key; operation)
│   ├─ NotFoundError (404: not found, or outside what this login can see)
│   ├─ ConflictError (409: duplicate, already active or inactive, extension held elsewhere; .extensions, .location)
│   ├─ ValidationError (400, 422)
│   ├─ RateLimitError (429; .retryAfter)
│   └─ NetworkError (status 0; .kind transport | timeout | decoding; .requestSent; the underlying error is not attached)
├─ InvalidRequestError (bad input, refused before sending; FilterError is an alias)
├─ WrongLoginError (the other kind of login is needed; the message says which)
│   └─ FrontlineRequiredError (client.intelligence asked for conversation data with an admin login)
├─ ConnectorError (a connector ended in error; .stateReason)
│   └─ ConnectorTimeoutError (a new connector did not settle in time)
├─ ExtensionMappingError (numbers not mapped; .userId, .cause)
├─ AccountError (an account helper stopped part-way; .step, .result, .cause, .find(ErrorClass))
├─ WebhookPayloadError (a webhook body is not JSON or is malformed: answer 400)
│   └─ PayloadTooLargeError (over 256 KB: answer 413)
└─ WebhookSignatureError (a webhook request's signature did not verify: answer 401; .reason)
```

- The API's different error shapes are normalised into `status`, `code` and `requestId`. The exception text (`message`) never carries the server's error text, which can echo phone numbers or names: it reads e.g. `HTTP 422 VALIDATION_ERROR (request_id …)`. The server's text is on `serverMessage`; keep it out of logs.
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

## Testing your code

The samples here use top-level `await` too: use an ES module project (`"type": "module"`) or wrap them in an async function, as shown under Quick start.

`@intelligence-cloud/sdk/testing` is a supported fake API: run your code and CI with no account and no network. `api.client({ role: "admin" | "user", ...options })` returns a real `Client` wired to it.

```js
import assert from "node:assert/strict";
import { AccountError, ValidationError } from "@intelligence-cloud/sdk";
import { FakeAPI } from "@intelligence-cloud/sdk/testing";

const person = { email: "sam.ortiz@example.com", firstName: "Sam", lastName: "Ortiz" };

export async function testAddsABaseUser() {
  const api = new FakeAPI();
  const seeded = await api.seedCustomer();                 // "Riverbend Auto Group": fictional data
  const admin = api.client({ role: "admin" });
  const team = seeded.customer.teams[0];
  const member = await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" });
  assert.equal(member.license, "base_user");
  assert.ok(api.writes.some(([method, path]) => method === "POST" && path === `/companies/${seeded.companyId}/users`));
  assert.equal(api.faNumbers(team.locationId).at(-1), "2109");
  const start = api.requests.length;
  await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" });
  assert.deepEqual(api.writesSince(start), []);             // safe to re-run
}

export async function testReadsTodaysCalls() {
  const api = new FakeAPI();
  const ids = api.seedCalls(3);
  const briefs = await api.client({ role: "user" }).conversations.calls();
  assert.deepEqual(briefs.map((b) => b.id), ids);
  assert.ok(briefs[0].callerNumber.startsWith("***"));
}

export async function testResumesAfterAStop() {
  const api = new FakeAPI();
  const seeded = await api.seedCustomer();
  const admin = api.client({ role: "admin" });
  const team = seeded.customer.teams[0];
  api.failWrite(2);                                         // the second write of the next call fails
  const err = await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" }).catch((e) => e);
  assert.ok(err instanceof AccountError && err.find(ValidationError));
  const again = await admin.accounts.addBaseUser(seeded.customer, person, { team, line: "2109" });
  assert.equal(again.userId, err.result.userId);            // running it again continues
}
```

| `FakeAPI` | Does |
|---|---|
| `new FakeAPI({ connectorOutcome = "active", role = "admin", strict = true })` | A new, empty fake |
| `client({ role?, asUser?, apiKey?, ...clientOptions })` | A real `Client` (role "admin" or "user"); waits do not sleep unless you pass `sleep`. `fetch` is refused. `apiKey`: a client that signs in with an API key (`FAKE_API_KEY`, `newApiKey()`, or any key with a valid shape and checksum). With no role, or role "admin", it acts as the reseller admin, whatever role the fake was given. With role "user" it is a frontline user's own key and acts exactly as that person, conversation data included; add `asUser` for a seeded person (`asUser` without role "user" throws). Deactivating that person, or their company, revokes the key for good, as on the platform: it answers 401 `API_KEY_INVALID`, and reactivating does not bring it back. One key belongs to one login: giving it to another throws `InvalidRequestError`. The fake refuses what the platform refuses for any key (`ApiKeyNotAllowedError`), and `FAKE_REVOKED_API_KEY` answers 401 `API_KEY_INVALID`. Clients the fake builds with an email and password emit no deprecation warning. `asUser` (role "user"): the id or email of a seeded person, so their calls, alerts, tasks and Insights Hub access follow their license and teams; clients for the same person share that login's sessions |
| `newApiKey()` | A new fictional API key with a valid shape and checksum, for a second login: `client({ apiKey: api.newApiKey(), role: "user", asUser })` |
| `await seedCustomer({ teams = 1, people = true })` | Riverbend Auto Group through the account layer: teams, Management, two Base Users per team, one manager. Returns `SeededCustomer` (`customer`, `companyId`, `baseUsers`, `managers`, `people`: `SeededPerson` with `userId`, `email`, `license`, `teams`, `lines`) |
| `seedCalls(n = 3, { locationId, day, alerts = true, tasks = true, recording = false, topics = false })` | Fictional calls with details, tasks and alerts (555-01xx numbers), each reaching a seeded Base User's line in turn. `recording: true` adds a recording link (example.com, expires in two hours); `topics: true` fills topic volumes and rising topics. Returns the call ids, newest first |
| `connectorOutcome` | `"active"`, `"connected"`, `"error"` or `"stuck"` (never settles) for connection attempts made after it is set (a connector created or restarted later); it does not change connectors already waiting |
| `settleConnector(connectorIdOrLocation, outcome = "active")` | Settle connectors that are waiting: the one with this id, or every waiting one at this location ("active", "connected" or "error") |
| `failNext({ status, network, signIn, method, path, retryAfter, afterProcessing })` | The next matching request fails once: the next sign-in answers `signIn: "mfa_required"`, `"password_expired"` or `"invalid_credentials"`; or an HTTP status, or `network: "connect"` (never left), `"read_timeout"`, `"write_timeout"` or `"reset"` (the request may have left) or `"undecodable"` (an answer that cannot be read). Each raises the error Node's fetch gives for that failure; `requestSent` is false only for "connect". A status answers **before** the platform acts (a renewal's refresh token is not used); with `afterProcessing: true` the platform acts first (the token is rotated), as a gateway error after processing would. A network failure other than "connect" on a renewal has used its token |
| `failWrite(nth = 1, status = 400)`, `networkDown(down = true)`, `rateLimit(count = 1, retryAfter = 1)`, `expireAccessTokens()` | Simpler knobs: the nth write fails; no network; 429s; every access token expires (the next call renews) |
| `requests`, `writes`, `writesSince(start)`, `count(method, pathRegex)`, `resetLog()`, `authLog` | The request log: **every** request the fake received, including those a knob answered, each with `answer` (the HTTP status, or `"network:connect"` and the like), so retries can be counted. Sign-in and renewal attempts are in `authLog` ("login", "refresh", and "refresh_reused" when a used refresh token was sent again, which ends every session of that login, as on the platform) |
| `products(uid, lid)`, `numbers(uid, connectorId?)`, `faNumbers(lid)`, `ihNumbers(lid)`, `groupMembers(lid, name)` | State to assert on |

That table is the whole supported surface; anything else on `FakeAPI` starts with an underscore (or is the client's wiring) and may change.

**Strict mode** (`strict: true`) answers with the API's error shape when a request is not what the published spec defines: an unknown path or method (404); an unknown query parameter, or a query value of the wrong type (whole number, true/false), outside its enum or range, or not in its format (uuid, date-time) (400); a body missing a required top-level field, carrying a top-level field the spec does not define, or with a top-level value of the wrong JSON type, outside its enum or not in its format, including each item of a top-level list (422). Formats are the ones the spec names: a whole number is `-?(0|[1-9][0-9]*)`, a date is `YYYY-MM-DD` and a real calendar day, a date-time has seconds, a `T` and `Z` or `±HH:MM` and a real calendar time, a uuid is all lower case or all upper case with hyphens. The spec lists only `netsapiens` as a connector type, so strict mode refuses any other (`strict: false` lets one through). It does **not** check nested objects, rules that join several fields, or how the platform searches and sorts, and it can only refuse what the spec states. Code that passes against it still needs one run against a test company before release.

## Upgrading from 0.5

- Nothing breaks. `FirstAlertEvent` gains `rules`, `recipient`, `content` and `restricted`; the After Call event type gains the optional `recipient` and `content`. Bodies without them read as before (no rules, no recipient, `"full"`). New: `isRestricted(event)`.
- `getFirstAlertWebhook`, `setFirstAlertWebhook`, `testFirstAlertWebhook` (on the client and `client.intelligence`) and `firstAlert.testFirstAlertWebhook` and `firstAlert.setWebhookUrl` are deprecated: each emits a `DeprecationWarning` (`IC_FIRST_ALERT_WEBHOOK`) once per process. Once your platform has First Alert on the webhook routes, move to a location webhook carrying `first_alert_triggered`; they are removed no sooner than 90 days after the notice, in a new major SDK version. The monitored-number helpers are unchanged.
- New: personal webhooks (`listUserWebhooks`, `createUserWebhook`, `listMyWebhooks`, `createMyWebhook`). A refused owner is `ValidationError` with code `WEBHOOK_OWNER_NOT_ELIGIBLE`.

## Upgrading from 0.4

- Nothing you use today changes. `getAfterCallWebhook`, `setAfterCallWebhook` and `testAfterCallWebhook` (and `webhooks.getAfterCallWebhook`, `saveAfterCallWebhook`, `testAfterCallWebhook`) are deprecated: they keep working until at least 5 April 2027, and each emits a `DeprecationWarning` (`IC_AFTER_CALL_WEBHOOK`) once per process. Once outbound webhooks are on for your platform, move to `client.webhooks.listLocationWebhooks` / `createLocationWebhook` / `updateWebhook` / `testWebhook`; your existing After Call webhook is already listed there, with its signing secret.
- When signing is on, verify each delivery with `verifyWebhook` and de-duplicate on `webhook-id`.
- New error: `WebhookSignatureError` (`reason`).

## Upgrading from 0.3

- Sign in with an API key: `new Client({ apiKey: process.env.IC_API_KEY! })`, or `new Client()` to read `IC_API_KEY`. Delete the stored password, and stop passing a `tokenStore` (it is refused with a key). Ask for the password login to be deactivated.
- Email and password sign-in still works and emits a `DeprecationWarning` once per process. It is retired on 31 March 2027 and removed in the release after that.
- `CustomerSpec.mfaOff` is deprecated. With a key it throws `ApiKeyNotAllowedError` before anything is sent; leave it out.
- New error: `ApiKeyNotAllowedError` (403 `API_KEY_NOT_ALLOWED`). With a key, a 401 is `AuthError` with `code: "API_KEY_INVALID"` and is never retried.
- `client.products.listProducts()`, `client.connectors.listConnectorTypes()` and `client.companies.getCompaniesMfaSummary()` are not available with an API key.
- Testing: `api.client({ apiKey: FAKE_API_KEY })`.

## Upgrading from 0.2

- **Connectors in account helpers:** a connector that does not settle, or ends in error, arrives as `AccountError` (step `"connectors"`) whose cause is `ConnectorTimeoutError` or `ConnectorError`, once everything else is built. A 0.2-style `catch (e instanceof ConnectorTimeoutError)` around `addTeam` no longer catches it:

```ts
try {
  await admin.accounts.addTeam(customer, team, connector);
} catch (err) {
  if (!(err instanceof AccountError)) throw err;
  if (err.find(ConnectorTimeoutError)) {      // still settling: run addTeam again later
    // ...
  } else if (err.find(ConnectorError)) {      // ended in error: check stateReason, fix the key, run again
    // ...
  } else throw err;
}
```

  The settle timeout is `ConnectorSpec.timeout` (600 s). The client's `timeout` and the `{ timeout }` option of the low-level `connectors.createConnector`, `reactivateConnector` and `deactivateConnector` methods apply only to those methods and HTTP attempts.
- `Deduplicator.isDuplicate` is gone: `seen(event)` checks, `remember(event)` records after your write (see "Receiving the After Call webhook").
- A line with a space or a dash is refused before sending; `conversations.teams()` lists Management last.
- See `CHANGELOG.md` for every breaking change.

## Running helpers from more than one process

Within one client, the helpers that write run one at a time (each waits for the one before). Across clients and processes nothing serialises them: account helpers read, merge and write whole lists, so two of them changing the same customer at once can each read the old list and write back their own version, and one change is lost; two runs of `createCustomer` for a new customer can create it twice. Run at most one account helper per customer at a time. On one machine, a lock file is enough:

```js
import { open, unlink } from "node:fs/promises";

export async function withCustomerLock(companyId, fn) {
  const path = `/tmp/ic-customer-${companyId}.lock`;
  for (;;) {
    try {
      const handle = await open(path, "wx");               // fails while another process holds the lock
      await handle.close();
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      await new Promise((r) => setTimeout(r, 200));         // wait for the other process
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(path);
  }
}

await withCustomerLock(companyId, () => admin.accounts.addBaseUser(companyId, person, { team, line: "2101" }));
```

A process that dies while holding the file leaves it behind: delete a lock file older than your longest helper run. Across several machines, use your own database with a lock table keyed by company id: insert the row if it is missing, then lock that row inside a transaction that wraps the helper call. The statements are ordinary SQL (`INSERT ... ON CONFLICT DO NOTHING` or your database's insert-if-missing, then `SELECT ... FOR UPDATE`); `db.transaction` stands for your client's transaction wrapper:

```js
// create table customer_locks (company_id text primary key)
export async function withCustomerLock(db, companyId, fn) {
  return db.transaction(async (tx) => {
    await tx.run("INSERT INTO customer_locks (company_id) VALUES (?) ON CONFLICT (company_id) DO NOTHING", [companyId]); // insert if missing
    await tx.run("SELECT company_id FROM customer_locks WHERE company_id = ? FOR UPDATE", [companyId]); // waits for any other holder
    return fn(); // the row stays locked until the transaction ends
  });
}
```

Keep the helper call short enough for your transaction timeout. For a new customer, lock on a key you already have (your own account id) until `createCustomer` returns and you have stored `companyId`.

## How many requests

Measured against `@intelligence-cloud/sdk/testing` with a fresh client (one `GET /me` included, sign-in not counted); a test pins these numbers. The published limits are **5 requests a second per user, bursts of 20, and 50,000 a day per company**.

| Helper | 1-team customer | 10-team customer |
|---|---|---|
| `createCustomer` (first run, one team) | 34 | 34 |
| `addTeam` (the 2nd team; the 10th team) | n/a | 23; 23 (241 for all ten teams) |
| `createCustomer`, re-run | 18 | 18 |
| `addBaseUser` (customer passed as a company id) | 36 | 90 |
| `addBaseManager` (on every team, Customer object) | 32 | 158 |
| `activateAlerts` (Customer object; company id), rules off before the call | 15; 21 | 105; 120 |
| `setAlerts` (both phrase alerts, Customer object) | 8 | 62 |
| `syncLines` (Customer object; company id) | 11; 19 | 65; 100 |
| `licenseReport` (Customer object; company id) | 8; 16 | 35; 70 |
| `calls` (one page) | 2 | 2 |
| `brief` | 3 | 3 |

A helper given a company id reads the whole layout first (for a 1-team customer 9 requests: the company, its locations, and each location's groups, rules and connectors, plus the domains); given a `Customer` object it reads only the location list it checks the object against (1 request), plus the groups and rules of each team whose ids it uses (2 per team), so a stale object cannot send a write to the wrong group or rule (a helper that needs a group the team no longer has stops with `InvalidRequestError` before its first write), and passing the object saves 8 requests on a 1-team customer and 35 on a 10-team one for `syncLines` and `licenseReport`. **Worked total:** setting up a ten-team customer end to end with a `Customer` object (create, nine `addTeam`, both phrase alerts, one manager per team, three Base Users per team, activate) takes **2,497 requests**, about **8.3 minutes** at 5 requests a second (a test pins it). If a team was added or stopped elsewhere the object is refreshed in place (`refreshedAt` says when it was last checked). The counts assume a freshly seeded customer with two Base Users per team and one manager, alert rules off before `activateAlerts`, a connector that settles at its first check, and the customer passed as an object to `addTeam`. **Each further 10 seconds a new connector takes to settle adds one request per connector** (one status check). At 5 a second a 10-team `addBaseManager` takes about 30 seconds; the client's retries absorb short 429 bursts.

## Examples

The examples are in the source download and the source repository, not in the npm package. Each uses the fictional customer Riverbend Auto Group.

| File | Shows | Sign-in |
|---|---|---|
| `examples/node/basic.mjs` | Sign in, count calls, read one | user (a frontline user's own key) |
| `examples/node/create-customer.mjs` | Create a customer, add a Base User and a Base Manager, switch the alerts on (dry run unless `--apply`; phrase lists from the files in `IC_THREAT_PHRASES_FILE` and `IC_UPSET_PHRASES_FILE`, optional) | administrator |
| `examples/node/webhook-receiver.mjs` | A signed After Call receiver on `node:http`: raw body, `verifyWebhook`, de-duplicate on `webhook-id`, parse, store | none (the webhook's signing secret) |
| `examples/node/manage-webhooks.mjs` | List and create a location's webhooks, replace the signing secret (written to a file, never printed), test, list failed deliveries, resend | administrator |
| `examples/node/my-day.mjs` | A person's day: today's call briefs, open tasks and alerts, with masked numbers and no content in logs | user (the person's own key) |
| `examples/nextjs` | An After Call and a First Alert receiver (parse, check, upsert, remember, respond) and a calls page | user (worker) |
| `examples/after-call-sample.json` | A sample After Call event for local tests | none |

Administrator examples read `IC_API_KEY`. The others read `IC_USER_API_KEY`, a frontline user's own key; without it they read `IC_USER_EMAIL` and `IC_USER_PASSWORD` (deprecated).

## Secrets

Never log API keys, access or refresh tokens, passwords, phone-system keys, webhook signing secrets (`whsec_…`), webhook URLs or recording links. The SDK removes Intelligence Cloud API keys (`icl_…`) from every error message it produces, and the key is not printed with the client. The SDK logs nothing and never returns the one-time sign-in link the API can include when a user is created. A connector's key is sent once and never kept: it is hidden from `JSON.stringify`, `console.log` and `String()` on `ConnectorSpec`, and it is not in any error message. A `RecordingLink` hides its URL the same way.

## Build from source

```bash
npm run typecheck && npm run build
```

## Support

Support: support@tresic.cloud. Security reports: security@tresic.cloud.

Intelligence Cloud SDK Licence. Copyright (c) 2026 Creo Solutions, Inc. d/b/a Tresic. Partners, their customers and contractors working for either may use, copy, modify and distribute the SDK solely to access Intelligence Cloud. Use of the API is governed by the Intelligence Cloud API and SDK Terms (https://docs.intelligence.cloud/terms/api) and your agreement with Tresic or your provider. Provided as is. See `LICENSE`.
