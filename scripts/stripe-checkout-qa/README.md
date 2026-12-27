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
