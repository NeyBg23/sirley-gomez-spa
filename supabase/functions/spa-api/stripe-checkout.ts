// Stripe Checkout foundation. Not connected to any public or admin route yet.
// Sandbox-only until the payment ledger, signed webhook and end-to-end tests exist.
// All inputs MUST come from trusted server-side database records, not request bodies.
// Callers must claim an attempt in the ledger before creating a session, verify the
// configured Stripe account, and reconcile ambiguous outcomes before any new attempt.
// An idempotently replayed creation response cannot prove the current session state.
type CheckoutOrder = {
  kind: "appointment" | "gift";
  orderId: string;
  attemptId: string;
  amountCents: number;
  name: string;
  locale: "es" | "en";
  expiresAt?: number; // immutable deadline from booking hold; legacy smoke omits it
};
type CheckoutSession = { id: string; url: string; expires_at: number };

// Error metadata is deliberately limited to HTTP status and a Stripe request ID.
// Do not attach provider response bodies, URLs, credentials or raw errors.
export class StripeCheckoutUnavailable extends Error {
  readonly httpStatus?: number;
  readonly requestId?: string;

  constructor(response?: Response) {
    super("STRIPE_CHECKOUT_UNAVAILABLE");
    this.name = "StripeCheckoutUnavailable";
    if (response) {
      this.httpStatus = response.status;
      const requestId = response.headers.get("request-id");
      if (requestId && /^req_[A-Za-z0-9_]+$/.test(requestId) && requestId.length <= 128) {
        this.requestId = requestId;
      }
    }
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export async function createSandboxCheckout(
  order: CheckoutOrder,
  config: { secretKey: string; siteOrigin: string; localQa?: true },
  send: typeof fetch = fetch,
): Promise<CheckoutSession> {
  if (!order || !config || typeof config.secretKey !== "string" ||
      !/^sk_test_[A-Za-z0-9_]+$/.test(config.secretKey) ||
      typeof order.orderId !== "string" || !uuid.test(order.orderId) ||
      typeof order.attemptId !== "string" || !uuid.test(order.attemptId) ||
      !Number.isSafeInteger(order.amountCents) ||
      order.amountCents < 50 || order.amountCents > 1000000 ||
      typeof order.name !== "string" || !order.name.trim() || order.name.length > 200 ||
      !["appointment", "gift"].includes(order.kind) ||
      !["es", "en"].includes(order.locale) ||
      (order.expiresAt !== undefined && (!Number.isSafeInteger(order.expiresAt) ||
        order.expiresAt < Math.floor(Date.now()/1000)+1800 ||
        order.expiresAt > Math.floor(Date.now()/1000)+86400))) {
    throw new Error("INVALID_CHECKOUT_CONFIGURATION");
  }

  let origin: URL;
  try {
    if (typeof config.siteOrigin !== "string") throw new Error();
    origin = new URL(config.siteOrigin);
  } catch {
    throw new Error("INVALID_SITE_ORIGIN");
  }
  const localQa = config.localQa === true && order.expiresAt !== undefined && origin.origin === "http://127.0.0.1:4242";
  if ((!localQa && origin.protocol !== "https:") || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("INVALID_SITE_ORIGIN");
  }

  // PostgreSQL UUIDs are case-insensitive. Canonicalize before deriving keys
  // or correlation metadata so one attempt cannot accidentally create two keys.
  const orderId = order.orderId.toLowerCase();
  const attemptId = order.attemptId.toLowerCase();
  const params = new URLSearchParams({
    mode: "payment",
    // Endive removed payment_method_types from Session creation. The replacement
    // filters eligible dynamic methods; verify Stripe actually returns card below.
    "allowed_payment_method_types[0]": "card",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(order.amountCents),
    "line_items[0][price_data][product_data][name]": order.name,
    "line_items[0][quantity]": "1",
    "adaptive_pricing[enabled]": "false",
    // Tax is a separate, later integration; this sandbox amount is the exact total.
    "automatic_tax[enabled]": "false",
    client_reference_id: orderId,
    "metadata[order_kind]": order.kind,
    "metadata[order_id]": orderId,
    "metadata[attempt_id]": attemptId,
    "payment_intent_data[metadata][order_kind]": order.kind,
    "payment_intent_data[metadata][order_id]": orderId,
    "payment_intent_data[metadata][attempt_id]": attemptId,
    locale: order.locale,
    success_url: origin.origin + "/payment/result?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: origin.origin + "/payment/result?cancelled=1",
  });

  if (order.expiresAt !== undefined) {
    params.set("expires_at", String(order.expiresAt));
    // The private preview uses its per-tab request capability, not a Stripe
    // session ID in the return URL. Preserve the selected language.
    params.set("success_url",origin.origin+"/payment/result?lang="+order.locale);
    params.set("cancel_url",origin.origin+"/payment/result?lang="+order.locale+"&cancelled=1");
  }

  let response: Response;
  try {
    response = await send("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + config.secretKey,
        "Stripe-Version": "2026-11-18.endive",
        "Idempotency-Key": "spa-checkout-" + attemptId,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // Do not expose provider/network errors or automatically retry an ambiguous POST.
    throw new StripeCheckoutUnavailable();
  }
  if (!response.ok) throw new StripeCheckoutUnavailable(response);

  let session: unknown;
  try {
    session = await response.json();
  } catch {
    throw new Error("INVALID_STRIPE_RESPONSE");
  }
  if (!isRecord(session) || session.object !== "checkout.session" ||
      session.livemode !== false || session.mode !== "payment" ||
      session.status !== "open" || session.payment_status !== "unpaid" ||
      !Array.isArray(session.payment_method_types) ||
      session.payment_method_types.length !== 1 || session.payment_method_types[0] !== "card" ||
      typeof session.id !== "string" || !/^cs_test_[A-Za-z0-9_]+$/.test(session.id) ||
      typeof session.url !== "string" ||
      typeof session.expires_at !== "number" || !Number.isSafeInteger(session.expires_at) ||
      session.expires_at <= Math.floor(Date.now() / 1000) ||
      (order.expiresAt !== undefined && session.expires_at !== order.expiresAt) ||
      session.amount_total !== order.amountCents || session.currency !== "usd" ||
      session.client_reference_id !== orderId || !isRecord(session.metadata) ||
      session.metadata.order_kind !== order.kind || session.metadata.order_id !== orderId ||
      session.metadata.attempt_id !== attemptId) {
    throw new Error("INVALID_STRIPE_RESPONSE");
  }

  let checkout: URL;
  try {
    checkout = new URL(session.url);
  } catch {
    throw new Error("INVALID_CHECKOUT_URL");
  }
  if (checkout.origin !== "https://checkout.stripe.com" || checkout.username ||
      checkout.password || checkout.pathname === "/") {
    throw new Error("INVALID_CHECKOUT_URL");
  }
  // Never treat this response or the success redirect as payment confirmation.
  return { id: session.id, url: session.url, expires_at: session.expires_at };
}
