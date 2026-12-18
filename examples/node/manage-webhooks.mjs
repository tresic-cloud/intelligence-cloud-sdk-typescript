// Manage a location's outbound webhooks with an API key (calls:write). Run from the SDK folder after `npm run build`:
//   IC_API_KEY=... node examples/node/manage-webhooks.mjs list <locationId>
//   IC_API_KEY=... node examples/node/manage-webhooks.mjs create <locationId> <https url>   (writes the secret to IC_SECRET_FILE)
//   IC_API_KEY=... node examples/node/manage-webhooks.mjs rotate <webhookId>                 (writes the new secret to IC_SECRET_FILE)
//   IC_API_KEY=... node examples/node/manage-webhooks.mjs test <webhookId>
//   IC_API_KEY=... node examples/node/manage-webhooks.mjs failed <webhookId>                 (failed deliveries, newest first)
//   IC_API_KEY=... node examples/node/manage-webhooks.mjs resend <webhookId> <deliveryId>
// A signing secret is printed nowhere: it goes to the file IC_SECRET_FILE names (mode 0600), for your secret store.
// The routes answer 404 until outbound webhooks are switched on for your platform.
import { writeFileSync } from "node:fs";
import { Client, ConflictError, NotFoundError, RateLimitError } from "../../dist/index.js";

const ic = new Client({ userAgent: "riverbend-webhook-admin/1.0" }); // reads IC_API_KEY
const [command, a, b] = process.argv.slice(2);

function keepSecret(value) {
  const path = process.env.IC_SECRET_FILE;
  if (!path) throw new Error("Set IC_SECRET_FILE: the signing secret is written there, never printed.");
  writeFileSync(path, value + "\n", { mode: 0o600 });
  console.log(`signing secret written to ${path}`);
}

try {
  switch (command) {
    case "list": {
      const { data } = await ic.webhooks.listLocationWebhooks(a);
      for (const w of data ?? []) console.log(`${w.id} ${w.events.join(",")} ${w.enabled ? "on" : "off"} secret …${w.signing_secret_last4}`);
      break;
    }
    case "create": {
      const { data } = await ic.webhooks.createLocationWebhook(a, { url: b, events: ["end_of_call_summary"] });
      console.log(`created ${data.id}`);
      keepSecret(data.signing_secret);
      break;
    }
    case "rotate": {
      const { data } = await ic.webhooks.createWebhookSigningSecret(a);
      if (data.previous) console.log(`the previous secret …${data.previous.last4} keeps signing until ${data.previous.expires_at}`);
      keepSecret(data.signing_secret);
      break;
    }
    case "test": {
      const { data } = await ic.webhooks.testWebhook(a);
      console.log(`${data.status} http ${data.http_status ?? "-"} in ${data.duration_ms} ms${data.error_class ? ` (${data.error_class})` : ""}`);
      break;
    }
    case "failed": {
      for await (const d of ic.webhooks.iterWebhookDeliveries(a, { status: "failed", maxItems: 50 })) {
        console.log(`${d.id} call ${d.subject_id} ${d.attempt_count} attempts, last ${d.last_error_class ?? d.last_http_status}${d.body_cleared ? " (cannot be resent)" : ""}`);
      }
      break;
    }
    case "resend": {
      const { data } = await ic.webhooks.resendWebhookDelivery(a, b);
      console.log(`delivery ${data.id} is ${data.status}`);
      break;
    }
    default:
      console.error("commands: list, create, rotate, test, failed, resend");
      process.exitCode = 2;
  }
} catch (err) {
  if (err instanceof NotFoundError) console.error("Not found: check the id, and that outbound webhooks are on for your platform.");
  else if (err instanceof ConflictError) console.error(`Conflict (${err.code}): ${command === "resend" ? "still sending, older than 30 days, or the webhook is off" : "the location already has a webhook for that event"}.`);
  else if (err instanceof RateLimitError) console.error(`Rate limited: try again in ${err.retryAfter ?? "a few"} seconds.`);
  else throw err;
  process.exitCode = 1;
}
