// First Alert webhook receiver: app/api/ic-alert-webhook/[token]/route.ts
// It receives test requests only: the alerts that fire are not sent to it.
//
// Register the URL as the location's First Alert webhook, with a long random token in the path
// (never in a query string):
//   https://portal.example.com/api/ic-alert-webhook/<IC_ALERT_WEBHOOK_TOKEN>
// with admin.intelligence.setFirstAlertWebhook(locationId, url). Deliveries are not signed: the
// unguessable URL is the secret. HTTPS only. Keep the path out of your proxy, CDN and APM logs.
//
// The First Alert payload is not final: the parser reads the alert id (letters, digits, "-" and "_") and
// keeps the whole payload on event.raw. The receiver queues the alert id durably, remembers the delivery,
// answers at once, and then fetches the alert and its call with a login that is in every alert group.
import { after } from "next/server";
import { Deduplicator, MAX_EVENT_BYTES, parseFirstAlertEvent, PayloadTooLargeError, WebhookPayloadError } from "@intelligence-cloud/sdk";
import { ic } from "@/lib/ic";
import { configuredToken, tokenMatches } from "@/lib/webhook-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Per-process. With several instances, pass a shared store: new Deduplicator({ store: mySharedStore }).
const alertDedup = new Deduplicator();

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const want = configuredToken("IC_ALERT_WEBHOOK_TOKEN");
  if (!want) return new Response(null, { status: 503 });
  if (!tokenMatches((await params).token, want)) return new Response(null, { status: 404 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_EVENT_BYTES) return new Response(null, { status: 413 });
  let event;
  try {
    event = parseFirstAlertEvent(await request.text());
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return new Response(null, { status: 413 });
    if (err instanceof WebhookPayloadError) return new Response(null, { status: 204 }); // no valid alert id: acknowledge, ignore
    throw err;
  }
  if (await alertDedup.seen(event)) return new Response(null, { status: 204 });
  try {
    await queueAlert(event.alertId); // durable, keyed on the alert id
  } catch {
    return new Response(null, { status: 503 }); // not remembered: the sender's retry is processed
  }
  await alertDedup.remember(event); // after the write
  // Answer within 2 seconds; fetch the alert after the response is sent.
  after(() => handleAlert(event.alertId));
  return new Response(null, { status: 204 });
}

async function queueAlert(_alertId: string) {
  // your durable queue or table, keyed on the alert id
}

async function handleAlert(alertId: string) {
  const alert = await ic.getAlert(alertId, { withCall: true }); // null when this login can't see it
  if (!alert?.id || !alert.call_id) return;
  await pageOnCallManager({ alertId: alert.id, callId: alert.call_id, rules: alert.keywords ?? [] });
}

async function pageOnCallManager(_page: { alertId: string; callId: string; rules: string[] }) {
  // your paging, chat or ticketing tool goes here; send ids, never the summary or numbers
}
