// Admin-only Sandbox preview orchestration. No direct production credentials,
// browser prices, Checkout links, or Stripe payloads are persisted.
import { createSandboxCheckout } from "./stripe-checkout.ts";
import { handleSandboxWebhook, type PaidCheckout, type ExpiredCheckout, type LedgerOutcome } from "./stripe-webhook.ts";

const ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";
const VERSION = "2026-11-18.endive";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);

export type BookingConfig = { secretKey: string; signingSecret: string; siteOrigin: string; localQa?: true };
export function sandboxBookingConfig(env: (key: string) => string | undefined): BookingConfig | null {
  if (env("STRIPE_SANDBOX_BOOKING_ENABLED") !== "true") return null;
  const secretKey = env("STRIPE_SANDBOX_SECRET_KEY"), signingSecret = env("STRIPE_SANDBOX_WEBHOOK_SECRET");
  const dbUrl = env("SUPABASE_URL"), approvedDb = env("STRIPE_SANDBOX_DB_URL");
  if (!secretKey || !/^sk_test_[A-Za-z0-9_]+$/.test(secretKey) || secretKey.length > 512 ||
      !signingSecret || !/^whsec_[A-Za-z0-9_]+$/.test(signingSecret) || signingSecret.length > 512 ||
      !dbUrl || !approvedDb || dbUrl !== approvedDb) return null;
  try {
    const origin = new URL(env("STRIPE_SANDBOX_SITE_ORIGIN") ?? "");
    if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" ||
        origin.search || origin.hash || origin.hostname === "sirley-gomez-spa.netlify.app") return null;
    return { secretKey, signingSecret, siteOrigin: origin.origin };
  } catch { return null; }
}

export type BookingRequest = {
  requestId: string; serviceId: string; date: string; start: number; customer: string; phone: string;
  email: string; locale: "es" | "en"; requesterHash: string; revision: number;
};
export type BookingSnapshot = {
  requestId: string; orderId: string; attemptId: string; amountCents: number; name: string; locale: "es" | "en";
  expiresAt: number; sessionId: string | null; attemptStatus: string; appointmentStatus: string;
  review: boolean; reference: string;
};
export interface BookingLedger {
  hold(request: BookingRequest): Promise<void>;
  read(requestId: string): Promise<BookingSnapshot | null>;
  readOrder(orderId: string, attemptId: string): Promise<BookingSnapshot | null>;
  bind(orderId: string, attemptId: string, sessionId: string, expiresAt: number): Promise<void>;
  paid(input: PaidCheckout): Promise<LedgerOutcome>;
  expired(input: ExpiredCheckout): Promise<LedgerOutcome>;
}
export type BookingStatus = { state: "waiting" | "confirmed" | "expired" | "review"; reference: string; amountCents: number; expiresAt: number };
export type BookingStart = BookingStatus & { checkoutUrl?: string };

function snapshot(value: BookingSnapshot | null): BookingSnapshot {
  if (!value || !uuid.test(value.requestId) || !uuid.test(value.orderId) || !uuid.test(value.attemptId) ||
      !Number.isSafeInteger(value.amountCents) || value.amountCents < 50 || value.amountCents > 1000000 ||
      typeof value.name !== "string" || !value.name.trim() || value.name.length > 200 ||
      !["es","en"].includes(value.locale) || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= 0 || typeof value.reference !== "string" || value.reference.length > 80 ||
      typeof value.review !== "boolean" || (value.sessionId !== null &&
        (typeof value.sessionId !== "string" || value.sessionId.length > 255 || !/^cs_test_[A-Za-z0-9_]+$/.test(value.sessionId))))
    throw new Error("BOOKING_LEDGER_UNAVAILABLE");
  return value;
}
function status(s: BookingSnapshot): BookingStatus {
  const state = s.review ? "review" :
    s.attemptStatus === "paid" && ["confirmed","completed"].includes(s.appointmentStatus) ? "confirmed" :
    s.attemptStatus === "expired" && s.appointmentStatus === "cancelled" ? "expired" :
    ["creating","pending","failed"].includes(s.attemptStatus) && s.appointmentStatus === "pending" ? "waiting" : "review";
  return { state, reference:s.reference, amountCents:s.amountCents, expiresAt:s.expiresAt };
}
function checkoutUrl(url: unknown, sessionId: string): string {
  if (typeof url !== "string") throw new Error("BOOKING_CHECKOUT_UNAVAILABLE");
  const x = new URL(url);
  if (x.origin !== "https://checkout.stripe.com" || x.username || x.password ||
      x.pathname.split("/").at(-1) !== sessionId) throw new Error("BOOKING_CHECKOUT_UNAVAILABLE");
  return url;
}

