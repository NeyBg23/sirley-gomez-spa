import assert from "node:assert/strict";
import test from "node:test";
import { createSandboxCheckout, StripeCheckoutUnavailable } from "../../supabase/functions/spa-api/stripe-checkout.ts";

const order = Object.freeze({
  kind: "appointment",
  orderId: "9cb0449d-8e43-4ddf-a3e4-072876fa9d28",
  attemptId: "84293bb1-4a3b-4d67-8f2d-b229ac21827e",
  amountCents: 12500,
  name: "Synthetic spa service",
  locale: "es",
});
const config = Object.freeze({
  secretKey: "sk_test_FAKE_ONLY_NOT_A_CREDENTIAL",
  siteOrigin: "https://example.invalid",
});
function fixture(overrides = {}) {
  return {
    object: "checkout.session", id: "cs_test_synthetic123",
    url: "https://checkout.stripe.com/c/pay/cs_test_synthetic123#synthetic",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    livemode: false, mode: "payment", status: "open", payment_status: "unpaid",
    payment_method_types: ["card"],
    amount_total: order.amountCents, currency: "usd",
    client_reference_id: order.orderId,
    metadata: { order_kind: order.kind, order_id: order.orderId, attempt_id: order.attemptId },
    ...overrides,
  };
}
function stub(payload = fixture()) {
  const calls = [];
  return {
    calls,
    send: async (url, init) => {
      calls.push({ url, init });
      return Response.json(payload);
    },
  };
}
function assertError(code) {
  return (error) => error instanceof Error && error.message === code;
}

test("appointment: trusted amount and full server-side Checkout request", async () => {
  const fake = stub();
  const result = await createSandboxCheckout(order, config, fake.send);
  assert.equal(fake.calls.length, 1);
  const { url, init } = fake.calls[0];
  assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), "Bearer " + config.secretKey);
  assert.equal(headers.get("stripe-version"), "2026-11-18.endive");
  assert.equal(headers.get("idempotency-key"), "spa-checkout-" + order.attemptId);
  assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
  const body = new URLSearchParams(init.body);
  for (const [key, value] of Object.entries({
    mode: "payment",
    "allowed_payment_method_types[0]": "card",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": "12500",
    "line_items[0][price_data][product_data][name]": order.name,
    "line_items[0][quantity]": "1",
    "adaptive_pricing[enabled]": "false",
    "automatic_tax[enabled]": "false",
    client_reference_id: order.orderId,
    "metadata[order_kind]": "appointment",
    "metadata[order_id]": order.orderId,
    "metadata[attempt_id]": order.attemptId,
    "payment_intent_data[metadata][order_kind]": "appointment",
    "payment_intent_data[metadata][order_id]": order.orderId,
    "payment_intent_data[metadata][attempt_id]": order.attemptId,
    locale: "es",
    success_url: "https://example.invalid/payment/result?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: "https://example.invalid/payment/result?cancelled=1",
  })) assert.equal(body.get(key), value, key);
  assert.equal(body.has("payment_method_types[0]"), false);
  assert.deepEqual(Object.keys(result).sort(), ["expires_at", "id", "url"]);
  assert.equal(result.id, "cs_test_synthetic123");
  assert.equal(result.url, fixture().url);
});

test("gift: English, exact whole price and correlation metadata", async () => {
  const gift = { ...order, kind: "gift", amountCents: 2500, locale: "en", name: "Synthetic gift" };
  const fake = stub(fixture({ amount_total: 2500, metadata: {
    order_kind: "gift", order_id: order.orderId, attempt_id: order.attemptId,
  } }));
  await createSandboxCheckout(gift, config, fake.send);
  const body = new URLSearchParams(fake.calls[0].init.body);
  assert.equal(body.get("line_items[0][price_data][unit_amount]"), "2500");
  assert.equal(body.get("locale"), "en");
  assert.equal(body.get("metadata[order_kind]"), "gift");
  assert.equal(body.get("payment_intent_data[metadata][order_kind]"), "gift");
});

test("same attempt always uses same key and canonical UUID casing; different attempt changes key", async () => {
  const first = stub();
  const upper = stub();
  await createSandboxCheckout(order, config, first.send);
  await createSandboxCheckout({ ...order, orderId: order.orderId.toUpperCase(), attemptId: order.attemptId.toUpperCase() }, config, upper.send);
  assert.equal(new Headers(first.calls[0].init.headers).get("idempotency-key"),
    new Headers(upper.calls[0].init.headers).get("idempotency-key"));
  assert.equal(String(first.calls[0].init.body), String(upper.calls[0].init.body));
  const next = { ...order, attemptId: "bda21f48-cde9-492d-b053-a16c994175cc" };
  const third = stub(fixture({ metadata: { order_kind: order.kind, order_id: order.orderId, attempt_id: next.attemptId } }));
  await createSandboxCheckout(next, config, third.send);
  assert.notEqual(new Headers(first.calls[0].init.headers).get("idempotency-key"),
    new Headers(third.calls[0].init.headers).get("idempotency-key"));
});

for (const [name, changes] of Object.entries({
  "live key": { secretKey: "sk_live_fake" },
  "publishable key": { secretKey: "pk_test_fake" },
  "restricted live key": { secretKey: "rk_live_fake" },
  "empty test suffix": { secretKey: "sk_test_" },
  "whitespace in key": { secretKey: "sk_test_bad key" },
  "missing key": { secretKey: undefined },
})) test("reject configuration before networking: " + name, async () => {
  const fake = stub();
  await assert.rejects(createSandboxCheckout(order, { ...config, ...changes }, fake.send), assertError("INVALID_CHECKOUT_CONFIGURATION"));
  assert.equal(fake.calls.length, 0);
});

