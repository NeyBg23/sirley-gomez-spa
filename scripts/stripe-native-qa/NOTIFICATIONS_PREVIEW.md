# Notification capture — isolated Stripe Sandbox laboratory

Date: 2026-12-28 (America/Bogota). Builds on the operator-observed
[admin payment link acceptance](ADMIN_LINK_PREVIEW.md), tested application
commit `7008ed3`, evidence commit `58f47c3`.

## Scope

New **local-only** opt-in runner `--notifications-sandbox`. It runs the
same existing admin/manual payment flow, anonymous capability client,
Stripe test-account verification and disposable native PostgreSQL. It
also installs the draft `supabase/drafts/stripe_sandbox_notification_outbox.sql`
after manual approvals and adds a simulated notification inbox below
the admin payment panel. Existing modes continue to work without this
draft or inbox. No production routes/components, schema migrations,
hosted auth configuration, deployment, real payments, web messaging
provider, paid subscription or GitHub Actions execution are introduced.

These are durable-in-the-disposable-DB **notification intentions**, not
messages delivered to a real inbox or WhatsApp. No emails, SMS, push
notifications, provider calls or external delivery worker. The private
link is still generated and copied by the operator as before. Its raw
capability must never be persisted in this outbox or logs. The payment
link notice contains no usable URL and is a simulation only.

## Notification matrix

| Source of truth | Notice | Recipient |
| --- | --- | --- |
| First committed request | New request | Sirley/operator |
| First private link issued after approved/bound Checkout | Payment link ready | Customer |
| Committed provider-verified paid appointment | Payment confirmed | Both |
| Committed rejection | Request declined | Customer |
| Committed provider-verified expiry | Payment expired | Both |
| Approval enters ambiguous review | Review required | Sirley/operator only |

The link notice is a single first-issuance event, not resending on
rotation. Before a future real send, revalidate current payment state,
deadline and access capability; do not use an old notice to infer that
the link is still valid. Mere approval, local capability expiry, invalid
signature, cancelled browser navigation or failed approval does not emit
a paid/expired notice. The history is not a current delivery queue.

## Transaction and access model

- The append-only outbox has a unique request/kind/audience key, so a
  repeated event, concurrent same request, or rotation cannot create
  another identical intent. Triggers on the approval row and the
  authoritative appointment transition are in the same transaction as
  the source change; rollback removes the intent. Existing verified
  event evidence and hold-to-attempt binding are required for paid/expired
  events. A trigger failure rolls back the state change, not merely the
  notice; the existing signed-webhook retry path is authoritative.
- RLS, explicit revokes and service-only grants; SQL list RPC checks the
  current operator allowlist. No direct public table access. The table
  stores only UUID keys, event kind, recipient role and creation time,
  not email, phone, message, raw capability or Stripe IDs. The projection
  selects the most recent 100 notices with date, slot, audience, locale,
  trusted amount when available and creation time. Spanish operator and
  Spanish/English customer preview text is rendered in the lab.
- The local `POST /api/qa/notifications` endpoint is enabled solely in
  the new mode. Requires loopback Host, matching Origin and temporary
  HttpOnly admin cookie; RPC rechecks the actor. The public capability
  route cannot read it. Polling and a manual refresh are reads only.
  The lab token/cookie is NOT actual hosted Supabase authentication.

## Native Windows acceptance (free, no Docker)

First finish current evidence: privately retain sanitized final webhook
status/outcome and booking counters from the previous mode if available.
Stop both old lab and listener (Ctrl+C); wait for `LOCAL_CLUSTER_REMOVED=PASS`.
This removes only the local disposable cluster, not Stripe Sandbox history.

```powershell
cd "$env:TEMP\sirley-stripe-qa-d8224210e37b46a59660125c76e164b2"
git pull --ff-only
git rev-parse --short HEAD
npm.cmd --prefix scripts/stripe-native-qa test
```

Expected: `NATIVE_CONCURRENCY_CHECKS=55` and
`NATIVE_CONCURRENCY_QA=PASS`. No new dependencies.

First PowerShell (only one Stripe listener):

