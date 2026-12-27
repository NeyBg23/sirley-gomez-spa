# Stripe Checkout QA (offline)

From the repository root, with Node.js 24 (the repository's declared version):

```sh
node --test scripts/stripe-checkout-qa/checkout.test.mjs
```

No installation, credentials, Stripe account, Supabase connection, Docker,
or hosted CI is required. Every request uses an injected fake transport.
The test fixtures contain no customer information and cannot create Stripe
objects. The tests validate the actual TypeScript helper, not a copy of it.

Separate SQL regression:
```sh
npm --prefix scripts/stripe-sql-qa ci --ignore-scripts --no-audit --no-fund
npm --prefix scripts/stripe-sql-qa test
```

## Scope and deployment gates

- The helper only accepts sandbox secret keys. The caller must use trusted
  database values, verify the configured Stripe account, and claim a stable
  attempt in the isolated ledger before sending a request.
- The helper uses the Endive API's `allowed_payment_method_types` filter and
  verifies that the response lists exactly card. Do not send the removed
  `payment_method_types` parameter on Session creation.
- The helper creates a card-only USD Checkout Session. It explicitly excludes
  automatic currency conversion and automatic tax for this exact-total
  sandbox contract. Tax and invoicing are not implemented in this phase.
- Each attempt UUID determines the Stripe idempotency key, and correlation
  metadata is included in the Session and PaymentIntent. Keep the request
  parameters immutable for an attempt. Never create a new attempt after a
  timeout or ambiguous response without reconciling with the provider; an
  idempotent replay may contain an old Session snapshot.
- No session creation route, payment result page, or webhook was deployed.
  The next test must use synthetic data in the authorized Stripe Sandbox,
  independent of the production database. Then validate a signed webhook,
  replay handling, concurrency, and the actual appointment/gift workflow.
  The return URL alone must never confirm a payment.
- The current ledger supports appointment and gift orders. A separate package
  fulfillment policy, if needed, must be agreed and tested before launch.

## Manual Sandbox smoke test (opt-in, Windows PowerShell)

Run the following from a checkout of `feature/stripe-payments` using Node.js 24.
First verify that the Stripe Dashboard is in Sirley Gómez Spa's Sandbox,
then obtain the existing **test secret key** (`sk_test_`). Never send the
key in a chat, put it in a command argument or save it to a file.

```powershell
$secret = Read-Host "Stripe TEST secret key (sk_test_)" -AsSecureString
try {
    ([System.Net.NetworkCredential]::new("", $secret).Password) |
        node scripts/stripe-checkout-qa/sandbox-smoke.mjs --create
} finally {
    Remove-Variable secret -ErrorAction SilentlyContinue
}
```

The masked input passes the secret to Node through private standard input,
not through command history, command arguments, or an environment file.
It is kept only in memory during the command. The script checks the
configured account ID and `livemode=false` first. It creates one synthetic
USD 1.00 card Checkout, repeats the identical successful POST with the same
idempotency key, then retrieves that session to independently confirm the
amount, status, and metadata. This creates Sandbox objects only, not a
payment; the session is unpaid. No real booking, customer, production site,
or hosted database is accessed. The return origin is example.com.

On success, the terminal prints `SANDBOX_CHECKOUT_SMOKE=PASS` and a local
Checkout URL. Do not share the URL or any key. At this point the next
manual test is to open the URL and pay only with Stripe's synthetic card
data. No real card should be used.

On HTTP failure, the runner also reports a safe status and Stripe request ID
when present, without printing the response body.
On failure or an interrupted request, do not rerun blindly. Review the
Sandbox and the synthetic attempt printed in the terminal first. A new run
uses a new synthetic attempt. No automatic retry occurs on ambiguity.

Offline regression for the smoke runner and Checkout helper:

```sh
node --test scripts/stripe-checkout-qa/*.test.mjs
```

These offline tests verify safety gates and mocked provider behavior. They
do not establish that a real Sandbox session has been created.
