# Changelog

## 0.6.0 (unreleased)

### What changed for callers

First Alert on the webhook model, and personal webhooks (IDB-3510; platform IDB-3067). Nothing breaks: older First Alert bodies parse as before, and the First Alert configuration's webhook methods keep working and now warn.

- **First Alert events:** `FirstAlertEvent.rules` lists every rule that fired, highest priority first, as `FirstAlertRule` (`id`, `name`, `priority`, `matched`: the conditions that matched; empty when the body has none). `FirstAlertEvent.recipient` is `{ userId }` on a personal webhook's event and `null` on a location webhook's. `FirstAlertEvent.content` is `"restricted"` for a personal webhook of a company whose email content policy is restricted (no names, numbers, matched conditions, sentiment, summary, keywords or topics) and `"full"` otherwise; `.restricted` is the same as a boolean. None of them is enumerable, so printing and JSON still show only the alert id and time. `alertId`, `rule` (from `alert.rule_name`), `locationId`, `callId`, `timestamp` and the delivery key are unchanged.
- **After Call events:** the event type gains the optional `recipient` (`{ user_id }`) and `content` (`"restricted"`), which `parseAfterCallEvent` now keeps. A location webhook's event and its delivery key are unchanged. New `isRestricted(event)` for either event.
- **Personal webhook methods on `client.webhooks`:** `listUserWebhooks(locationId, userId)` and `createUserWebhook(locationId, userId, body)` (an admin, for a person at their location; an API key may call them), and `listMyWebhooks()` and `createMyWebhook(body)` (`/me/webhooks`: the signed-in person only; with an API key the client throws `ApiKeyNotAllowedError` before sending). They return the same webhook model as `listLocationWebhooks` / `createLocationWebhook`. A person who is not a frontline user is refused with `ValidationError`, code `WEBHOOK_OWNER_NOT_ELIGIBLE` (422), on create and on `updateWebhook(..., { enabled: true })`.
- **Deprecated:** `getFirstAlertWebhook`, `setFirstAlertWebhook`, `testFirstAlertWebhook` (on the client and `client.intelligence`), `client.firstAlert.testFirstAlertWebhook` and `client.firstAlert.setWebhookUrl` emit a `DeprecationWarning` (`IC_FIRST_ALERT_WEBHOOK`) once per method per process, naming the replacement (a location webhook carrying `first_alert_triggered`, and `testWebhook`); `quietDeprecations` silences them. The `webhook_url` field of the First Alert configuration is deprecated; the configuration methods stay for the monitored numbers. Removed no sooner than 90 days after the notice, in a new major SDK version. `accounts.offboardCustomer` keeps using the old routes without a warning.
- The bundled spec (docs IDB-3507) adds the four personal webhook operations, the `first_alert_triggered` event schema (rule `priority` `critical`, `high`, `medium` or `low`; call `direction` `inbound`, `outbound`, `internal`, `missed`, `forwarded` or `unknown`; the parser passes values through as sent) and the After Call event's `recipient` and `content`, and marks `testFirstAlertWebhook` deprecated.
- README "Personal webhooks", "Receiving the First Alert webhook" and "Upgrading from 0.5".

## 0.5.0 (2026-12-21)

### What changed for callers

Outbound webhooks (IDB-2901): signed deliveries, signing secrets, a delivery log and resend. Nothing you use today changes; the new routes answer 404 until outbound webhooks are switched on for your platform.

