// Sandbox-only webhook foundation. Not exposed by any route.
// The receiver must use a dedicated signing secret and an isolated ledger adapter.
const API_VERSION = "2026-11-18.endive";
const ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";
const MAX_BODY = 1024 * 1024;
const MAX_HEADER = 8192;
const TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && value.length <= 255 && pattern.test(value);

export type PaidCheckout = {
  p_event_id: string;
  p_provider_created_at: string;
  p_order_id: string;
  p_attempt_id: string;
  p_order_kind: "appointment" | "gift";
  p_session_id: string;
  p_payment_intent_id: string;
  p_amount_cents: number;
  p_currency: "usd";
  p_livemode: false;
};
export type LedgerOutcome = "applied" | "ignored" | "review" | "duplicate";
export type ApplyPaidCheckout = (input: PaidCheckout) => Promise<LedgerOutcome>;
export type ExpiredCheckout = Omit<PaidCheckout,"p_payment_intent_id"|"p_order_kind"> & {
  p_status: "expired"; p_payment_status: "unpaid";
};
export type ApplyExpiredCheckout = (input: ExpiredCheckout) => Promise<LedgerOutcome>;

const reply = (status: number, outcome: string) =>
  Response.json({ outcome }, { status, headers: { "Cache-Control": "no-store" } });

async function readBody(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length")) > MAX_BODY) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const raw = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return raw;
}

// Stripe signs timestamp + "." + exact raw body, never reserialized JSON.
// Use Web Crypto verification (HMAC-SHA256), not a string comparison.
async function validSignature(raw: Uint8Array, header: string, secret: string, now: number) {
  if (!header || header.length > MAX_HEADER || !Number.isSafeInteger(now)) return false;
  const entries = header.split(",").map(part => part.trim());
  const timestamps = entries.filter(part => part.startsWith("t=")).map(part => part.slice(2));
  const signatures = entries.filter(part => part.startsWith("v1=")).map(part => part.slice(3));
  if (timestamps.length !== 1 || !/^\d{1,12}$/.test(timestamps[0]) ||
      signatures.length === 0 || signatures.length > 16) return false;
  const timestamp = Number(timestamps[0]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > TOLERANCE_SECONDS) return false;
  const prefix = encoder.encode(timestamps[0] + ".");
  const payload = new Uint8Array(prefix.length + raw.length);
  payload.set(prefix);
  payload.set(raw, prefix.length);
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  // Multiple v1 signatures may be present during Stripe secret rotation.
  // v0 and any diagnostic header fields are intentionally ignored.
  for (const signature of signatures) {
    if (!/^[a-fA-F0-9]{64}$/.test(signature)) continue;
    const bytes = new Uint8Array(32);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(signature.slice(i * 2, i * 2 + 2), 16);
    if (await crypto.subtle.verify("HMAC", key, bytes, payload)) return true;
  }
  return false;
}

