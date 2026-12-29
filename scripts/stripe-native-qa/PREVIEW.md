# Automatic booking private Sandbox preview — NOT deployed

Historical automatic flow only. See [ADMIN_LINK_PREVIEW.md](ADMIN_LINK_PREVIEW.md) for the current manual approval + capability path; both remain gated off by default.

The existing public booking form and admin workflow remain in their
original manual mode. A separate **administrator-only** view at
`/sandbox/booking` reuses the bilingual BookingForm, restricts services
to a single session, submits a temporary booking hold and returns an
eligible Stripe test Checkout URL. Its `/payment/result` page queries an
authoritative, minimal server-side ledger projection; it explicitly
ignores any callback session ID or cancellation query flag as evidence
of payment. A displayed catalog revision must match the availability
revision and the locked SQL catalog row. The browser retains only a
random request UUID in per-tab session storage, not customer details
or Checkout URLs. The same request and immutable deadline are reused
after an ambiguous response; a verified terminal result allows a
new test reservation.

## Gates — default OFF

Do not set any of the following variables in production. A separate
authorized isolated preview database and HTTPS preview origin are
required, with the draft schema installed only in that database and an
authorized verified administrator. No such environment is deployed or
configured by this commit. The draft names and QA-only references are
intentional. The preview is not a public checkout activation.

**Next server environment** (no Stripe secret here):
- `STRIPE_SANDBOX_PREVIEW_ENABLED=true` (otherwise 404).
- `NEXT_PUBLIC_SITE_URL`: distinct HTTPS preview, never the production
  Netlify host. Incoming Host must match.
- `NEXT_PUBLIC_SUPABASE_URL` and `STRIPE_SANDBOX_PREVIEW_DB_URL`: exact same
  explicitly approved isolated project URL, distinct from production.
- Existing preview publishable key and administrator session.

**Supabase Edge isolated environment**:
- `STRIPE_SANDBOX_BOOKING_ENABLED=true` (otherwise 404).
- `STRIPE_SANDBOX_DB_URL`: exact same isolated URL as runtime
  `SUPABASE_URL`. The equality check is a guard, not a substitute for
  verifying the project is genuinely isolated before configuration.
- `STRIPE_SANDBOX_SITE_ORIGIN`: same distinct HTTPS preview origin.
- `STRIPE_SANDBOX_SECRET_KEY`: test secret, never a live key, from sandbox
  account `acct_1UjkPlQ3GRVwfYIA`.
- `STRIPE_SANDBOX_WEBHOOK_SECRET`: dedicated sandbox endpoint/CLI signing
  secret. Neither secret is exposed to Next.js, browser or Git.

The Next proxy allows only preview availability/start/status when its gate
matches and forwards the administrator JWT. The Edge independently checks
its gate, verifies the authenticated and authorized administrator for those
three calls, and derives the trusted requester hash. The webhook is not
forwarded through the Next proxy; its eventual direct Edge destination is
`/functions/v1/spa-api/sandbox/booking/webhook`. It requires the same Edge
gate and Stripe raw HMAC signature, timestamp, snapshot API version,
Sandbox account/mode, and current Checkout readback. Only
`checkout.session.completed` (paid) and
`checkout.session.expired` (expired/unpaid) can change linked bookings.
The receiver returns retryable HTTP 503 on a known booking's provider,
correlation or database failure, never successful acknowledgment of an
uncommitted write. Unrelated sandbox events are ignored.

## Integrated contract

- Verify account and balance livemode **before** claiming a slot.
- Read amount/title/deadline/IDs from the SQL snapshot, not browser data.
- Use one stable attempt-specific idempotency key and serialized SQL hold.
- Send the immutable 31-minute deadline to Checkout, verify fresh response
  via Stripe GET, check card/USD/amount/metadata/expiry/redirect URLs and bind
  before returning a validated test Checkout link. A bound retry reads the
  existing session instead of creating another. The legacy smoke path
  remains unchanged; the preview success/cancel URLs contain their language
  but no session ID/capability.
- On an ambiguous creation within the provider minimum window, the exact
  same key/parameters may be replayed. An unbound request beyond that
  window remains blocked for reconciliation; no new session is created.
- A signed payment or expiration event requires an independent current
  Stripe readback before applying the existing atomic ledger and booking
  contract. The client sees only state, reference, amount and deadline.
- Expiration is not inferred from local time or a browser cancellation.
  Never release a slot if the provider cannot verify expiry without payment.

## Test results (2026-12-28)

- `node --test scripts/stripe-checkout-qa/*.test.mjs`: **90/90 PASS**.
- `npm --prefix scripts/stripe-sql-qa test`: SQL contract plus **88/88 PASS**.
- `npm --prefix scripts/stripe-native-qa test`: **35/35** checks passed
  on three clean PostgreSQL 17.12 clusters with three actual independent
  connections. This comprises prior 26 checks plus:
  1. Disabled/misconfigured Edge gate.
  2. Preview host/flag/DB and Stripe test URL guards.
  3. Account/livemode gates before creating holds.
  4. Create, fresh readback, bind and reuse of existing test URL.
  5. Lost create response, same idempotency key, one provider object.
  6. Signed paid event, corroborating readback, transient DB retry and duplicate.
  7. Signed expiration, corroborating readback, duplicate and slot reuse.
  8. Minimal non-PII status projection.
  9. Mismatched return URL rejected before binding; exact retry succeeds.
- Targeted TypeScript 5.9.3 strict/noEmit check passed on fetched changed
  frontend modules and their dependencies, and separately on the Edge
  source with installed project Supabase/Zod dependencies and a minimal
  Deno ambient declaration for static checking. The complete Next.js
  build, browser rendering, actual Deno Edge runtime and real Stripe
  Checkout/expiry delivery through this new preview were not tested.
  Native QA used only a fake Stripe HTTP transport and synthetic data.
  No external API or hosted database was accessed by the tests.

## Before enabling even a test preview

Arrange a genuinely isolated environment and operator approval, run the
actual Sandbox create/pay/expire + Stripe CLI signed event deliveries
without real cards (or a local native harness), and reproduce the
frontend in a test browser. Add reconciliation for ambiguous or stale
unbound requests, genuine provider delivery failure recovery, and
accessible recovery/abuse controls before any public use. Never clear
an ambiguous hold speculatively. Test DST boundaries, actual Supabase
roles/runtime and admin display; no per-service manual flag, paid
cancellation/refunds, package or gift card fulfillment, tax or invoicing
has been enabled. Keep both flags OFF until a separately authorized
isolated test, and require explicit subsequent approvals for production
deployment and live payments.

## Local browser lab

[LOCAL_PREVIEW.md](LOCAL_PREVIEW.md) describes the subsequent isolated
loopback lab reusing the actual booking/result components. Offline Chromium
QA passed with simulated Stripe; real Sandbox payment/expiry and the hosted
preview remain separately gated.