for (const [name, changes] of Object.entries({
  "too small": { amountCents: 49 },
  "too large": { amountCents: 1000001 },
  "fraction": { amountCents: 125.5 },
  "negative": { amountCents: -50 },
  "NaN": { amountCents: NaN },
  "string amount": { amountCents: "12500" },
  "invalid order ID": { orderId: "not-uuid" },
  "invalid attempt ID": { attemptId: "not-uuid" },
  "empty title": { name: " " },
  "long title": { name: "a".repeat(201) },
  "missing title": { name: undefined },
  "invalid kind": { kind: "custom" },
  "invalid locale": { locale: "fr" },
})) test("reject invalid order before networking: " + name, async () => {
  const fake = stub();
  await assert.rejects(createSandboxCheckout({ ...order, ...changes }, config, fake.send), assertError("INVALID_CHECKOUT_CONFIGURATION"));
  assert.equal(fake.calls.length, 0);
});

for (const amountCents of [50, 1000000]) test("accept exact amount boundary " + amountCents, async () => {
  const fake = stub(fixture({ amount_total: amountCents }));
  await createSandboxCheckout({ ...order, amountCents }, config, fake.send);
  assert.equal(fake.calls.length, 1);
});

for (const origin of ["http://example.invalid", "not-a-url", "https://example.invalid/path",
  "https://example.invalid/?x=1", "https://example.invalid/#x", "https://user:pw@example.invalid"])
  test("reject unsafe return origin " + origin, async () => {
    const fake = stub();
    await assert.rejects(createSandboxCheckout(order, { ...config, siteOrigin: origin }, fake.send), assertError("INVALID_SITE_ORIGIN"));
    assert.equal(fake.calls.length, 0);
  });

for (const [name, changes] of Object.entries({
  "live session": { livemode: true },
  "missing test mode": { livemode: undefined },
  "live ID": { id: "cs_live_synthetic" },
  "empty ID suffix": { id: "cs_test_" },
  "malformed ID": { id: "cs_test_bad id" },
  "wrong amount": { amount_total: 12499 },
  "wrong currency": { currency: "eur" },
  "wrong object": { object: "payment_intent" },
  "wrong mode": { mode: "subscription" },
  "expired status": { status: "expired" },
  "already complete": { status: "complete" },
  "already paid": { payment_status: "paid" },
  "card not eligible": { payment_method_types: [] },
  "additional method": { payment_method_types: ["card", "us_bank_account"] },
  "missing methods": { payment_method_types: undefined },
  "wrong order": { client_reference_id: "different" },
  "wrong metadata": { metadata: { order_kind: "appointment", order_id: order.orderId, attempt_id: "different" } },
  "missing metadata": { metadata: null },
  "fractional expiry": { expires_at: 1.5 },
  "past expiry": { expires_at: 1 },
  "null URL": { url: null },
})) test("reject inconsistent Checkout response: " + name, async () => {
  await assert.rejects(createSandboxCheckout(order, config, stub(fixture(changes)).send), assertError("INVALID_STRIPE_RESPONSE"));
});

for (const url of ["https://example.invalid", "https://checkout.stripe.com.evil.invalid/",
  "http://checkout.stripe.com/c/pay/x", "https://fake@checkout.stripe.com/c/pay/x",
  "https://checkout.stripe.com:8443/c/pay/x", "not-a-url", "https://checkout.stripe.com/"])
  test("reject invalid Checkout URL " + url, async () => {
    await assert.rejects(createSandboxCheckout(order, config, stub(fixture({ url })).send), assertError("INVALID_CHECKOUT_URL"));
  });

for (const payload of [null, [], "unexpected"]) test("reject wrong JSON shape: " + JSON.stringify(payload), async () => {
  await assert.rejects(createSandboxCheckout(order, config, stub(payload).send), assertError("INVALID_STRIPE_RESPONSE"));
});

test("malformed JSON is sanitized", async () => {
  await assert.rejects(createSandboxCheckout(order, config, async () => new Response("not JSON")), assertError("INVALID_STRIPE_RESPONSE"));
});

for (const status of [400, 401, 402, 409, 429, 500]) test("HTTP error " + status + " fails closed without automatic retry", async () => {
  let calls = 0;
  await assert.rejects(createSandboxCheckout(order, config, async () => {
    calls++;
    return new Response("private provider details", { status });
  }), assertError("STRIPE_CHECKOUT_UNAVAILABLE"));
  assert.equal(calls, 1);
});

for (const error of [new TypeError("private networking detail"), new DOMException("private timeout detail", "TimeoutError")])
  test("network/timeout errors are sanitized and never retry: " + error.name, async () => {
    let calls = 0;
    await assert.rejects(createSandboxCheckout(order, config, async () => { calls++; throw error; }), assertError("STRIPE_CHECKOUT_UNAVAILABLE"));
    assert.equal(calls, 1);
  });

test("HTTP failure exposes only status and validated request ID, never the provider body", async () => {
  const fake = async () => new Response("private provider details", {
    status: 400, headers: { "Request-Id": "req_synthetic123" },
  });
  await assert.rejects(createSandboxCheckout(order, config, fake), (e) =>
    e instanceof StripeCheckoutUnavailable && e.message === "STRIPE_CHECKOUT_UNAVAILABLE" &&
    e.httpStatus === 400 && e.requestId === "req_synthetic123" &&
    !JSON.stringify(e).includes("private provider details"));
});

test("HTTP failure discards invalid request ID", async () => {
  const fake = async () => new Response("private", {
    status: 400, headers: { "Request-Id": "not a request ID" },
  });
  await assert.rejects(createSandboxCheckout(order, config, fake), (e) =>
    e instanceof StripeCheckoutUnavailable && e.httpStatus === 400 && e.requestId === undefined);
});