export async function handleSandboxWebhook(
  request: Request,
  signingSecret: string,
  apply: ApplyPaidCheckout,
  nowSeconds = Math.floor(Date.now() / 1000),
  applyExpired?: ApplyExpiredCheckout,
): Promise<Response> {
  if (request.method !== "POST") return reply(405, "method_not_allowed");
  if (typeof signingSecret !== "string" || signingSecret.length > 512 ||
      !/^whsec_[A-Za-z0-9_]+$/.test(signingSecret)) return reply(503, "configuration_missing");
  const signature = request.headers.get("stripe-signature");
  if (!signature) return reply(400, "invalid_signature");
  let raw: Uint8Array | null;
  try { raw = await readBody(request); }
  catch { return reply(400, "invalid_body"); }
  if (!raw) return reply(413, "body_too_large");
  try {
    if (!await validSignature(raw, signature, signingSecret, nowSeconds))
      return reply(400, "invalid_signature");
  } catch { return reply(503, "signature_verification_unavailable"); }

  let event: unknown;
  try { event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { return reply(400, "invalid_event"); }
  if (!record(event) || event.object !== "event" ||
      !identifier(event.id, /^evt_[A-Za-z0-9_]+$/) || event.livemode !== false ||
      event.api_version !== API_VERSION ||
      (event.account != null && event.account !== ACCOUNT) ||
      (event.context != null && event.context !== ACCOUNT) ||
      typeof event.type !== "string" || typeof event.created !== "number" ||
      !Number.isSafeInteger(event.created) || event.created <= 0 || event.created > 253402300799) {
    return reply(400, "invalid_event");
  }

  // Other event types, including PaymentIntent events, cannot independently
  // trigger fulfillment; delayed methods/refunds are not implemented here.
  const expired = event.type === "checkout.session.expired" && !!applyExpired;
  if (event.type !== "checkout.session.completed" && !expired) return reply(200, "ignored");
  if (!record(event.data) || !record(event.data.object)) return reply(400, "invalid_checkout");
  const session = event.data.object;
  if (session.object !== "checkout.session" || session.livemode !== false ||
      session.mode !== "payment" || session.status !== (expired ? "expired" : "complete") ||
      !identifier(session.id, /^cs_test_[A-Za-z0-9_]+$/)) return reply(400, "invalid_checkout");
  if (expired && session.payment_status !== "unpaid") return reply(400, "invalid_checkout");
  if (!expired && session.payment_status !== "paid") {
    return session.payment_status === "unpaid" || session.payment_status === "no_payment_required"
      ? reply(200, "ignored") : reply(400, "invalid_checkout");
  }
  if (!record(session.metadata)) return reply(400, "invalid_checkout");
  const meta = session.metadata;
  // Ignore signed Checkout sessions that do not belong to this integration.
  if (meta.order_id == null && meta.attempt_id == null && meta.order_kind == null)
    return reply(200, "ignored");
  if (!Array.isArray(session.payment_method_types) || session.payment_method_types.length !== 1 ||
      session.payment_method_types[0] !== "card" ||
      typeof meta.order_id !== "string" || !uuid.test(meta.order_id) ||
      typeof meta.attempt_id !== "string" || !uuid.test(meta.attempt_id) ||
      (meta.order_kind !== "appointment" && meta.order_kind !== "gift") ||
      session.client_reference_id !== meta.order_id ||
      (!expired && !identifier(session.payment_intent, /^pi_[A-Za-z0-9_]+$/)) ||
      typeof session.amount_total !== "number" || !Number.isSafeInteger(session.amount_total) ||
      session.amount_total < 50 || session.amount_total > 1000000 || session.currency !== "usd") {
    return reply(400, "invalid_checkout");
  }

  if (expired && meta.order_kind !== "appointment") return reply(200, "ignored");
  // Only minimal correlation fields cross into the database. No PII, raw
  // event body, signing secret, or Checkout URL is persisted.
  try {
    const common = {
      p_event_id: event.id,
      p_provider_created_at: new Date(event.created * 1000).toISOString(),
      p_order_id: meta.order_id,
      p_attempt_id: meta.attempt_id,
      p_session_id: session.id,
      p_amount_cents: session.amount_total,
      p_currency: "usd" as const,
      p_livemode: false as const,
    };
    const outcome = expired
      ? await applyExpired!({...common,p_status:"expired",p_payment_status:"unpaid"})
      : await apply({...common,p_order_kind:meta.order_kind,p_payment_intent_id:session.payment_intent as string});
    if (outcome !== "applied" && outcome !== "ignored" && outcome !== "review" && outcome !== "duplicate")
      return reply(503, "ledger_unavailable");
    // Acknowledge only after the transaction commits (including durable reviews).
    return reply(200, outcome);
  } catch {
    // Stripe may retry with a fresh signature. Never acknowledge a failed write.
    return reply(503, "ledger_unavailable");
  }
}
