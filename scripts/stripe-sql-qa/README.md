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
multi-session concurrent behavior. The manual replay below verifies actual Stripe CLI delivery and duplicate
handling with the pinned snapshot API version and a dedicated Sandbox
signing secret. Before deployment, separately validate genuine failure/retry
recovery, concurrent PostgreSQL connections, an explicit review resolution
workflow, and reconciliation against Stripe before enabling business fulfillment. Never use these drafts in production.

Manual Checkout baseline (2026-12-27): the user ran the Sandbox smoke
runner and then confirmed the same synthetic Session directly via Stripe
API: `livemode=false`, `status=complete`, `payment_status=paid`,
`amount_total=100`, `currency=usd`. This confirms Checkout but is not
evidence of webhook delivery.

## Manual Stripe CLI replay (Windows PowerShell, no new payment)

Use Node.js 24 and the authorized Stripe CLI Sandbox profile for
`acct_1UjkPlQ3GRVwfYIA`. Use the same paid, synthetic USD 1.00 Session from
the earlier smoke test. The runner only makes read-only Stripe API requests,
seeds a fresh in-memory ledger, and listens on loopback (port 4242).
It refuses live keys, other accounts, non-synthetic/unpaid Sessions,
ambiguous event discovery and unexpected snapshot versions. No production
database, new Checkout Session, real card or hosted webhook is involved.

In the first terminal, from the repository root:
```powershell
git pull --ff-only
npm.cmd --prefix scripts/stripe-sql-qa ci --ignore-scripts --no-audit --no-fund
stripe listen --events=checkout.session.completed --forward-to http://127.0.0.1:4242/webhook
```
If needed, authenticate the CLI and confirm its Sandbox account first.
Keep this terminal open and copy its dedicated `whsec_` secret privately.

In a second terminal, from the repository root, substitute the previously
paid Session ID (not the Checkout URL) for SESSION_ID. Enter the Sandbox
secret key and the **CLI** signing secret using masked input, never in a
command argument, chat message, screenshot or saved configuration.
```powershell
$sk = Read-Host "Stripe TEST secret key (sk_test_)" -AsSecureString
$wh = Read-Host "Stripe CLI signing secret (whsec_)" -AsSecureString
try {
    @(
        [System.Net.NetworkCredential]::new("", $sk).Password
        [System.Net.NetworkCredential]::new("", $wh).Password
    ) | node scripts/stripe-sql-qa/webhook-replay.mjs --replay SESSION_ID
} finally {
    Remove-Variable sk,wh -ErrorAction SilentlyContinue
}
```

Wait for `LOCAL_LISTENER_READY` and `EVENT_ID`. In a third terminal
using the same Sandbox CLI profile, replay the reported event:
```powershell
stripe events resend EVENT_ID
```
Wait for `WEBHOOK_APPLIED=PASS`, `LEDGER_STATUS=paid`,
`LEDGER_EVENT_COUNT=1`, and `WEBHOOK_HTTP_STATUS=200`. Replay the same
event once more and expect `WEBHOOK_DUPLICATE=PASS`, unchanged paid
status, exactly one applied receipt and HTTP 200. Stop both listeners
with Ctrl+C when finished; the in-memory ledger is discarded.
If the command cannot find or forward the existing event, stop for
diagnosis; do not create another payment or register a remote destination
as a workaround. Do not share secrets or event payloads.

The offline replay driver tests use fake Stripe readbacks, actual local
HTTP deliveries with synthetic signatures, and the real isolated SQL
contract. They do not prove actual Stripe CLI delivery; that is the
purpose of this manual step. Concurrent PostgreSQL sessions and business
fulfillment remain separate deployment gates.

## Manual replay result (2026-12-28)

**PASS** — Operator-reported Windows PowerShell output for commit `28b0f1f`.
The CLI was connected to the intended Sandbox and used API version
`2026-11-18.endive`. The runner read back the same existing, paid synthetic
USD 1.00 card Checkout from the earlier smoke test. No new Checkout or
charge was created. The listener was bound to `127.0.0.1:4242` and the
PostgreSQL ledger was initialized in memory with a pending attempt.

| Verification | Result |
| --- | --- |
| `ACCOUNT_MATCH`, `SANDBOX_MODE`, `PAID_SYNTHETIC_SESSION` | PASS |
| `EXISTING_EVENT_FOUND`, `ISOLATED_LEDGER_PENDING` | PASS |
| First signed Stripe CLI delivery: `WEBHOOK_APPLIED` | PASS |
| First delivery: `LEDGER_STATUS`, `LEDGER_EVENT_COUNT`, `WEBHOOK_HTTP_STATUS` | paid, 1, 200 |
| Resend of the same event: `WEBHOOK_DUPLICATE` | PASS |
| Duplicate delivery: `LEDGER_STATUS`, `LEDGER_EVENT_COUNT`, `WEBHOOK_HTTP_STATUS` | paid, 1, 200 |
| `WEBHOOK_REPLAY_QA` for both deliveries | PASS |

Evidence: the operator pasted the runner's status lines for both deliveries.
No keys, customer data, event payloads, or Checkout URLs are recorded here.
This closes the local signed-delivery and same-event idempotency milestone.
It is not a deployed Supabase integration or proof of multi-connection
concurrency, failed-delivery retry recovery, refunds, or fulfillment.
Stop the local listeners after testing; no production DB, settings, routes,
webhook destinations, or live payments were modified by this QA.

## Native PostgreSQL concurrency milestone (2026-12-28)

The separate [native PostgreSQL QA runner](../stripe-native-qa/README.md)
passed eight deterministic concurrent-transaction scenarios using three
independent PostgreSQL 17 backends in a disposable local cluster, including
claims, duplicate events, reused PaymentIntents, binding/review races and
rollback/retry. This is an additional gate beyond PGlite. The isolated
native tests do not prove deployed Supabase behavior or genuine Stripe
HTTP retry recovery; those and business fulfillment remain pending.
