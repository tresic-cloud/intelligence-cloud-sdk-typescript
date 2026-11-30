// After Call webhook receiver: app/api/ic-webhook/[token]/route.ts
//
// Register the URL with a long random token in the path (never in a query string):
//   https://portal.example.com/api/ic-webhook/<IC_WEBHOOK_TOKEN>
// Deliveries are not signed: the unguessable URL is the secret. HTTPS only. Keep the path out of
// your proxy, CDN and APM logs (log the route template, not the URL).
//
// The order: parse, answer 2xx to an exact re-delivery you already stored, upsert under the call id,
// remember the delivery, answer 2xx. A later delivery for the same call can carry newer data: it replaces
// the earlier one. If the write fails, answer 5xx and do not remember: the sender's retry is processed.
import { after } from "next/server";
import {
  Deduplicator,
  isUnknownEvent,
  MAX_EVENT_BYTES,
  parseAfterCallEvent,
  PayloadTooLargeError,
  isOlder,
  upsertKey,
  WebhookPayloadError,
  type AfterCallSummaryEvent,
} from "@intelligence-cloud/sdk";
import { ic } from "@/lib/ic";
import { configuredToken, tokenMatches } from "@/lib/webhook-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Per-process. With several instances, pass a shared store with has(key) and add(key):
// new Deduplicator({ store: mySharedStore }) backed by a database or cache.
const dedup = new Deduplicator();

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const want = configuredToken("IC_WEBHOOK_TOKEN");
  if (!want) return new Response(null, { status: 503 });
  if (!tokenMatches((await params).token, want)) return new Response(null, { status: 404 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_EVENT_BYTES) return new Response(null, { status: 413 });

  let event: AfterCallSummaryEvent;
  try {
    const parsed = parseAfterCallEvent(await request.text());
    if (isUnknownEvent(parsed)) return new Response(null, { status: 204 }); // a type we don't handle: acknowledge, ignore
    event = parsed;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return new Response(null, { status: 413 });
    if (err instanceof WebhookPayloadError) return new Response(null, { status: 400 });
    throw err;
  }
  if (event.is_test || (await dedup.seen(event))) return new Response(null, { status: 204 }); // an exact re-delivery
  try {
    const stored = await loadDelivery(upsertKey(event)); // what we stored for this call, or null
    if (stored && isOlder(event, stored.timestamp)) {
      await dedup.remember(event); // an older delivery arriving late: keep the newer data
      return new Response(null, { status: 204 });
    }
    await upsertDelivery(upsertKey(event), event); // durable, keyed on the call id: newer data replaces older
    // (when two deliveries carry the same timestamp, the later arrival wins)
  } catch {
    return new Response(null, { status: 503 }); // not remembered: the sender's retry is processed
  }
  await dedup.remember(event); // only after the write
  // Answer within 2 seconds; do the rest after the response is sent.
  after(() => enrich(event));
  return new Response(null, { status: 204 });
}

async function enrich(event: AfterCallSummaryEvent) {
  // Treat the event as a notification: read the call before writing details to another system.
  // A 404 means this login can't see it (map every line to the integration user): drop it.
  const call = await ic.getCall(event.call.id);
  await upsertCall(call.id!, { when: call.call_date, summary: call.summary, sentiment: call.sentiment });
}

async function loadDelivery(_callId: string): Promise<AfterCallSummaryEvent | null> {
  // your durable store: the delivery kept under this call id, or null
  return null;
}

async function upsertDelivery(_callId: string, _event: AfterCallSummaryEvent) {
  // your durable store (a database table keyed on callId): insert or replace
}

async function upsertCall(_callId: string, _record: Record<string, unknown>) {
  // your CRM / data warehouse upsert, keyed on callId, goes here
}