- **`verifyWebhook(body, headers, secret, { toleranceSeconds, now })`** checks a delivery's Standard Webhooks signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`) with no network call, and resolves to the `webhook-id`: the same on every retry and resend, so de-duplicate on it. Pass the raw body (string, `Uint8Array`/`Buffer` or `ArrayBuffer`) and a `Headers` object or Node's `req.headers`. The secret is `whsec_…` (the prefix is optional), or a list during a switch; a delivery may carry two signatures and either may match. A `webhook-timestamp` that is not plain digits (a leading `+` or `-`, `-0` too) is refused as `invalid_timestamp`, as the platform's own check does. Constant-time comparison; timestamp tolerance 300 seconds by default (`WEBHOOK_TOLERANCE_SECONDS`), below 1 is refused. Uses Web Crypto, so it runs in Node 20+ and edge runtimes. Tested against the published Standard Webhooks vector and the platform's signing-library cases (`tests/unit/fixtures/webhook_signature_vectors.json`).
- **New `WebhookSignatureError`** (an `IntelligenceCloudError`; answer 401) with `reason`: `missing_headers`, `invalid_timestamp`, `timestamp_too_old`, `timestamp_too_new`, `no_matching_signature`. A secret that is not `whsec_` + base64, a parsed body or bad options throw `InvalidRequestError`. No message contains a secret or a signature.
- **New `client.webhooks` methods:** `listLocationWebhooks`, `createLocationWebhook` (the reply carries the first `signing_secret`), `getWebhook`, `updateWebhook`, `deleteWebhook`, `listWebhookSigningSecrets`, `createWebhookSigningSecret` (the replaced secret keeps signing for 24 hours, in `previous`), `getWebhookSigningSecret`, `testWebhook`, `listWebhookDeliveries` / `iterWebhookDeliveries` (cursor pages, `status` filter), `getWebhookDelivery` (with its attempts) and `resendWebhookDelivery`. Webhook create, the test send and resend are POSTs and are never retried after a 5xx or a lost answer. `createWebhookSigningSecret(webhookId, { idempotencyKey? })` sends an `Idempotency-Key` (a new UUID unless you pass one, reused on every try; a key you pass must be non-blank, with no control characters: `InvalidRequestError` otherwise, nothing sent) and is retried: when the API answers `409 SECRET_ALREADY_CREATED` (an earlier try made the secret), it reads and returns that secret, only when the reply's `Location` is `/webhooks/{this webhookId}/signing-secrets/{a UUID}` (otherwise the `ConflictError` is thrown). `ConflictError.location` carries the reply's `Location` header (null when there is none).
- **Deprecated, still working:** `getAfterCallWebhook`, `setAfterCallWebhook`, `testAfterCallWebhook` (on the client and `client.intelligence`) and `client.webhooks.getAfterCallWebhook`, `saveAfterCallWebhook`, `testAfterCallWebhook`. Their routes keep answering until at least 5 April 2027 (`Sunset: Mon, 05 Apr 2027 00:00:00 GMT`). The TSDoc names each replacement, and each method emits a `DeprecationWarning` (code `IC_AFTER_CALL_WEBHOOK`) the first time it is called in a process, naming its replacement and the date, as the Python and PHP SDKs do. `accounts.offboardCustomer` still pauses the webhook through the old route, without warning.
- README: "Outbound webhooks: signing secrets and the delivery log", "Verifying a signed delivery", "Upgrading from 0.4". Examples: `examples/node/webhook-receiver.mjs` (a signed receiver on `node:http`) and `examples/node/manage-webhooks.mjs`.
- `scripts/generate.mjs` writes `@deprecated` (with `x-replaced-by`) on the wrappers of deprecated operations.

A frontline user can now own an API key (IC story IDB-3397). The key acts exactly as that person, conversation data included.

- **Conversation reads work with a frontline user's own API key.** `new Client({ apiKey })` with a frontline user's key works with `client.conversations` and `client.intelligence` (calls, transcripts, tasks, alerts, Insights); their role check passes. No code change was needed: the role check reads the key's role from `/me`. Admin and reseller keys still get no conversation data (`WrongLoginError`, `FrontlineRequiredError`).
- **Testing module.** `FakeAPI.client({ apiKey, role: "user", asUser? })` builds a frontline user's key client: it acts as that seeded person, or as a frontline login with no `asUser`, with no sign-in. A key with no role (or role "admin") is still the reseller admin, whatever role the fake was given. New `api.newApiKey()` gives a second login its own key; one key belongs to one login, and giving it to another throws `InvalidRequestError`. A valid key the fake never gave to a login still acts as the reseller admin. Deactivating a seeded person, or their company, revokes their keys for good, as on the platform: 401 `API_KEY_INVALID`, and reactivating does not bring them back. `asUser` without role "user" throws. For tests: `api.client({ apiKey: api.newApiKey(), role: "user", asUser })`.
- **Wrong-login messages name API keys.** The same words in every SDK. `WrongLoginError` for the conversation helpers: "Conversation helpers need a user login: a frontline user's own API key (the person whose calls, tasks and alerts you want), or their sign-in." For the account helpers: "Account helpers need an administrator login: create the client with an administrator's API key." `FrontlineRequiredError`: "... needs a frontline_user login, such as a frontline user's own API key; admin logins get empty lists." The fake's key-reuse refusal: "This API key already belongs to another login in this fake; use api.newApiKey() for a second one."
- README, examples and doc comments: conversation reads use a frontline user's own key (`IC_USER_API_KEY` in the examples); a frontline user creates it on the web app's API Keys page while signed in, and an integration user creates its own the same way. Email and password still work, deprecated, until 31 March 2027. The README customer sample no longer passes `mfaOff: true`, which an API key refuses.