```powershell
stripe listen --events "checkout.session.completed,checkout.session.expired" --forward-to http://127.0.0.1:4242/webhook
```

Second PowerShell (same checkout):

```powershell
$sk = Read-Host "Clave secreta Stripe de prueba" -AsSecureString
$wh = Read-Host "Clave webhook del listener" -AsSecureString
try {
    @(
        [System.Net.NetworkCredential]::new("", $sk).Password
        [System.Net.NetworkCredential]::new("", $wh).Password
    ) | node scripts/stripe-native-qa/local-preview.mjs --notifications-sandbox
} finally {
    Remove-Variable sk,wh -ErrorAction SilentlyContinue
}
```

Open the printed loopback admin URL and enter the private operator token
locally. Expect `NOTIFICATIONS_SIMULATION=ON`, in addition to the previous
Sandbox and DB guards. No secrets or private links in shared logs.

1. Register one fictional request. Inbox: exactly one new-request notice.
2. Approve it. Still one notice; no link notice until issuance.
3. Generate the private link; inbox: two notices. Optionally rotate before
   sharing, and verify count remains two.
4. Copy the current original link, open it in a fresh private browser,
   close that window and reopen the original link without logging in.
   Pay only with the Stripe test card. Wait for paid/reserved and refresh
   the admin. Inbox: four notices (one payment confirmation for each
   simulated recipient). Verify `WEBHOOK_HTTP_STATUS=200`,
   `WEBHOOK_OUTCOME=applied`, `BOOKING_CONFIRMED_COUNT=1`,
   `BOOKING_PAID_RECEIPTS=1`, `NOTIFICATION_CAPTURE_COUNT=4`.
5. Register a second fictional request at a free time and reject it.
   Inbox: six total notices, including customer rejection. No second
   Stripe Checkout should be created. Do not wait for real expiry to
   exercise that case; the synthetic suite verifies it.
6. Stop both processes and check cleanup. Do not share the token, raw
   private link, Checkout URL or secrets.

## Verification

- Native PostgreSQL 17.12 with separate connections: **55/55 PASS**
  (45 existing + 10 new): atomic rollback, replay, no preissuance notice,
  rotation dedup, minimal projection, paid and distinct/same event replay,
  rejection and conflicting approval, ambiguous review, local timer
  versus verified expiry, true concurrent repeated submission, public
  role denial and operator revocation.
- Chromium real local components with **synthetic Stripe transport**:
  `node scripts/stripe-native-qa/manual-link.browser.test.mjs --notifications`
  with an existing isolated Chromium binary in CHROME_PATH. Four notices
  after verified payment, unchanged after replay; six after a new
  rejected request. Browser opened/reopened in fresh contexts, invalid
  signature rejected, one Checkout, inbox denied to unauthenticated actor.
- Existing SQL and webhook/replay suite: **88/88 webhook/replay tests
  PASS** plus embedded SQL checks; no external Stripe or database access.
- Strict targeted TypeScript check for the new inbox: PASS.
- Actual Stripe Sandbox + notification inbox Windows walk-through
  remains an operator acceptance step; prior real Sandbox evidence is
  for the payment-link flow, not for this new mode.

## Remaining

Public intake, abuse/rate controls, authenticated hosted integration,
receipt lookup beyond link expiry, final payment deadline, reconciliation,
refund rules, and production rollout remain separate. Before adding
actual messages, agree channels, business sender and recipients, consent,
email/phone verification, secure link delivery and retention, provider
costs/quotas, idempotency and retry/dead-letter semantics. The capture
table is intentionally not a production delivery worker or audit retention
service. All requirements must be tested in an explicitly approved
isolated deployment before production.

## Windows operator evidence before prioritizing payments

On application commit `1c66c61`, Ferney supplied a Windows PowerShell
run with all 55 checks PASS (PostgreSQL 17.12, temporary cluster removed).
Screenshots of the isolated admin panel showed one captured new-request
notice and then two notices after approval and private link issuance.
The operator chose to finish payments first; the four/six-notice real
Sandbox walk-through remains incomplete. No notification recipient
addresses, provider credentials, raw private links or screenshots are
committed. See [customer intake](CUSTOMER_INTAKE_PREVIEW.md).
