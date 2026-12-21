import { Core, warnAfterCallDeprecated, warnFirstAlertDeprecated, type AuthMethod, type BodyOf, type ClientOptions, type ItemOf, type ResponseOf } from "./core.js";
import { ConflictError, ConnectorError, ConnectorTimeoutError, InvalidRequestError, ValidationError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import {
  makeAccount,
  makeAfterCallSettings,
  makeAlerts,
  makeCalls,
  makeCompanies,
  makeConnectors,
  makeFirstAlert,
  makeGroups,
  makeInsights,
  makeInsightsHub,
  makeLocations,
  makeProducts,
  makeResellers,
  makeSso,
  makeTasks,
  makeUsers,
  makeWebhooks,
} from "./generated/resources.js";
import {
  Intelligence,
  type AlertSearch,
  type CallSearch,
  type TaskSearch,
  type TopicCallSearch,
} from "./intelligence.js";
import { isUuid, mergeMappings, numbersFor, uuid4 } from "./util.js";
import { Accounts } from "./accounts.js";
import { Conversations } from "./conversations.js";

type S = components["schemas"];
export type ProductKey = S["ProductKey"];
export type Connector = S["Connector"];

/** A running connector reports either of these. */
export const RUNNING = ["active", "connected"] as const;
/** The app address that links to call and alert pages point to unless `appUrl` says otherwise. */
export const DEFAULT_APP_URL = "https://app.intelligence.cloud";

export interface ConnectorWaitOptions {
  /** Wait until the connector settles. Default true. */
  wait?: boolean;
  /** Seconds to wait before giving up. Default 600 (10 minutes). */
  timeout?: number;
  /** Seconds between status checks. Default 10. */
  checkInterval?: number;
}

export interface IntelligenceClientOptions extends ClientOptions {
  /**
   * Before the first conversation-data helper call, check once that this login is a frontline user
   * (admin logins get empty lists by design). Default true.
   */
  checkRole?: boolean;
  /**
   * `client.conversations` shows caller numbers as their last four digits (and masks digit runs of
   * five or more inside names). Default true; false shows them in full.
   */
  maskNumbers?: boolean;
  /** The app's address, for the links on call and alert briefs and `conversations.reference`. https only. Default `https://app.intelligence.cloud`. */
  appUrl?: string;
}

/** The app address for page links: https only, trailing slash removed. */
export function checkAppUrl(appUrl: string): string {
  let u: URL;
  try {
    u = new URL(appUrl);
  } catch {
    throw new InvalidRequestError("appUrl must be an https:// URL.");
  }
  if (u.protocol !== "https:" || !u.hostname) throw new InvalidRequestError("appUrl must be an https:// URL.");
  return appUrl.replace(/\/+$/, "");
}

type ConnectorData = NonNullable<ResponseOf<"getConnector">["data"]>;
type FaConfig = NonNullable<ResponseOf<"getFirstAlertConfig">["data"]>;

function uniq<T>(xs: Iterable<T>): T[] {
  return [...new Set(xs)];
}

type GeneratedWebhooks = ReturnType<typeof makeWebhooks>;
type DeprecatedWebhookOps = "getAfterCallWebhook" | "saveAfterCallWebhook" | "testAfterCallWebhook";
type WrappedWebhookOps = DeprecatedWebhookOps | "createWebhookSigningSecret";

// C0 controls and DEL: never valid in an Idempotency-Key header
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The secret id of `…/webhooks/{webhookId}/signing-secrets/{secretId}` (query and fragment ignored, with or
 * without the /api/v1 prefix), or null for anything else: no Location, another webhook (ids compared in any
 * case), or a secret id that is not a hyphenated UUID. The same rule as the Python SDK.
 */
function secretIdFromLocation(location: string | null | undefined, webhookId: string): string | null {
  if (!location) return null;
  const parts = location.split("?", 1)[0]!.split("#", 1)[0]!.replace(/\/+$/, "").split("/");
  const n = parts.length;
  if (n < 4 || parts[n - 2] !== "signing-secrets" || parts[n - 4] !== "webhooks") return null;
  if (parts[n - 3]!.toLowerCase() !== webhookId.toLowerCase()) return null;
  const id = parts[n - 1]!;
  return id.length === 36 && isUuid(id) ? id : null;
}
/**
 * `client.webhooks`. Spelled out so the published types carry the deprecations (inferred types drop TSDoc).
 */
export type WebhooksNamespace = Omit<GeneratedWebhooks, WrappedWebhookOps> & {
  /**
   * Create a new signing secret. `POST /webhooks/{webhookId}/signing-secrets`
   *
   * Sends an `Idempotency-Key` (a new UUID unless you pass `{ idempotencyKey }`), reused on retries,
   * so a network failure or 5xx is retried without making a second secret. A key you pass must be
   * non-blank text without control characters: otherwise `InvalidRequestError`, and nothing is sent. If the API answers that
   * this key already made a secret (409 `SECRET_ALREADY_CREATED`: the first try's reply was lost),
   * the SDK reads that secret at the address the API names, when it is a secret of this webhook (`getWebhookSigningSecret`, an audited,
   * rate-limited view) and returns it; that reply has no `previous`. Any other 409 is thrown as
   * `ConflictError`, whose `location` holds the reply's `Location` header when there is one.
   */
  createWebhookSigningSecret: (
    webhookId: string,
    options?: { idempotencyKey?: string },
  ) => Promise<ResponseOf<"createWebhookSigningSecret"> | ResponseOf<"getWebhookSigningSecret">>;
  /**
   * Read the After Call webhook. `GET /locations/{locationId}/after-call/automation`
   * @deprecated Use `listLocationWebhooks` or `getWebhook`. The route answers until at least 5 April 2027.
   */
  getAfterCallWebhook: GeneratedWebhooks["getAfterCallWebhook"];
  /**
   * Set the After Call webhook. `PUT /locations/{locationId}/after-call/automation`
   * @deprecated Use `createLocationWebhook` or `updateWebhook`. The route answers until at least 5 April 2027.
   */
  saveAfterCallWebhook: GeneratedWebhooks["saveAfterCallWebhook"];
  /**
   * Send a test After Call event. `POST /locations/{locationId}/after-call/automation/test`
   * @deprecated Use `testWebhook`. The route answers until at least 5 April 2027.
   */
  testAfterCallWebhook: GeneratedWebhooks["testAfterCallWebhook"];
};

/**
 * Intelligence Cloud partner API client. One client per credential.
 *
 * - Customer lifecycle (administrator login): low-level namespaces mirroring the API reference
 *   (`companies`, `locations`, `users`, …) and the account layer, `client.accounts`.
 * - A signed-in person's own calls, tasks and alerts (user login): `client.conversations`, and the
 *   read helpers `client.intelligence.searchCalls(…)`, also on the client itself.
 *
 *     const ic = new Client({ apiKey: process.env.IC_API_KEY! });   // or new Client(): reads IC_API_KEY
 *     const me = new Client({ apiKey: process.env.IC_USER_API_KEY! });   // a frontline user's own key: their conversation data
 *
 * Signing in with an email and password still works and is deprecated: it is retired on 31 March 2027.
 */
export class Client {
  /** @internal transport, auth, retries, projection */
  readonly core: Core;

  readonly resellers;
  readonly companies;
  readonly sso;
  readonly products;
  readonly locations;
  readonly groups;
  readonly connectors;
  readonly firstAlert;
  readonly insightsHub;
  readonly users;
  readonly afterCallSettings;
  readonly account;
  readonly calls;
  readonly alerts;
  readonly tasks;
  readonly insights;
  /** Outbound webhooks: location webhooks, a person's personal webhooks (`listUserWebhooks`, `createUserWebhook`; signed in as that person, `listMyWebhooks`, `createMyWebhook`, which no API key may call), signing secrets, test sends, the delivery log and resend. */
  readonly webhooks: WebhooksNamespace;
  /** Conversation intelligence helpers (frontline credentials: a frontline user's own API key, or their email and password, deprecated). */
  readonly intelligence: Intelligence;
  /** Create and maintain customers: teams, people, lines, alerts (administrator login). */
  readonly accounts: Accounts;
  /** A signed-in person's own calls, tasks and alerts, with careful defaults (user login). */
  readonly conversations: Conversations;
  /** Whether `conversations` masks caller numbers. */
  readonly maskNumbers: boolean;
  /** The app's address for page links. */
  readonly appUrl: string;

  constructor(options: IntelligenceClientOptions = {}) {
    const c = (this.core = new Core(options));
    this.maskNumbers = options.maskNumbers ?? true;
    this.appUrl = checkAppUrl(options.appUrl ?? DEFAULT_APP_URL);

    this.resellers = makeResellers(c);
    this.sso = makeSso(c);
    this.products = makeProducts(c);
    this.account = makeAccount(c);
    this.calls = makeCalls(c);
    this.alerts = makeAlerts(c);
    this.tasks = makeTasks(c);
    this.insights = makeInsights(c);
    const webhooks = makeWebhooks(c);
    const quiet = c.quietDeprecations;
    this.webhooks = {
      ...webhooks,
      getAfterCallWebhook: (locationId: string) => {
        warnAfterCallDeprecated("client.webhooks.getAfterCallWebhook", "client.webhooks.listLocationWebhooks(locationId)", quiet);
        return webhooks.getAfterCallWebhook(locationId);
      },
      saveAfterCallWebhook: (locationId: string, body: BodyOf<"saveAfterCallWebhook">) => {
        warnAfterCallDeprecated(
          "client.webhooks.saveAfterCallWebhook",
          "client.webhooks.createLocationWebhook(locationId, body) or client.webhooks.updateWebhook(webhookId, body)",
          quiet,
        );
        return webhooks.saveAfterCallWebhook(locationId, body);
      },
      testAfterCallWebhook: (locationId: string) => {
        warnAfterCallDeprecated("client.webhooks.testAfterCallWebhook", "client.webhooks.testWebhook(webhookId)", quiet);
        return webhooks.testAfterCallWebhook(locationId);
      },
      createWebhookSigningSecret: async (webhookId: string, o: { idempotencyKey?: string } = {}) => {
        const given = o.idempotencyKey;
        // a blank header is no key to the API, so a retry after a 5xx could make a second secret; a control
        // character cannot go in a header at all. Both are refused before anything is sent.
        if (given !== undefined && (typeof given !== "string" || given.trim() === "" || CONTROL_CHARS.test(given))) {
          throw new InvalidRequestError(
            "createWebhookSigningSecret: idempotencyKey must be non-blank text without control characters (a UUID is best), or left out for a new one.",
          );
        }
        const key = given ?? (await uuid4());
        try {
          return (await c.call("createWebhookSigningSecret", [webhookId], { idempotencyKey: key })) as ResponseOf<"createWebhookSigningSecret">;
        } catch (err) {
          const secretId = err instanceof ConflictError && err.code === "SECRET_ALREADY_CREATED" ? secretIdFromLocation(err.location, webhookId) : null;
          if (secretId === null) throw err;
          return webhooks.getWebhookSigningSecret(webhookId, secretId);
        }
      },
    };
    this.afterCallSettings = makeAfterCallSettings(c);

    // ---------------------------------------------------------------- companies
    const companies = makeCompanies(c);
    const companyProducts = async (companyId: string) =>
      (await companies.getCompany(companyId)).data?.attributes?.enabled_products ?? [];
    this.companies = {
      ...companies,
      /** Turn products on for a company, keeping the others (`enabled_products` is a full replacement). */
      addProducts: async (companyId: string, productKeys: ProductKey[]) => {
        const cur = await companyProducts(companyId);
        const next = uniq([...cur, ...productKeys]);
        if (next.length === cur.length) return companies.getCompany(companyId);
        return companies.updateCompany(companyId, { enabled_products: next });
      },
      /** Turn products off for a company, keeping the others. A company keeps at least one product. */
      removeProducts: async (companyId: string, productKeys: ProductKey[]) => {
        const cur = await companyProducts(companyId);
        const next = cur.filter((k) => !productKeys.includes(k));
        if (next.length === 0) throw new InvalidRequestError("A company keeps at least one product; the API ignores an empty list.");
        if (next.length === cur.length) return companies.getCompany(companyId);
        return companies.updateCompany(companyId, { enabled_products: next });
      },
      /**
       * The first company with exactly this name (the list search is a prefix match), or null.
       * Company names are not unique: use `findCompanies` and check the contact email, or keep the id.
       */
      findCompany: async (resellerId: string, companyName: string) => {
        for await (const row of companies.iterCompanies(resellerId, { search: companyName })) {
          if (row.company_name === companyName) return row;
        }
        return null;
      },
      /** Every company with exactly this name under the reseller (names are not unique). */
      findCompanies: async (resellerId: string, companyName: string) => {
        const out: ItemOf<"listCompanies">[] = [];
        for await (const row of companies.iterCompanies(resellerId, { search: companyName })) {
          if (row.company_name === companyName) out.push(row);
        }
        return out;
      },
    };

    // ---------------------------------------------------------------- locations
    const locations = makeLocations(c);
    const locationProducts = async (companyId: string, locationId: string) =>
      (await locations.getLocation(companyId, locationId)).data?.attributes?.enabled_products ?? [];
    this.locations = {
      ...locations,
      /** Turn products on for a location, keeping the others. They must be on for the company. */
      addProducts: async (companyId: string, locationId: string, productKeys: ProductKey[]) => {
        const cur = await locationProducts(companyId, locationId);
        const next = uniq([...cur, ...productKeys]);
        if (next.length === cur.length) return locations.getLocation(companyId, locationId);
        return locations.updateLocation(companyId, locationId, { enabled_products: next });
      },
      removeProducts: async (companyId: string, locationId: string, productKeys: ProductKey[]) => {
        const cur = await locationProducts(companyId, locationId);
        const next = cur.filter((k) => !productKeys.includes(k));
        if (next.length === cur.length) return locations.getLocation(companyId, locationId);
        return locations.updateLocation(companyId, locationId, { enabled_products: next });
      },
      /** The location with exactly this name, or null. */
      findLocation: async (companyId: string, locationName: string) => {
        for await (const row of locations.iterCompanyLocations(companyId, { search: locationName })) {
          if (row.location_name === locationName) return row;
        }
        return null;
      },
    };

    // ---------------------------------------------------------------- groups
    const groups = makeGroups(c);
    const memberIds = async (locationId: string, groupId: string) =>
      ((await groups.getUserGroup(locationId, groupId)).data?.attributes?.members ?? []).map((m) => m.id!).filter(Boolean);
    const userGroupIds = async (locationId: string, userId: string) =>
      ((await groups.getUserGroupMembership(locationId, userId)).data ?? []).filter((g) => g.is_member).map((g) => g.id!);
    this.groups = {
      ...groups,
      /** Add members to a group (`member_ids` is a full replacement underneath). */
      addMembers: async (locationId: string, groupId: string, userIds: string[]) =>
        groups.updateUserGroup(locationId, groupId, { member_ids: uniq([...(await memberIds(locationId, groupId)), ...userIds]) }),
      removeMembers: async (locationId: string, groupId: string, userIds: string[]) =>
        groups.updateUserGroup(locationId, groupId, {
          member_ids: (await memberIds(locationId, groupId)).filter((id) => !userIds.includes(id)),
        }),
      /** Ids of the groups the user is in at this location. */
      userGroupIds,
      /** Add a user to groups at a location (`group_ids` is a full replacement underneath). */
      addUserToGroups: async (locationId: string, userId: string, groupIds: string[]) =>
        groups.setUserGroupMembership(locationId, userId, {
          group_ids: uniq([...(await userGroupIds(locationId, userId)), ...groupIds]),
        }),
      /** Remove a user from some groups, or from every group when `groupIds` is omitted. */
      removeUserFromGroups: async (locationId: string, userId: string, groupIds?: string[]) =>
        groups.setUserGroupMembership(locationId, userId, {
          group_ids: groupIds ? (await userGroupIds(locationId, userId)).filter((id) => !groupIds.includes(id)) : [],
        }),
      /** The group with exactly this name at the location, or null. */
      findGroup: async (locationId: string, groupName: string) => {
        for await (const row of groups.iterUserGroups(locationId, { search: groupName })) {
          if (row.group_name === groupName) return row;
        }
        return null;
      },
    };

    // ---------------------------------------------------------------- connectors
    const connectors = makeConnectors(c);
    /**
     * Check the connector every `checkInterval` seconds (10) until its status is one of `final`,
     * for up to `timeout` seconds (600). Throws ConnectorError when it lands in
     * `error` (unless `raiseOnError` is false or `error` is in `final`) or does not settle in time.
     */
    const waitForStatus = async (
      locationId: string,
      connectorId: string,
      final: string[],
      o: { timeout?: number; checkInterval?: number; raiseOnError?: boolean } = {},
    ): Promise<ConnectorData> => {
      const start = c.now();
      const timeout = o.timeout ?? 600;
      const interval = o.checkInterval ?? 10;
      let checks = 0;
      for (;;) {
        const conn = ((await connectors.getConnector(locationId, connectorId)).data ?? {}) as ConnectorData;
        const st = conn.status ?? null;
        if (st === "error" && (o.raiseOnError ?? true) && !final.includes("error")) {
          throw new ConnectorError(conn as Record<string, unknown>);
        }
        if (st && final.includes(st)) return conn;
        // the time waited: the clock, or the check intervals slept so far when sleep is replaced (tests,
        // the testing module), whichever is longer
        const waited = Math.max((c.now() - start) / 1000, checks * interval);
        if (waited >= timeout) throw new ConnectorTimeoutError(conn as Record<string, unknown>, waited);
        await c.sleep(interval * 1000);
        checks++;
      }
    };
    const settle = async (locationId: string, first: ResponseOf<"getConnector">, final: string[], o: ConnectorWaitOptions, raiseOnError = true) => {
      if (o.wait === false || !first.data?.id) return first;
      return { data: await waitForStatus(locationId, first.data.id, final, { ...o, raiseOnError }) };
    };
    this.connectors = {
      ...connectors,
      waitForStatus,
      /**
       * Create a connector (202) and, by default, wait until it is running (`active` or `connected`).
       * Throws `ConnectorError` with `stateReason` (e.g. `invalid_permissions`) when it ends in `error`.
       */
      createConnector: async (locationId: string, body: BodyOf<"createConnector">, o: ConnectorWaitOptions = {}) =>
        settle(locationId, await connectors.createConnector(locationId, body), [...RUNNING], o),
      /** Update a connector; when it reconnects (202), wait until it is running. */
      updateConnector: async (locationId: string, connectorId: string, body: BodyOf<"updateConnector">, o: ConnectorWaitOptions = {}) => {
        const r = await connectors.updateConnector(locationId, connectorId, body);
        return r.data?.status === "connecting" ? settle(locationId, r, [...RUNNING], o) : r;
      },
      /** Restart a connector and, by default, wait until it is running, `active` or `connected` (ConnectorError on `error`). */
      reactivateConnector: async (locationId: string, connectorId: string, o: ConnectorWaitOptions = {}) =>
        settle(locationId, await connectors.reactivateConnector(locationId, connectorId), [...RUNNING], o),
      /** Stop a connector and, by default, wait until it is `inactive`. */
      deactivateConnector: async (locationId: string, connectorId: string, o: ConnectorWaitOptions = {}) =>
        settle(locationId, await connectors.deactivateConnector(locationId, connectorId), ["inactive"], o, false),
      /** The connector with exactly this name at the location, or null. */
      findConnector: async (locationId: string, name: string) => {
        for await (const row of connectors.iterLocationConnectors(locationId, { search: name })) {
          if (row.name === name) return row;
        }
        return null;
      },
    };

    // ---------------------------------------------------------------- First Alert
    const firstAlert = makeFirstAlert(c);
    const faSave = async (locationId: string, change: (cfg: FaConfig) => { webhook_url: string | null; connector_mappings: { connector_id: string; monitored_numbers: string[] }[] }) => {
      const cfg = ((await firstAlert.getFirstAlertConfig(locationId)).data ?? {}) as FaConfig;
      return firstAlert.saveFirstAlertConfig(locationId, change(cfg));
    };
    const ruleGroupIds = async (locationId: string, ruleId: string) =>
      ((await firstAlert.getAlertRule(locationId, ruleId)).data?.attributes?.groups ?? []).map((g) => g.id!).filter(Boolean);
    this.firstAlert = {
      ...firstAlert,
      /** Add monitored numbers for one connector, keeping the webhook URL and every other number. */
      addMonitoredNumbers: (locationId: string, connectorId: string, numbers: string[]) =>
        faSave(locationId, (cfg) => ({
          webhook_url: cfg.webhook_url ?? null,
          connector_mappings: mergeMappings(cfg.connector_mappings, connectorId, numbers),
        })),
      removeMonitoredNumbers: (locationId: string, connectorId: string, numbers: string[]) =>
        faSave(locationId, (cfg) => ({
          webhook_url: cfg.webhook_url ?? null,
          connector_mappings: mergeMappings(cfg.connector_mappings, connectorId, [], numbers),
        })),
      /** Replace the monitored numbers of one connector; other connectors and the webhook URL are kept. */
      setMonitoredNumbers: (locationId: string, connectorId: string, numbers: string[]) =>
        faSave(locationId, (cfg) => ({
          webhook_url: cfg.webhook_url ?? null,
          connector_mappings: mergeMappings(
            (cfg.connector_mappings ?? []).filter((m) => m.connector_id !== connectorId),
            connectorId,
            numbers,
          ),
        })),
      /**
       * Set (null clears) the location alert webhook URL, keeping the monitored numbers.
       * @deprecated Use `client.webhooks.createLocationWebhook(locationId, { url, events: ["first_alert_triggered"] })`,
       * `updateWebhook` or `deleteWebhook`. The `webhook_url` field is removed no sooner than 90 days after the notice, in a new major version.
       */
      setWebhookUrl: (locationId: string, url: string | null) => {
        warnFirstAlertDeprecated(
          "client.firstAlert.setWebhookUrl",
          "client.webhooks.createLocationWebhook(locationId, body), updateWebhook(webhookId, body) or deleteWebhook(webhookId)",
          quiet,
        );
        return faSave(locationId, (cfg) => ({ webhook_url: url, connector_mappings: mergeMappings(cfg.connector_mappings, "") }));
      },
      /** `setWebhookUrl` without the deprecation warning, for the SDK's own helpers. @internal */
      saveWebhookUrl: (locationId: string, url: string | null) =>
        faSave(locationId, (cfg) => ({ webhook_url: url, connector_mappings: mergeMappings(cfg.connector_mappings, "") })),
      /**
       * Test the alert webhook. `POST /locations/{locationId}/first-alert/config/test-webhook`
       * @deprecated Use `client.webhooks.testWebhook(webhookId)`: it sends the real event's shape, signed. The route
       * is removed no sooner than 90 days after the notice, in a new major version.
       */
      testFirstAlertWebhook: (locationId: string, body: BodyOf<"testFirstAlertWebhook">) => {
        warnFirstAlertDeprecated("client.firstAlert.testFirstAlertWebhook", "client.webhooks.testWebhook(webhookId)", quiet);
        return firstAlert.testFirstAlertWebhook(locationId, body);
      },
      /** Route a rule to more groups (`group_ids` is a full replacement underneath). */
      addRuleGroups: async (locationId: string, ruleId: string, groupIds: string[]) =>
        firstAlert.updateAlertRule(locationId, ruleId, { group_ids: uniq([...(await ruleGroupIds(locationId, ruleId)), ...groupIds]) }),
      removeRuleGroups: async (locationId: string, ruleId: string, groupIds: string[]) =>
        firstAlert.updateAlertRule(locationId, ruleId, {
          group_ids: (await ruleGroupIds(locationId, ruleId)).filter((id) => !groupIds.includes(id)),
        }),
      /** The rule with exactly this name at the location, or null. */
      findRule: async (locationId: string, name: string) => {
        for await (const row of firstAlert.iterAlertRules(locationId)) {
          if (row.name === name) return row;
        }
        return null;
      },
    };

    // ---------------------------------------------------------------- Insights Hub
    const insightsHub = makeInsightsHub(c);
    const ihSetup = async (locationId: string) => (await insightsHub.getInsightsHubSetup(locationId)).data?.attributes ?? {};
    this.insightsHub = {
      ...insightsHub,
      /** Add numbers to the location's Insights Hub for one connector (read, merge, PATCH). */
      addNumbers: async (locationId: string, connectorId: string, numbers: string[]) =>
        insightsHub.updateInsightsHubSetup(locationId, {
          connector_mappings: mergeMappings((await ihSetup(locationId)).connector_mappings, connectorId, numbers),
        }),
      removeNumbers: async (locationId: string, connectorId: string, numbers: string[]) =>
        insightsHub.updateInsightsHubSetup(locationId, {
          connector_mappings: mergeMappings((await ihSetup(locationId)).connector_mappings, connectorId, [], numbers),
        }),
      setNumbers: async (locationId: string, connectorId: string, numbers: string[]) =>
        insightsHub.updateInsightsHubSetup(locationId, {
          connector_mappings: mergeMappings(
            ((await ihSetup(locationId)).connector_mappings ?? []).filter((m) => m.connector_id !== connectorId),
            connectorId,
            numbers,
          ),
        }),
      /** Give groups Insights Hub access, keeping the others. Saves the setup (upsert) so it works on a new location. */
      addGroups: async (locationId: string, groupIds: string[]) => {
        const cur = await ihSetup(locationId);
        return insightsHub.saveInsightsHubSetup(locationId, {
          connector_mappings: mergeMappings(cur.connector_mappings, ""),
          group_access: uniq([...(cur.group_access ?? []), ...groupIds]),
        });
      },
      removeGroups: async (locationId: string, groupIds: string[]) =>
        insightsHub.updateInsightsHubSetup(locationId, {
          group_access: ((await ihSetup(locationId)).group_access ?? []).filter((g) => !groupIds.includes(g)),
        }),
    };

    // ---------------------------------------------------------------- users
    const users = makeUsers(c);
    const findUserByEmail = async (companyId: string, email: string) => {
      const want = email.trim().toLowerCase();
      for await (const row of users.iterCompanyUsers(companyId, { search: email.trim() })) {
        if ((row.email ?? "").toLowerCase() === want) return row;
      }
      return null;
    };
    const currentMappings = async (companyId: string, userId: string) =>
      (await users.getUserNumberMappings(companyId, userId)).data ?? [];
    const userLocationIds = async (companyId: string, userId: string) =>
      ((await users.getCompanyUser(companyId, userId)).data?.attributes?.locations ?? []).map((l) => l.location_id!).filter(Boolean);
    this.users = {
      ...users,
      /**
       * Create a user. Always sends an `Idempotency-Key` (a new UUID unless you pass one), reused on
       * retries. A 422 can leave the user behind: the SDK then finds the user by email and applies
       * `location_ids` (and role) with PATCH, returning the user. The one-time sign-in link the API
       * may include is never returned.
       */
      createCompanyUser: async (
        companyId: string,
        body: BodyOf<"createCompanyUser">,
        o: { idempotencyKey?: string } = {},
      ): Promise<ResponseOf<"getCompanyUser">> => {
        const key = o.idempotencyKey ?? (await uuid4());
        try {
          return await c.call("createCompanyUser", [companyId], { body, idempotencyKey: key });
        } catch (err) {
          if (!(err instanceof ValidationError) || err.status !== 422 || !body.email) throw err;
          const found = await findUserByEmail(companyId, body.email);
          if (!found?.id) throw err;
          const patch: BodyOf<"updateCompanyUser"> = { role: body.role };
          if (body.location_ids?.length) patch.location_ids = body.location_ids;
          try {
            return await users.updateCompanyUser(companyId, found.id, patch);
          } catch {
            throw err;
          }
        }
      },
      /** The user with exactly this email, or null. */
      findUserByEmail,
      /** Assign the user to more locations (`location_ids` is a full replacement underneath). */
      addLocations: async (companyId: string, userId: string, locationIds: string[]) =>
        users.updateCompanyUser(companyId, userId, { location_ids: uniq([...(await userLocationIds(companyId, userId)), ...locationIds]) }),
      removeLocations: async (companyId: string, userId: string, locationIds: string[]) =>
        users.updateCompanyUser(companyId, userId, {
          location_ids: (await userLocationIds(companyId, userId)).filter((id) => !locationIds.includes(id)),
        }),
      /** The numbers mapped to the user (for one connector, or all). */
      userNumbers: async (companyId: string, userId: string, connectorId?: string) => {
        const cur = await currentMappings(companyId, userId);
        return connectorId ? numbersFor(cur, connectorId) : uniq(cur.flatMap((m) => m.monitored_numbers ?? []));
      },
      /** Map more numbers to the user for one connector (read, merge, PUT). The connector must be `active`. */
      addNumbers: async (companyId: string, userId: string, connectorId: string, numbers: string[]) =>
        users.setUserNumberMappings(companyId, userId, {
          mappings: mergeMappings(await currentMappings(companyId, userId), connectorId, numbers),
        }),
      removeNumbers: async (companyId: string, userId: string, connectorId: string, numbers: string[]) =>
        users.setUserNumberMappings(companyId, userId, {
          mappings: mergeMappings(await currentMappings(companyId, userId), connectorId, [], numbers),
        }),
      /** Replace the user's numbers on one connector; other connectors are kept. */
      setNumbers: async (companyId: string, userId: string, connectorId: string, numbers: string[]) =>
        users.setUserNumberMappings(companyId, userId, {
          mappings: mergeMappings(
            (await currentMappings(companyId, userId)).filter((m) => m.connector_id !== connectorId),
            connectorId,
            numbers,
          ),
        }),
      /** Swap one number for another in the user's mapping, in a single write. */
      replaceNumber: async (companyId: string, userId: string, connectorId: string, oldNumber: string, newNumber: string) =>
        users.setUserNumberMappings(companyId, userId, {
          mappings: mergeMappings(await currentMappings(companyId, userId), connectorId, [newNumber], [oldNumber]),
        }),
    };

    this.intelligence = new Intelligence(this, options.checkRole ?? true);
    this.accounts = new Accounts(this);
    this.conversations = new Conversations(this);
  }

  // ================================================================ session
  /** How this client signs in: `"api_key"` or `"password"` (deprecated). The key itself is never exposed. */
  get authMethod(): AuthMethod {
    return this.core.authMethod;
  }

  /**
   * Ends ALL sessions of this user (web app and other jobs too). The SDK never calls it on its own. With an
   * API key there is no session: it does nothing.
   */
  logout(): Promise<void> {
    return this.core.logout();
  }

  /** Forget this client's tokens. Does not sign out on the server. */
  close(): Promise<void> {
    return this.core.close();
  }

  // ================================================================ intelligence shortcuts
  whoami() { return this.intelligence.whoami(); }
  requireFrontline() { return this.intelligence.requireFrontline(); }
  searchCalls(filters?: CallSearch) { return this.intelligence.searchCalls(filters); }
  iterCalls(filters?: Omit<CallSearch, "cursor"> & { maxItems?: number }) { return this.intelligence.iterCalls(filters); }
  getCall(callId: string) { return this.intelligence.getCall(callId); }
  getTranscript(callId: string) { return this.intelligence.getTranscript(callId); }
  getRecordingUrl(callId: string) { return this.intelligence.getRecordingUrl(callId); }
  searchAlerts(filters?: AlertSearch) { return this.intelligence.searchAlerts(filters); }
  iterAlerts(filters?: Omit<AlertSearch, "cursor"> & { maxItems?: number }) { return this.intelligence.iterAlerts(filters); }
  getAlert(alertId: string, options?: { withCall?: boolean }) { return this.intelligence.getAlert(alertId, options); }
  getAlertsDashboard(filters?: Parameters<Intelligence["getAlertsDashboard"]>[0]) { return this.intelligence.getAlertsDashboard(filters); }
  listTasks(filters?: TaskSearch) { return this.intelligence.listTasks(filters); }
  iterTasks(filters?: Omit<TaskSearch, "cursor"> & { maxItems?: number }) { return this.intelligence.iterTasks(filters); }
  getInsightsDashboard(filters: Parameters<Intelligence["getInsightsDashboard"]>[0]) { return this.intelligence.getInsightsDashboard(filters); }
  listTopicCalls(slug: string, filters?: TopicCallSearch) { return this.intelligence.listTopicCalls(slug, filters); }
  iterTopicCalls(slug: string, filters?: Omit<TopicCallSearch, "cursor"> & { maxItems?: number }) { return this.intelligence.iterTopicCalls(slug, filters); }
  /** @deprecated Use `client.webhooks.listLocationWebhooks` or `getWebhook`. See `Intelligence.getAfterCallWebhook`. */
  getAfterCallWebhook(locationId: string) {
    warnAfterCallDeprecated("client.getAfterCallWebhook", "client.webhooks.listLocationWebhooks(locationId)", this.core.quietDeprecations);
    return this.intelligence.afterCallWebhook(locationId);
  }
  /** @deprecated Use `client.webhooks.createLocationWebhook` or `updateWebhook`. See `Intelligence.setAfterCallWebhook`. */
  setAfterCallWebhook(locationId: string, url: string, enabled = true) {
    warnAfterCallDeprecated(
      "client.setAfterCallWebhook",
      "client.webhooks.createLocationWebhook(locationId, body) or client.webhooks.updateWebhook(webhookId, body)",
      this.core.quietDeprecations,
    );
    return this.intelligence.saveAfterCallWebhook(locationId, url, enabled);
  }
  /** @deprecated Use `client.webhooks.testWebhook`. See `Intelligence.testAfterCallWebhook`. */
  testAfterCallWebhook(locationId: string) {
    warnAfterCallDeprecated("client.testAfterCallWebhook", "client.webhooks.testWebhook(webhookId)", this.core.quietDeprecations);
    return this.intelligence.sendAfterCallTest(locationId);
  }
  /** @deprecated Use `client.webhooks.listLocationWebhooks` (the webhook carrying `first_alert_triggered`). See `Intelligence.getFirstAlertWebhook`. */
  getFirstAlertWebhook(locationId: string) {
    warnFirstAlertDeprecated("client.getFirstAlertWebhook", "client.webhooks.listLocationWebhooks(locationId)", this.core.quietDeprecations);
    return this.intelligence.firstAlertWebhook(locationId);
  }
  /** @deprecated Use `client.webhooks.createLocationWebhook`, `updateWebhook` or `deleteWebhook`. See `Intelligence.setFirstAlertWebhook`. */
  setFirstAlertWebhook(locationId: string, url: string | null) {
    warnFirstAlertDeprecated(
      "client.setFirstAlertWebhook",
      "client.webhooks.createLocationWebhook(locationId, body), updateWebhook(webhookId, body) or deleteWebhook(webhookId)",
      this.core.quietDeprecations,
    );
    return this.intelligence.saveFirstAlertWebhook(locationId, url);
  }
  /** @deprecated Use `client.webhooks.testWebhook`. See `Intelligence.testFirstAlertWebhook`. */
  testFirstAlertWebhook(locationId: string, url?: string) {
    warnFirstAlertDeprecated("client.testFirstAlertWebhook", "client.webhooks.testWebhook(webhookId)", this.core.quietDeprecations);
    return this.intelligence.sendFirstAlertTest(locationId, url);
  }
}
