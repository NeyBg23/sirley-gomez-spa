# Stripe SQL contract QA (local, isolated)

From the repository root, with Node.js and npm:

```sh
npm --prefix scripts/stripe-sql-qa ci --ignore-scripts --no-audit --no-fund
npm --prefix scripts/stripe-sql-qa test
```

The runner uses a temporary in-memory PostgreSQL instance (PGlite), creates
mock Supabase database roles, applies the draft SQL and runs the contract
checks. It does not require Docker, GitHub Actions, a Supabase connection,
Stripe credentials or a paid service. The first install needs npm access.
The database is discarded on exit.

This is SQL-only validation, not an end-to-end Supabase or Stripe test.
PGlite uses a single database connection, so concurrent-session behavior
must be validated separately before deploying. Do not run the draft or
test SQL against production.

## Sandbox signed webhook contract

The same `npm test` command now runs the original SQL contract plus the
webhook tests (Node.js 24). The new draft `stripe_sandbox_webhook.sql` is
applied after the original ledger schema **only in an isolated database**.
The tests independently sign synthetic snapshot-event bytes using Node's
HMAC implementation and exercise the actual TypeScript receiver and
PostgreSQL RPC, with the Supabase roles and default grants simulated.

The receiver is an unexposed function, not a deployed endpoint. It uses a
dedicated `whsec_` signing secret, verifies the raw body and timestamp
(with a five-minute tolerance), then validates a Sandbox, Endive API
version `2026-11-18.endive` snapshot `checkout.session.completed` event.
Only paid, correlated USD card sessions are eligible. The server must
persist the session ID against a claimed synthetic attempt before it can
be marked paid. The SQL function trusts only a server-side signature
verification adapter and is unavailable to public database roles.

The event receipt and payment transition are atomic. Duplicate events,
including distinct event IDs for the same successful session, cannot
re-apply payment; old events cannot reverse refund state. Mismatches
are recorded as review without marking the attempt paid. Any review
linked to an order blocks automatic Checkout claims until manual
reconciliation (a review-resolution workflow is not implemented yet).
A binding race or database failure is retryable, not acknowledged.
No raw payload, signing secret, customer details or Checkout URL is stored.

Scope: this does not process delayed methods, refunds or expiration events,
issue gift cards, confirm bookings, register a Stripe destination, or
deploy a Supabase function. PGlite's single connection cannot prove
multi-session concurrent behavior. Before deployment validate the actual
Stripe CLI locally (snapshot events with the pinned API version, dedicated
Sandbox signing secret), using a synthetic order/attempt bound to its
Checkout session; verify real event delivery, retry and signature behavior.
Also validate concurrent PostgreSQL connections, an explicit review
resolution workflow, and reconciliation against Stripe before enabling
business fulfillment. Never use these drafts in production.

Manual Checkout baseline (2026-12-27): the user ran the Sandbox smoke
runner and then confirmed the same synthetic Session directly via Stripe
API: `livemode=false`, `status=complete`, `payment_status=paid`,
`amount_total=100`, `currency=usd`. This confirms Checkout but is not
evidence of webhook delivery.
