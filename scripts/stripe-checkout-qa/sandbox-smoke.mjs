// Manual, opt-in Stripe Sandbox smoke test. Never reads production data,
// uses Supabase or accepts a real payment method. No credentials on disk.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createSandboxCheckout, StripeCheckoutUnavailable } from "../../supabase/functions/spa-api/stripe-checkout.ts";

const EXPECTED_ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";
const STRIPE_API_VERSION = "2026-11-18.endive";
const AMOUNT_CENTS = 100;
const SITE_ORIGIN = "https://example.com";

async function readStripe(path, key, send, failureCode) {
  try {
    const response = await send("https://api.stripe.com/v1/" + path, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + key,
        "Stripe-Version": STRIPE_API_VERSION,
      },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error();
    const value = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    // Never dump provider response bodies, credentials or networking details.
    throw new Error(failureCode);
  }
}

export async function runSandboxSmoke(key, send = fetch, report = () => {}) {
  if (typeof key !== "string" || !/^sk_test_[A-Za-z0-9_]+$/.test(key)) {
    throw new Error("TEST_KEY_MISSING_OR_INVALID");
  }

  const account = await readStripe("account", key, send, "ACCOUNT_CHECK_FAILED");
  if (account.object !== "account" || account.id !== EXPECTED_ACCOUNT) {
    throw new Error("UNEXPECTED_STRIPE_ACCOUNT");
  }
  report("ACCOUNT_MATCH=PASS");

  const balance = await readStripe("balance", key, send, "MODE_CHECK_FAILED");
  if (balance.object !== "balance" || balance.livemode !== false) {
    throw new Error("NOT_SANDBOX");
  }
  report("SANDBOX_MODE=PASS");

  // Isolated synthetic fixture. No existing customer, booking or gift is used.
  const order = {
    kind: "appointment",
    orderId: randomUUID(),
    attemptId: randomUUID(),
    amountCents: AMOUNT_CENTS,
    name: "QA only - synthetic spa test",
    locale: "en",
  };
  const config = { secretKey: key, siteOrigin: SITE_ORIGIN };
  report("SYNTHETIC_ATTEMPT=" + order.attemptId);
  const first = await createSandboxCheckout(order, config, send);
  report("CHECKOUT_CREATED=PASS");
  report("SESSION_ID=" + first.id);

  // Only after a confirmed successful first POST, repeat the exact same request.
  // On any ambiguous failure stop; do not generate a new attempt automatically.
  const repeated = await createSandboxCheckout(order, config, send);
  if (first.id !== repeated.id || first.url !== repeated.url ||
      first.expires_at !== repeated.expires_at) {
    throw new Error("IDEMPOTENCY_MISMATCH");
  }
  report("IDEMPOTENCY_REPLAY=PASS");

  const session = await readStripe(
    "checkout/sessions/" + encodeURIComponent(first.id), key, send, "SESSION_RETRIEVAL_FAILED",
  );
  if (session.object !== "checkout.session" || session.id !== first.id ||
      session.livemode !== false || session.mode !== "payment" ||
      session.status !== "open" || session.payment_status !== "unpaid" ||
      !Array.isArray(session.payment_method_types) ||
      session.payment_method_types.length !== 1 || session.payment_method_types[0] !== "card" ||
      session.amount_total !== AMOUNT_CENTS || session.currency !== "usd" ||
      session.client_reference_id !== order.orderId ||
      session.metadata?.order_id !== order.orderId ||
      session.metadata?.attempt_id !== order.attemptId ||
      session.metadata?.order_kind !== order.kind ||
      session.expires_at !== first.expires_at) {
    throw new Error("SESSION_VERIFICATION_FAILED");
  }
  report("SESSION_READBACK=PASS");
  report("TEST_AMOUNT=1.00 USD");
  report("PAYMENT_STATUS=unpaid");
  report("SANDBOX_CHECKOUT_SMOKE=PASS");
  return first;
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--create" || process.stdin.isTTY) {
    console.error("STOP: use the documented private stdin input and explicit --create flag.");
    process.exitCode = 1;
  } else {
    try {
      const key = (readFileSync(0, "utf8")).trim();
      if (key.length > 512) throw new Error("TEST_KEY_MISSING_OR_INVALID");
      const session = await runSandboxSmoke(key, fetch, line => console.log(line));
      // Only display the link locally, after all independent checks pass.
      console.log("OPEN_CHECKOUT_LOCALLY=" + session.url);
      console.log("Use Stripe test card data only. Do not share the Checkout URL.");
    } catch (error) {
      const safe = error instanceof Error && /^[A-Z_]+$/.test(error.message)
        ? error.message : "UNEXPECTED_SMOKE_ERROR";
      console.error("SANDBOX_CHECKOUT_SMOKE=FAIL:" + safe);
      if (error instanceof StripeCheckoutUnavailable) {
        if (error.httpStatus !== undefined) console.error("STRIPE_HTTP_STATUS=" + error.httpStatus);
        if (error.requestId) console.error("STRIPE_REQUEST_ID=" + error.requestId);
      }
      console.error("STOP: do not repeat blindly. Inspect Stripe Sandbox first.");
      process.exitCode = 1;
    }
  }
}