## 0.4.1 (2026-12-12)

### What changed for callers

The three SDKs now behave the same way with an API key.

- **`ApiKeyNotAllowedError.operation`** names the refused request as `"<METHOD> <path template>"`, for example `"PATCH /companies/{companyId}"`, as in Python and PHP.
- **Requests no key will ever make are refused before sending:** `getCompaniesMfaSummary` and `mfa_enforced` on `updateCompany` throw `ApiKeyNotAllowedError` with no request made. They used to be sent and refused by the platform. The product list and the connector types are still sent, so they work once the platform opens them to keys.
- **`logout()` on a client with an API key throws `InvalidRequestError`.** It used to return without doing anything. A key is revoked in the app, not signed out.
- Documentation: `ApiKeyNotAllowedError` and the README no longer list security settings among the requests no key may make. A key may read a company's security settings (`getCompanySecuritySettings`); changing them is not part of the published API.

## 0.4.0 (2026-12-12)

### What changed for callers

- **API key sign-in.** `new Client({ apiKey })`, or `new Client()` with the key in `IC_API_KEY`. The key is sent as `Authorization: Bearer <key>` on every request; there is no sign-in call, token or renewal. The key's shape and checksum are checked before anything is sent (`InvalidRequestError`, which never contains the key). `apiKey` with `email` or `password`, or with a `tokenStore`, is refused. `client.authMethod` is `"api_key"` or `"password"`. `logout()` does nothing with a key.
- **A 401 with a key is final.** `AuthError` with `code: "API_KEY_INVALID"`; the SDK neither retries it nor signs in. A 503 is retried as before.
- **New `ApiKeyNotAllowedError`** (an `ApiError`, 403 `API_KEY_NOT_ALLOWED`) for requests not available with an API key. Its message names the operation as `<METHOD> <path template>`, never the filled path.
- **Email and password sign-in is deprecated** and will be retired on 31 March 2027. It still works; the client emits one `DeprecationWarning` (`IC_PASSWORD_SIGN_IN`) per process. Conversation reads keep using a frontline user's email and password until API keys for conversation data are available.
- **`CustomerSpec.mfaOff` is deprecated.** With a key it throws `ApiKeyNotAllowedError` before anything is sent; with a password it works and warns once (`IC_MFA_OFF`).
- **Keys never appear in error text.** Every error message and server message the SDK produces has `icl_` keys replaced (`icl_live_<lookup id>_[REDACTED]`); credentials are not printed with the client.
- **Testing module.** `FakeAPI.client({ apiKey })` builds a key client that acts as the reseller admin; `FAKE_API_KEY` and `FAKE_REVOKED_API_KEY` (401 `API_KEY_INVALID`). With a key the fake refuses what the platform refuses: `/auth/*`, the product list, the connector types, the companies' MFA summary and switching MFA off, setting `mfa_enforced` on a company. The fake's own email and password clients emit no deprecation warning.
- `MfaRequiredError` now reads "Integration users need MFA off for their company, or use an API key."
- Shared vectors: `api_key_vectors.json` (valid and invalid keys).
- The live suite runs with `IC_API_KEY` when it is set.
- README: "Credentials" starts from an API key; "Upgrading from 0.3"; support at support@tresic.cloud.

## 0.3.0 (2026-12-01)

The TypeScript SDK matches the Python reference for 0.3.0.

### What changed for callers

