// Stripe Checkout foundation. Not connected to any public or admin route yet.
// Sandbox-only until the payment ledger, signed webhook and end-to-end tests exist.
// All inputs MUST come from trusted server-side database records, not request bodies.
type CheckoutOrder = {
  kind: "appointment" | "gift";
  orderId: string;
  attemptId: string;
  amountCents: number;
  name: string;
  locale: "es" | "en";
};
type CheckoutSession = { id: string; url: string; expires_at: number };

export async function createSandboxCheckout(
  order: CheckoutOrder,
  config: { secretKey: string; siteOrigin: string },
  send: typeof fetch = fetch,
): Promise<CheckoutSession> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!config.secretKey.startsWith("sk_test_") || !uuid.test(order.orderId) ||
      !uuid.test(order.attemptId) || !Number.isSafeInteger(order.amountCents) ||
      order.amountCents < 50 || order.amountCents > 1000000 ||
      !order.name.trim() || order.name.length > 200 ||
      !["appointment", "gift"].includes(order.kind) ||
      !["es", "en"].includes(order.locale)) {
    throw new Error("INVALID_CHECKOUT_CONFIGURATION");
  }
  const origin = new URL(config.siteOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("INVALID_SITE_ORIGIN");
  }
  const params = new URLSearchParams({
    mode: "payment",
    "payment_method_types[0]": "card",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(order.amountCents),
    "line_items[0][price_data][product_data][name]": order.name,
    "line_items[0][quantity]": "1",
    "adaptive_pricing[enabled]": "false",
    client_reference_id: order.orderId,
    "metadata[order_kind]": order.kind,
    "metadata[order_id]": order.orderId,
    "metadata[attempt_id]": order.attemptId,
    locale: order.locale,
    success_url: origin.origin + "/payment/result?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: origin.origin + "/payment/result?cancelled=1",
  });
  const response = await send("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + config.secretKey,
      "Stripe-Version": "2026-11-18.endive",
      "Idempotency-Key": "spa-checkout-" + order.attemptId,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("STRIPE_CHECKOUT_UNAVAILABLE");
  const session = await response.json();
  if (session.livemode !== false || typeof session.id !== "string" ||
      !session.id.startsWith("cs_test_") || typeof session.url !== "string" ||
      !Number.isSafeInteger(session.expires_at) || session.amount_total !== order.amountCents ||
      session.currency !== "usd") throw new Error("INVALID_STRIPE_RESPONSE");
  const checkout = new URL(session.url);
  if (checkout.origin !== "https://checkout.stripe.com" || checkout.username || checkout.password)
    throw new Error("INVALID_CHECKOUT_URL");
  return { id: session.id, url: session.url, expires_at: session.expires_at };
}