export function createBookingService(ledger: BookingLedger, config: BookingConfig, send: typeof fetch = fetch) {
  // Only fixed Stripe API endpoints are constructed here.
  async function get(path: string) {
    try {
      const r = await send("https://api.stripe.com/v1/"+path,{
        method:"GET", headers:{Authorization:"Bearer "+config.secretKey,"Stripe-Version":VERSION},
        redirect:"error",signal:AbortSignal.timeout(15000),
      });
      if (!r.ok) throw Error();
      const x: unknown = await r.json();
      if (!record(x)) throw Error();
      return x;
    } catch { throw new Error("BOOKING_STRIPE_UNAVAILABLE"); }
  }
  async function verifyAccount() {
    if (!/^sk_test_[A-Za-z0-9_]+$/.test(config.secretKey)) throw new Error("BOOKING_STRIPE_UNAVAILABLE");
    const a = await get("account");
    if (a.object !== "account" || a.id !== ACCOUNT) throw new Error("BOOKING_STRIPE_UNAVAILABLE");
    const b = await get("balance");
    if (b.object !== "balance" || b.livemode !== false) throw new Error("BOOKING_STRIPE_UNAVAILABLE");
  }
  async function readSession(s: BookingSnapshot, id: string) {
    if (!/^cs_test_[A-Za-z0-9_]+$/.test(id) || id.length > 255) throw new Error("BOOKING_STRIPE_UNAVAILABLE");
    const x = await get("checkout/sessions/"+encodeURIComponent(id));
    if (x.id !== id || x.object !== "checkout.session" || x.livemode !== false ||
        x.mode !== "payment" || x.currency !== "usd" || x.amount_total !== s.amountCents ||
        x.expires_at !== s.expiresAt || x.client_reference_id !== s.orderId ||
        x.success_url !== config.siteOrigin+"/payment/result?lang="+s.locale ||
        x.cancel_url !== config.siteOrigin+"/payment/result?lang="+s.locale+"&cancelled=1" ||
        !record(x.metadata) || x.metadata.order_kind !== "appointment" ||
        x.metadata.order_id !== s.orderId || x.metadata.attempt_id !== s.attemptId ||
        !Array.isArray(x.payment_method_types) || x.payment_method_types.length !== 1 || x.payment_method_types[0] !== "card")
      throw new Error("BOOKING_STRIPE_MISMATCH");
    return x;
  }
  async function start(input: BookingRequest): Promise<BookingStart> {
    if (!uuid.test(input.requestId)) throw new Error("INVALID_REQUEST");
    await verifyAccount(); // no holds if Stripe account/mode is incorrect
    await ledger.hold(input); // exact idempotent DB request; trusted price from catalog
    let s = snapshot(await ledger.read(input.requestId));
    if(s.requestId!==input.requestId)throw new Error("BOOKING_LEDGER_UNAVAILABLE");
    const initial = status(s);
    if (initial.state !== "waiting") return initial;
    let id = s.sessionId;
    if (!id) {
      // Never repeat a create request beyond Stripe's minimum deadline.
      // An unbound idempotent request may have reached Stripe; reconcile first.
      if (s.attemptStatus !== "creating" || s.expiresAt < Math.floor(Date.now()/1000)+1800)
        return initial;
      const created = await createSandboxCheckout({
        kind:"appointment",orderId:s.orderId,attemptId:s.attemptId,amountCents:s.amountCents,
        name:s.name,locale:s.locale,expiresAt:s.expiresAt,
      }, config, send);
      id=created.id;
      const current = await readSession(s,id);
      if (current.status !== "open" || current.payment_status !== "unpaid") return initial;
      // Validate the fresh URL before binding; a stale POST response isn't authoritative.
      checkoutUrl(current.url,id);
      await ledger.bind(s.orderId,s.attemptId,id,created.expires_at);
      s=snapshot(await ledger.read(input.requestId));
    }
    const latest=status(s);
    if (latest.state !== "waiting" || s.sessionId !== id || s.expiresAt <= Math.floor(Date.now()/1000)) return latest;
    // Read again after persistence; do not return any stale or expired Checkout URL.
    const current = await readSession(s,id);
    if (current.status !== "open" || current.payment_status !== "unpaid") return latest;
    return {...latest,checkoutUrl:checkoutUrl(current.url,id)};
  }
  async function getStatus(requestId: string): Promise<BookingStatus | null> {
    if (!uuid.test(requestId)) return null;
    const s=await ledger.read(requestId);
    return s && s.requestId===requestId ? status(snapshot(s)) : null;
  }
  async function applyPaid(input: PaidCheckout): Promise<LedgerOutcome> {
    if (input.p_order_kind !== "appointment") return "ignored";
    const found = await ledger.readOrder(input.p_order_id,input.p_attempt_id);
    if (!found) return "ignored"; // unrelated Sandbox session
    const s=snapshot(found);
    if(s.orderId!==input.p_order_id||s.attemptId!==input.p_attempt_id)throw new Error("BOOKING_LEDGER_UNAVAILABLE");
    if (!s.sessionId) throw new Error("BOOKING_CHECKOUT_NOT_BOUND");
    await verifyAccount();
    const current=await readSession(s,input.p_session_id);
    if (current.status !== "complete" || current.payment_status !== "paid" ||
        current.payment_intent !== input.p_payment_intent_id || input.p_amount_cents !== s.amountCents)
      throw new Error("BOOKING_STRIPE_MISMATCH");
    return ledger.paid(input);
  }
  async function applyExpired(input: ExpiredCheckout): Promise<LedgerOutcome> {
    const found=await ledger.readOrder(input.p_order_id,input.p_attempt_id);
    if (!found) return "ignored";
    const s=snapshot(found);
    if(s.orderId!==input.p_order_id||s.attemptId!==input.p_attempt_id)throw new Error("BOOKING_LEDGER_UNAVAILABLE");
    if (s.sessionId !== input.p_session_id || input.p_amount_cents !== s.amountCents)
      throw new Error("BOOKING_CHECKOUT_NOT_BOUND");
    await verifyAccount();
    const current=await readSession(s,input.p_session_id);
    if (current.status !== "expired" || current.payment_status !== "unpaid")
      throw new Error("BOOKING_STRIPE_MISMATCH");
    return ledger.expired(input);
  }
  return {start,getStatus,verifyAccount,webhook:(request:Request)=>handleSandboxWebhook(request,config.signingSecret,
    applyPaid,Math.floor(Date.now()/1000),applyExpired)};
}