- **Bad input never reaches the network.** Every helper of `client.accounts` and `client.conversations` checks its arguments, types included, before it signs in or sends anything. A 40-day window, `limit: 500` or `alerts({ status })` throw `InvalidRequestError` with no request made, even with the network down, and cost no sign-in. `teams`, `userIds` and `phrases` may be any iterable and are read once.
- **Token renewal never resends a refresh token that may have been used.** It is sent again only after a 429 or a failure where the request provably never left this machine; after a 5xx, a failure after the request left, or an unreadable answer the client signs in instead. Sending a used refresh token ends every session of the login. Which `fetch` failures count as "never left" is written in the README ("Retries"): the codes `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`, `UND_ERR_CONNECT_TIMEOUT`, `ERR_INVALID_URL` and the TLS certificate refusals; everything else may have left.
- **`new Client({ deadline: 120 })`** bounds one API request, with its sign-in, renewal, retries and waits; when the time left cannot cover the next wait it stops at once (`RateLimitError`, `NetworkError` kind `"timeout"`, or the last 5xx). Each attempt is aborted after `timeout` or the time left. `clock` and `sleep` replace the clock and the wait in tests.
- **One retry policy, written down** (README "Retries"). 0.2.0 did not retry sign-in at all: network failures and 5xx are now retried on sign-in too, and on token renewal when the request never left. A 429 whose `Retry-After` is longer than the wait limit throws `RateLimitError` at once with `retryAfter` (a sign-in 429 with `Retry-After: 120` used to wait 60 seconds and then fail). User creation keeps retrying with its idempotency key.
- **One error tree in every SDK language** (README "Errors"). New `NetworkError` (an `ApiError` with status 0; `kind`, `requestSent`; the underlying error is not attached). `ConnectorTimeoutError` is a `ConnectorError`; `FrontlineRequiredError` is a `WrongLoginError`. `AccountError.find(ErrorClass)` returns the first error of that class in the cause chain: a clashing line is `AccountError` → `ExtensionMappingError` → `ConflictError`. `AccountError<T>` carries the helper's result type.
- **Events: store by call id and upsert.** A later After Call delivery for the same call can carry newer data. `Deduplicator.seen(event)` only checks whether this exact delivery (event type, location, call id and the SHA-256 of the canonical JSON body) was remembered; `Deduplicator.remember(event)` records it and is called after your durable write, so a delivery whose storage failed is processed when it is retried. Both take an event, a parsed body or the raw body; a plain id is refused. `upsertKey(event)` (also `Deduplicator.upsertKey`) returns the call id (or alert id) to store under. The keys are the same text as the Python SDK's for the same event. The README receiver sections and the Next.js examples follow this order: parse, answer 2xx if seen, upsert, remember, answer 2xx; on a storage failure answer 5xx without remembering.
- **First Alert payload is not final.** `parseFirstAlertEvent` accepts any id of letters, digits, `-` and `_` up to 128 characters, kept as sent (it used to accept only UUIDs and lower-case them); the first of `alert_id`, `alert.id`, `id` that is present decides, and a top-level `alert_id` that is not a string is an error; `raw` holds the whole payload.
- **`@intelligence-cloud/sdk/testing`**: a supported fake API for your tests and CI (ESM and CommonJS, with types; not part of the main bundle). `FakeAPI.client({ role })`, fictional seed data (`seedCustomer`, `seedCalls`), failure knobs (`connectorOutcome`, `failNext` for each HTTP and network failure, `failWrite`, `networkDown`, `rateLimit`, `expireAccessTokens`), a request log and `authLog`, refresh-token reuse that ends every session as on the platform, and strict refusal of requests the published spec does not define, including query value types, enums and formats, and the JSON types of top-level body fields. README "Testing your code" lists the whole supported surface and its examples run as a test.
- **Review round: stricter and safer.** A path argument of `..`, `.` or one with `/`, `\\`, `?`, `#`, `%`, whitespace or a control character, or over 128 characters, is refused before any request (a `..` used to rewrite the URL). Free text and numbers must be real strings of at most 200 characters. Delivery keys hash the RFC 8785 (JSON Canonicalization Scheme) text of the projected event; lone surrogates, repeated object keys, non-UTF-8 bytes and non-finite numbers are refused (also by both parsers); integers beyond 2^53 collapse by rule. The After Call parser refuses exactly a missing or wrongly typed required field. Retry-After counts only as `[0-9]{1,9}(.[0-9]+)?` seconds. A failed `fetch` counts as "never left" only when its errno code comes with `syscall` `connect` or `getaddrinfo`. Account helpers refuse a bad argument before they join the write queue. A Customer object is checked against one live read of the company's locations (and re-read in full, in place, when it differs), group and rule ids come from a live listing of each team a helper uses them on, a Customer carrying another company's location is refused, and `Customer.refreshedAt` says when it was last checked. Every error class carries a `Symbol.for` brand, so `instanceof` works between the ESM and CommonJS copies of the package. `@intelligence-cloud/sdk/testing` type-checks under `moduleResolution` node, node16 and bundler (`typesVersions`). The fake: formats and enums are checked as the spec states them (`netsapiens` is the only connector type), `failNext` answers before the platform acts unless `afterProcessing: true`, the request log and every printed form mask keys and passwords. Request counts for a Customer object grow by the live reads (the table in the README).
- **Final check.** Helpers that write check for the groups they need on a live listing before their first write (`addBaseManager`, `addIntegrationUser`, `changeLicense` to a Base Manager, `moveUser` of a manager, `setAlerts`), as in Python: a missing group is an `InvalidRequestError` with no write. Unknown events are keyed `unknown:<hash>`. Bodies nested more than 64 levels, and `call.id`, `location_id` and alert ids that are not plain ids, are refused (nothing is trimmed). The path pattern refuses C1 controls and U+FEFF and counts code points. Every top-level body field is type-checked against the spec before sending (enums are left to the API, so a new connector type needs no SDK release). Sign-in is not retried after a failure that may have left. A deadline with less than 5 ms left stops before sending. The fake masks webhook paths in its log and reads `2.5e1` as a float.
- **Closing round.** Request counts equal the Python SDK's in every row (no connector-type list read before a connector write, a team read in the same call is not listed again, `licenseReport` reads the location list once); a connector type no list names is passed to the API, which judges it. Shared vectors version 3 (six files) are asserted entry by entry, including path arguments; a body that carries a bad `alert_id` is refused, not treated as an unknown event.
- **Connect failures.** A refused connection to `localhost` (Node's AggregateError, whose attempts carry the syscall) is now read as "never left": `requestSent` is false, sign-in is retried and a refresh token is sent again. The fake's `failNext({ network })` kinds produce the error shapes Node's fetch gives (connect: ECONNREFUSED with syscall connect; read_timeout: HeadersTimeoutError; write_timeout: SocketError; new `reset`: ECONNRESET). The README says the samples use top-level `await`.
- **Developer round (ported from the Python SDK).** Testing module: `client({ asUser })` signs in as a seeded person (calls, alerts, tasks and Insights Hub follow their license and teams; two clients for one login share its sessions), `seedCustomer()` returns `people`, `seedCalls({ recording, topics })`, `connectorOutcome` applies to connection attempts made after it is set, `settleConnector`, `failNext({ signIn })`, `requests` logs every request with its `answer`, `authLog` logs every sign-in and renewal attempt, non-strict mode lets an unlisted connector type through. Lines must be the whole value `\+?[0-9*#]{1,32}`. `addBaseUser` and `addBaseManager` report all of the person's teams. `conversations.teams()` lists teams first (name order) and Management last. `isOlder(event, stored)` and the receiver flow parse, seen, compare, upsert, remember (equal timestamps: the later arrival wins). A connector found still settling when a helper runs again is checked again and restarted once. The result types are also exported under the Python names (`AlertActivation`, `NoManagerTeam`, `LineSyncReport`, `TeamLines`, `LineDiff`, `RemovalSummary`, `OffboardSummary`). README: "Upgrading from 0.2", `sleep` and `clock` as test hooks, `setAlerts` and the ten-team total in the request table. Shared vectors version 4: `fake_behaviour_vectors.json` (21 scenarios) and `line_vectors.json`.
- Connector waits count the check intervals as well as the clock, so a replaced `sleep` (tests) cannot spin for the whole timeout.
- README: "Retries" with worst-case blocking time and the fetch failure mapping, "Testing your code", "Running helpers from more than one process" (with Node recipes), "How many requests" (pinned by a test, the same numbers as the Python SDK), the error tree, the examples table. SDK documentation links point to the SDK pages (https://docs.intelligence.cloud/sdk/, /sdk/quick-start, /sdk/reference, /sdk/events, /sdk/configuration, /sdk/downloads, /sdk/testing); API links stay https://docs.intelligence.cloud/api and https://docs.intelligence.cloud/reference. The examples ship in the source download, not the npm package, and the README says so.
- Examples use one fictional customer, Riverbend Auto Group, and the variables `IC_ADMIN_EMAIL` / `IC_ADMIN_PASSWORD` and `IC_USER_EMAIL` / `IC_USER_PASSWORD`. `examples/node/create-customer.mjs` read a result field that does not exist (`skipped`); it now reads `noManager`.
- `Conversations.window()` is marked internal.

### Breaking changes

| 0.2.0 | 0.3.0 |
|---|---|
| `Deduplicator.isDuplicate(id)` (and `seen(id)`) checked and recorded in one call, keyed on the call id | Removed, with no alias: `seen(event)` checks, `remember(event)` records after your write. A plain id throws `InvalidRequestError` |
| A custom `DedupStore` had `checkAndAdd(key)` | It needs `has(key)` and `add(key)` (both may be async) |
| `ConnectorTimeoutError` was not a `ConnectorError` | It is: a `catch` on `ConnectorError` now catches timeouts too (test `ConnectorTimeoutError` first to tell them apart) |
| `FrontlineRequiredError` derived from `IntelligenceCloudError` only | It is a `WrongLoginError` |
| A network failure threw `ApiError` (status 0) holding the underlying error as `cause` | It throws `NetworkError` (still an `ApiError`, status 0) with no `cause` |
| Sign-in was not retried | Network failures and 5xx are retried on sign-in |
| No overall time limit | `deadline: 120` seconds per API request (sign-in, renewal, retries and waits included); raise it for long Retry-After waits |
| A sign-in 429 always waited `loginRateLimitWait` once | It waits only when `Retry-After` fits in that limit; otherwise it throws at once |
| A refresh was retried after a 5xx or any network failure | Only after a 429 or a failure where the request never left |
| A path argument could be any string (`..` rewrote the URL) | Ids of at most 128 characters without `/`, `?`, `#`, `%`, whitespace, and not `.` or `..` |
| Delivery keys hashed a JavaScript-specific canonical text | The RFC 8785 text of the projected event (the same key in every SDK language); non-I-JSON bodies are refused |
| `Retry-After` accepted any number or a date | Only `[0-9]{1,9}(.[0-9]+)?` seconds; anything else is absent |
| The After Call parser required `call.id`, `location_id` and a `1.` version | It refuses exactly a missing or wrongly typed required field; a string `call_date` or `timestamp` that is not a date is accepted |
| An id inside an app link could be any string | Links carry only ids of letters, digits, `-` and `_`; `reference()` refuses others and briefs with such an id get `link: null` |
| `parseFirstAlertEvent` refused non-UUID ids and lower-cased ids | Ids of letters, digits, `-` and `_` (at most 128), kept as sent |
| Conversation and account helpers signed in before checking arguments | They check first; with a bad argument no request is sent (your mocks may see fewer requests) |
| `AccountError.result` was `unknown` | `AccountError<T>`: typed as the helper's result |
| The examples read `IC_DATA_EMAIL` and `IC_DATA_PASSWORD` | `IC_USER_EMAIL` and `IC_USER_PASSWORD` |

## 0.2.0 (2026-11-29)

Two new layers. `client.accounts` replaces `client.workflows`; `client.conversations` is new. Every generated resource method and every `client.intelligence` helper keeps its name and behaviour. The TypeScript SDK now matches the Python reference.

- **Account layer, `client.accounts`** (administrator login): create and maintain a customer on Base User and Base Manager licenses. A customer is a company with teams and a `<Company> - Management` location. Each team gets its own connector, five groups (Customer Threats, Upset Customers, Low Sentiment Calls, Insights Hub Access, Insights Hub Weekly Reports) and three alerts (Customer Threat, Upset Customer, Low Sentiment), each routed to its group. Management gets its own connector, which captures the managers' own lines, and the weekly reports group; it has no alerts. Helpers: `createCustomer`, `getCustomer`, `addTeam`, `setAlerts`, `setConnector`, `addBaseUser`, `addBaseManager`, `addIntegrationUser`, `changeLicense`, `moveUser`, `changeLine`, `removeUser`, `activateAlerts`, `sendInvitations`, `listMembers`, `licenseReport`, `syncLines`, `offboardCustomer`. Optional settings go in one options object as the last argument. Types are exported for every spec and result (`CustomerSpec`, `TeamSpec`, `ConnectorSpec`, `PersonSpec`, `AlertSetting`, `AlertSettings`, `Customer`, `Team`, `Member`, ...).
- Every account helper finds what exists before it writes: a second run with the same input writes nothing. A helper that stops part-way throws `AccountError` with the step, the result so far and the cause (it replaces `WorkflowError`).
- A customer can be created without the phrase lists: Low Sentiment and every group are created, `Customer.pending` lists the two phrase alerts, and `setAlerts` creates them when the lists arrive. `AlertSettings` sets the phrases and the sentiment level of each alert; leaving one out keeps what is there. Alerts are created switched off; `activateAlerts` switches them on for every team and lists teams with no Base Manager under `noManager`.
- Alert email is off for every person the helpers create, managers included (0.1.x switched it on for managers). Insights Hub "monitor all numbers" stays off.
- `new ConnectorSpec(type, config, { name, timeout })` takes any connector type the API accepts with that type's own settings; `ConnectorSpec.netsapiens(apiUrl, domain, apiKey)` is the shortcut for the documented one. Values whose names contain key, secret, token, password, passwd, pwd, credential or auth are hidden, at any depth, from `JSON.stringify`, `console.log` / `util.inspect` and `String()`, and never appear in an error message. `addTeam` requires a connector; `setConnector` attaches one to a customer created without it.
- **Conversation layer, `client.conversations`** (the person's own login): `me`, `teams`, `calls`, `brief`, `transcript`, `recordingLink`, `callerHistory`, `openTasks`, `alerts`, `alert`, `teamView`, `topics`, `reference`, `parseFirstAlertEvent`. Caller numbers are masked to their last four digits, and digit runs of five or more inside names too, unless the client is created with `maskNumbers: false`. Windows are at most 31 days and lists at most 200 (`callerHistory` 50), checked before any request. "Today" is worked out per date in the local time zone. Printing a `CallBrief` or `AlertBrief` (`String()`, `console.log`) shows only its id and time. `RecordingLink` hides its URL the same way.
- `CallBrief.link`, `AlertBrief.link` and `reference()` give the call or alert page in the app. `new Client({ appUrl })` sets the app address (https only; default `https://app.intelligence.cloud`).
- A connector that does not become running stops `createCustomer`, `addTeam` and `setConnector` with `AccountError` (step `"connectors"`, cause `ConnectorTimeoutError` or `ConnectorError`) once everything else is built; run again to finish. A connector that reports `connected` counts as running, as `active` does; `connectors.createConnector`, `reactivateConnector` and `updateConnector` wait for either.
- `addBaseUser`, `addBaseManager` and `addIntegrationUser` refuse a person already set up with another license; `changeLicense` converts. `changeLicense` and `moveUser` continue from where an earlier run stopped.
- `parseFirstAlertEvent` and `FirstAlertEvent` parse the First Alert webhook, beside `parseAfterCallEvent`.
- New errors: `AccountError`, `WrongLoginError` (an account helper with a user login, or a conversation helper with an administrator login) and `ConnectorTimeoutError` (a connector that did not settle in time used to be a `ConnectorError`). `InvalidRequestError` is the one name for input refused before sending; `FilterError` stays as an alias.
- `ConnectorError` carries `connectorId`, `status`, `stateReason`, `statusMessage` and `connector`.
- The generated types and operation table are regenerated from the current `openapi.yaml`.
- Examples: `examples/node/create-customer.mjs` replaces the provisioning example; `examples/node/my-day.mjs` shows the conversation layer.

Removed in 0.2.0, with no aliases:

| 0.1.x | 0.2.0 |
|---|---|
| `client.workflows`, and the workflow shortcuts on the client | `client.accounts` |
| the 0.1.x provisioning helper, its spec and result types | `createCustomer`, `CustomerSpec`, `Customer` |
| `ConnectorSpec` as `{ apiUrl, domain, apiKey }` | `ConnectorSpec.netsapiens(apiUrl, domain, apiKey)`, or `new ConnectorSpec(type, config)` |
| `threatPhrases` | `alerts` (`AlertSettings`: phrases and sentiment level per alert) |
| the 0.1.x customer read-back helper | `getCustomer` |
| `addFrontlineUser` | `addBaseUser` |
| `addManager` | `addBaseManager` (own line now captured at Management; alert email now off) |
| the 0.1.x alert activation helper | `activateAlerts` |
| `changeUserExtension` | `changeLine` |
| `listFrontlineUsers`, `listManagers`, `listIntegrationUsers` | `listMembers({ license })` |
| `syncNumbers` | `syncLines` |
| `WorkflowError` | `AccountError` |
| the 0.1.x user result and spec types | `Member`, `PersonSpec`, `TeamSpec` |
| `upsetCustomerRule`, `customerThreatRule`, `THREAT_PHRASES_MISSING`, `MANAGER_ALERTS_GROUP` and the other workflow constants | none; defaults are internal |
| "Manager Alerts" group, two rules | Three groups and three rules per team |

A customer built with 0.1.x is not converted automatically: `getCustomer` lists what its layout is missing in `Customer.pending`.

## 0.1.1 (2026-11-29)

- Insights Hub "monitor all numbers" is never switched on. `provisionSeatCustomer` used to set `monitor_all_numbers` to true; it now leaves it off and switches it off where an earlier run switched it on. Insights Hub covers the lines listed for the location, which `addFrontlineUser` already adds. Re-run `provisionSeatCustomer` for customers set up with 0.1.0.

## 0.1.0: 2026-11-18 (Base Intelligence Seat manager lines)

- On the Base Intelligence Seat a manager's own phone line is not captured. `addManager(customer, user, { activateAlerts? })` no longer takes `ownExtension` or a string third argument (a string, or any option other than `activateAlerts`, now throws `FilterError` before any write): a manager is mapped to exactly the end-user lines at the location, and their own extension is never mapped, nor added to First Alert or Insights Hub. `AddManagerOptions` has `activateAlerts` only.
- `syncNumbers` sets every manager's mapping to exactly the lines (as for integration users); a number on a manager that is not a line is removed.

## 0.1.0: 2026-11-17 (review 2)

- Licence: the Intelligence Cloud SDK Licence (Copyright (c) 2026 Creo Solutions, Inc. d/b/a Tresic), the same text in every SDK: partners, their customers and contractors may use, copy, modify and distribute the SDK solely to access Intelligence Cloud; provided as is.
- `provisionSeatCustomer` never adopts a same-named company: pass `companyId` (store it from the first run), or a company is reused only when its name and primary contact email both match; otherwise `ConflictError` (`company_name_conflict`) before any write. New `companies.findCompanies`.
- Integration users are first-class: `addIntegrationUser` (tagged `department: "integration"`, all lines, every alert email off), `listIntegrationUsers`, `isIntegration`. They are never listed as end users or managers and keep every line as end users come and go. `removeUser` releases only an end user's line, and only one no other end user holds; removing an integration user, a manager or a multi-line user leaves every line in place. Managers are users with all three products. `syncNumbers` counts only end users holding exactly one line. `excludeUserIds` / `excludeEmails` on the customer object hide users from every workflow.
- Connector re-runs match on the phone-system domain; a connector in `error`, `inactive` or with changed settings gets the new settings and key and is restarted. `ProvisionResult.existing` lists what was found (`connector:updated`).
- `offboardCustomer`: pause the After Call webhook, clear the First Alert webhook, stop the connector, deactivate integration users, deactivate the company.
- Webhooks: `parseAfterCallEvent` returns an `UnknownEvent` (`isUnknownEvent`) for other event types instead of throwing, and refuses bodies over `MAX_EVENT_BYTES` (256 KB) with `PayloadTooLargeError`. `Deduplicator.isDuplicate` (same name and meaning in every SDK); `seen` is kept as an alias. Answer within 2 seconds. `examples/after-call-sample.json` added.
- Token store: optional `withLock`; `FileTokenStore` shares tokens safely between processes on one machine. A rate-limited renewal retries the same refresh token and never signs in.
- `Retry-After` over 60 seconds is thrown, not waited on. `loginRateLimitWait` option (default 60; 0 throws at once). `PasswordExpiredError`.
- Exception text never carries the server's error text (`serverMessage` holds it).
- `keepUnknownFields` option (the deny-list always applies).
- Alerts `numbers`: North American numbers are sent as their last 10 digits. `dueOn` Dates use the local calendar date.
- `baseUrl` must be https (http only for localhost). Node.js 20 or later.
- Next.js example: webhook tokens move from `?token=` to a path segment (`app/api/ic-webhook/[token]`, `app/api/ic-alert-webhook/[token]`), 32 characters minimum; the calls action starts with `requireSignedIn()` (fails closed until wired) and searches only the viewer's locations.

## 0.1.0 (2026-11-16)

First release.

- Client with email and password sign-in for a dedicated integration user (MFA off), single-use refresh tokens with rotation and a serialised renewal lock, pluggable token store.
- Retries for 429 and 5xx with backoff, jitter and `Retry-After`; 60 s wait on a sign-in 429.
- One error hierarchy over the API's error shapes.
- Responses keep only documented fields.
- Every documented operation as a typed method, paged lists with `iter*` iterators, strict filter validation.
- Read → merge → write helpers for full-replacement writes; idempotent user create with half-create recovery; connector create, reactivate and deactivate wait for the final status, checking every 10 seconds for up to 10 minutes (`timeout`, `checkInterval`).
- Base Intelligence Seat workflows: `provisionSeatCustomer`, `getSeatCustomer`, `addFrontlineUser`, `addManager`, `activateSeatAlerts`, `changeUserExtension`, `removeUser`, `listFrontlineUsers`, `listManagers`, `syncNumbers`. Users are invited last, once their lines are mapped; the two alerts are created off and switched on when the first manager is in place.
- Conversation intelligence helpers: calls, transcripts, recording links, alerts, tasks, insights, webhook configuration.
- After Call webhook receiver: `parseAfterCallEvent` and `Deduplicator`.
- New calls and alerts reach you on the After Call and First Alert webhooks (2026-11-17). The Next.js First Alert receiver example (`app/api/ic-alert-webhook/route.ts`) reads only the alert id and fetches the alert and its call with `getAlert(alertId, { withCall: true })`. The README covers a one-off catch-up after an outage.
- Examples: plain Node and Next.js App Router (route handler and server action).
- Shipped as a packed build, `intelligence-cloud-sdk-0.1.0.tgz`, with no runtime dependencies.
