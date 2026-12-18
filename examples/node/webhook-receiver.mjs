// A signed After Call webhook receiver on plain Node 20+ (node:http). Run from the SDK folder after `npm run build`:
//   IC_WEBHOOK_SECRET=whsec_... PORT=3000 node examples/node/webhook-receiver.mjs
// IC_WEBHOOK_SECRET is the webhook's signing secret: the `signing_secret` of createLocationWebhook's reply (see
// examples/node/manage-webhooks.mjs). While a replaced secret still signs (24 hours), set
// IC_WEBHOOK_SECRET_PREVIOUS too, or just keep the old one until you have switched. Put this behind HTTPS.
//
// The order: read the raw body (no JSON parsing before the check), verify the signature, answer 2xx to a
// webhook-id already handled, parse, store, remember the id, answer 2xx. Prints ids only, never content.
import { createServer } from "node:http";
import {
  MAX_EVENT_BYTES,
  PayloadTooLargeError,
  WebhookPayloadError,
  WebhookSignatureError,
  isUnknownEvent,
  parseAfterCallEvent,
  verifyWebhook,
} from "../../dist/index.js";

const secrets = [process.env.IC_WEBHOOK_SECRET, process.env.IC_WEBHOOK_SECRET_PREVIOUS].filter(Boolean);
if (secrets.length === 0) {
  console.error("Set IC_WEBHOOK_SECRET to the webhook's signing secret (whsec_...).");
  process.exit(1);
}

// webhook-id is the same on every retry and resend of one event: remember the ids you have stored.
// In-memory here; with several processes use your database or cache, and keep ids for at least 3 days.
const handled = new Set();

async function rawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_EVENT_BYTES) throw new PayloadTooLargeError(`Body is larger than ${MAX_EVENT_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handle(req) {
  if (req.method !== "POST") return 405;
  const body = await rawBody(req); // the exact bytes: the signature covers them
  let id;
  try {
    id = await verifyWebhook(body, req.headers, secrets); // tolerance 5 minutes; pass { toleranceSeconds } to change it
  } catch (err) {
    if (err instanceof WebhookSignatureError) {
      console.warn(`refused: ${err.reason}`); // the reason only: no headers, no body
      return 401;
    }
    throw err;
  }
  if (handled.has(id)) return 204; // a retry or resend of an event already stored

  const event = parseAfterCallEvent(body);
  if (isUnknownEvent(event)) return 204; // a type we don't handle: acknowledge and ignore
  if (!event.is_test) await store(event); // durable, keyed on the call id: a later event for the call replaces it
  handled.add(id); // only after the write
  console.log(`stored delivery ${id} for call ${event.call.id}`);
  return 204;
}

async function store(_event) {
  // your database upsert, keyed on event.call.id, goes here
}

createServer((req, res) => {
  handle(req)
    .then((status) => res.writeHead(status).end())
    .catch((err) => {
      if (err instanceof PayloadTooLargeError) return res.writeHead(413).end();
      if (err instanceof WebhookPayloadError) return res.writeHead(400).end();
      console.error(`failed: ${err.name}`); // answer 5xx: the delivery is retried
      res.writeHead(503).end();
    });
}).listen(Number(process.env.PORT ?? 3000), () => console.log(`listening on ${process.env.PORT ?? 3000}`));
