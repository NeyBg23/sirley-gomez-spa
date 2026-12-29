# Manual approval + customer payment link — Sandbox preview (2026-12-28)

## Scope and decision

The operator-proven paid Sandbox path is recorded in
[APPROVAL_PREVIEW.md](APPROVAL_PREVIEW.md). This milestone replaces the
per-tab-only approval capability with an independently reopenable payment
link, and adds a Stripe Sandbox module to the existing authorized admin
panel. No production database, site, deployment, account configuration,
live payment, paid service or GitHub Actions test is used.

**Current intake is admin-simulated, not the public production form.**
The admin registers a synthetic single-session request using fake contact
details, the approved catalog revision and available slot. The existing
public manual appointment form remains unchanged. Public intake/abuse
controls, feature-by-feature migration to the production appointment
workflow and deliberate customer notification are subsequent work.

## Model

1. The request is stored with a unique request ID and immutable server
   payload. Submission does not create a booking hold or call Stripe.
2. An authorized administrator approves or rejects. Approval takes a row
   lock and claims the existing calendar slot and one ledger attempt in the
   same DB transaction. Catalog/schedule/price rules and overlaps are
   rechecked; failures roll back. No administrator can bypass the hold
   payment guard by manually marking the linked appointment confirmed.
3. Only following approval does the existing adapter prepare and verify one
   Stripe test Checkout; it binds it durably before approving issuance.
   Ambiguous failure routes to review (never auto-retry or free the slot).
4. The administrator generates a private customer link. Edge creates 32
   random bytes encoded in hex, persists only SHA-256 of the key, and
   returns the secret once to the administrator over the no-store API.
   The browser builds `/sandbox/payment#<capability>`, avoiding a secret
   in the HTTP URL/path/query/server log. The page reads the fragment and
   replaces it with a clean URL; a per-tab copy supports the Checkout
   redirect. **Keep the original link privately** to reopen it in another
   tab, browser or device without operator credentials.
5. Only the key's matching, approved and bound request is readable/payable.
   Public API responses contain only reference, state, trusted amount,
   deadline and, on explicit pay, a verified Stripe test Checkout URL.
   No customer details, internal IDs, hashes or operator credentials
   are exposed. Link rotation invalidates the old app capability. It
   does NOT invalidate a Stripe URL already handed to a client; that
   session retains its provider deadline.
6. The **provisional QA deadline** is the existing immutable 31-minute
   hold from approval. It is constrained by Stripe Checkout's expiration
   and rechecked by the database and adapter. Do not assume that this
   is the business's final payment window. Expired app access alone never
   releases a slot; only verified provider expiry does. A paid link can
   read its receipt until the capability deadline; afterward a separate
   notification/receipt mechanism is needed.
7. The signed webhook plus current Stripe readback updates the existing
   ledger and appointment atomically. The admin list reflects the payment
   state. The customer redirect alone cannot confirm payment.

## Access boundaries and configuration (do not enable in production)

New file `supabase/drafts/stripe_sandbox_manual_approvals.sql` is a
draft, not a migration; install it only after the initial schema,
`stripe_sandbox_ledger.sql`, `stripe_sandbox_webhook.sql`, and
`stripe_sandbox_booking_holds.sql` in a disposable database or explicitly
authorized separate Sandbox. The approval table and RPC functions grant
only the service role, use RLS and SECURITY INVOKER, and recheck the
administrator allowlist for every decision and issuance. Audit actor
UUIDs are preserved without preventing deletion of an administrator from
the allowlist. All operations are fixed/parameterized; no provider
credentials, raw capabilities, or Stripe links are stored in SQL.

In addition to the existing strictly gated preview configuration in
[PREVIEW.md](PREVIEW.md), both Next and Edge must have
`STRIPE_SANDBOX_MANUAL_ENABLED=true` in the **separate isolated preview**.
The Next gate requires the exact approved HTTPS origin and database URL;
the Edge gate requires the explicit identical project URL and exact
Stripe test account/mode. Do not set these in production. Equality of
URLs is not proof that an environment is isolated; operator confirmation
remains mandatory.

- `/admin` reveals the Stripe Sandbox module only when the gate is on.
  `/admin/payments` requires the existing verified Supabase Auth user
  and admins allowlist. In the enabled agenda, linked bookings carry only
  their payment state; manual confirmation/cancellation controls are hidden
  while completion of a paid appointment remains possible. The SQL guard
  is authoritative. No change to normal admin pages when disabled.
- Next proxy and Edge restrict `sandbox/manual/request|list|approve|reject|link`
  to authenticated admins. The preview form accepts only synthetic
  contact details. No anonymous request creation endpoint.
- `/sandbox/payment` and, in manual mode only, `/payment/result`
  can render without an admin token. Both are noindex, no-referrer,
  gated to the distinct preview host; data access requires the secret
  in a no-store POST to `sandbox/manual/access/status|pay`.
- Previous automatic `sandbox/booking/start|status` routes are blocked
  when the manual mode is on. Payment cannot be started through those
  routes even by an admin. The legacy modes remain available solely
  for prior isolated QA.
- The authenticated admin list never returns hashes, raw link secrets
  or full payloads; issuing a new link is the only raw-token response.
  No automatic WhatsApp, email or SMS is sent. A human copies the link.
- Verify actual Supabase Data API exposure, role grants and auth behavior
  in an authorized isolated deployment before any public release.

Official references reviewed:
- https://supabase.com/changelog.md
- https://supabase.com/docs/guides/api/securing-your-api
- https://docs.stripe.com/api/checkout/sessions/create

## Free Windows local acceptance test

Stop the old lab and old Stripe CLI listener first; do not discard a
newly ambiguous Checkout or reuse a posted secret elsewhere.
In the existing temporary checkout of `feature/stripe-payments`:

```powershell
git pull --ff-only
git rev-parse --short HEAD
```

No additional dependency is needed beyond the pinned native QA install.
If missing, install only in this checkout with:

```powershell
npm.cmd --prefix scripts/stripe-native-qa ci --ignore-scripts --no-audit --no-fund
```

First window, check Sandbox account and start listener:

```powershell
stripe get /v1/account | ConvertFrom-Json | Select-Object id
stripe listen --events "checkout.session.completed,checkout.session.expired" --forward-to http://127.0.0.1:4242/webhook
```

Second window, same checkout:

```powershell
$sk = Read-Host "Stripe test secret" -AsSecureString
$wh = Read-Host "Stripe CLI signing secret" -AsSecureString
try {
    @(
        [System.Net.NetworkCredential]::new("", $sk).Password
        [System.Net.NetworkCredential]::new("", $wh).Password
    ) | node scripts/stripe-native-qa/local-preview.mjs --admin-link-sandbox
} finally {
    Remove-Variable sk,wh -ErrorAction SilentlyContinue
}
```

Wait for `ADMIN_LINK_GATE=ON` and `LOCAL_PREVIEW_READY`. The local
runner uses the actual new React admin and capability clients, draft
SQL and approval/booking services on loopback. **It substitutes a
temporary local operator token and HttpOnly cookie for Supabase Auth**;
it is not a hosted Next.js/Edge runtime. It does not accept a DB URL.
It uses one synthetic $1 USD appointment, no actual spa catalog or contacts.

1. Open http://127.0.0.1:4242/admin/payments, sign in with the privately
   displayed local operator token. Do not paste token or keys into chat.
2. Register a synthetic request for exactly the printed QA_DATE and a
   free slot. Confirm it is pending and cannot produce a link yet.
3. Approve availability, then generate the payment link. Copy it
   privately. An existing link can be rotated if needed.
4. Open the original link in an incognito/private window or a different
   browser profile, not the admin tab. Close it, then reopen the original
   link; no admin login or new request should be required.
5. Only then click pay and use the Stripe synthetic test card
   4242 4242 4242 4242, a future expiry and fictitious CVC. No real card.
6. Confirm the page says paid/reserved and that the admin list reflects
   Pagada after refreshing. Check terminal WEBHOOK_HTTP_STATUS=200,
   WEBHOOK_OUTCOME=applied, BOOKING_CONFIRMED_COUNT=1 and
   BOOKING_PAID_RECEIPTS=1. Stop both processes, await cleanup.
   Do not share the operator token, raw link, Checkout URL or Stripe secrets.

## Verification in this change

- Native PostgreSQL 17.12, three connections: **45/45 PASS** (the
  existing 35 plus ten new manual approval checks). Tests cover gated
  routes, no preapproval hold/provider call, actor authorization,
  same-request replay, transactional overlap, real concurrent claim,
  unbound/ambiguous review, secret hash/rotation and minimal projection,
  one verified provider session, paid duplicate, admin agenda projection, expiration vs link
  expiry, role denial and administrator revocation.
- New `manual-link.browser.test.mjs` with actual Chromium and a mock Stripe
  transport: **PASS**. The real client components registered/approved,
  issued a link, opened in a fresh non-admin browser context, closed and
  reopened in another, paid once after Stripe redirect, verified signed
  readback, duplicate and receipt reopening, denied a bad link, and
  refreshed the admin paid state. External browser requests were blocked
  except an intercepted mock checkout navigation. No Stripe API calls.
- Existing automatic and manual approval Chromium labs: **PASS**.
- Existing webhook/replay suites: **88/88 PASS**.
- TypeScript strict targeted frontend and Edge checks: **PASS**. The
  complete Next application build and actual Deno/hosted Supabase runtime
  have not been exercised. No new npm dependencies.
- First native approval test exposed a test adapter mismatch: node-pg
  represents timestamp values as Date while PostgREST returns JSON strings.
  The adapter now serializes Date before invoking the shared service.
  The first browser invocation needed restoration of the already pinned
  isolated Chromium binary; after restoration, verification passed.

## Operator-observed Windows Stripe Sandbox evidence (2026-12-28)

Tested application commit: `7008ed36090a945d5ae310a217c508ae0391f57f`.
Evidence supplied by the operator in the project conversation, not a new
independent execution by the reviewer.

- Windows PowerShell: `SANDBOX_ACCOUNT_AND_MODE=PASS`,
  `ISOLATED_POSTGRES=PASS`, `ADMIN_LINK_GATE=ON`.
- Local admin screenshot: synthetic session for 2026-12-30 at 09:00
  Sterling, VA, initially pending approval. UI reported that no payment
  existed yet.
- Following approval and link issuance, the operator reached hosted Stripe
  Checkout, visibly in test mode, for the synthetic USD 1.00 session.
- Customer screenshot on return: "Pago confirmado. Tu cita está reservada."
  The page explicitly displayed "Stripe Sandbox - no es un cobro real".
- Refreshed admin screenshot: the same date, slot and synthetic service
  showed "Aprobada · Pagada · $1".

**Result:** operator-observed happy-path checkout and administrator paid
projection passed in the real Stripe Sandbox/local laboratory. Manual
close-and-reopen in an independent browser profile and the final sanitized
webhook HTTP/outcome and SQL counters are not evidenced in this report;
the automated Chromium and PostgreSQL tests above separately cover those
properties. This is not production acceptance or evidence of a hosted
Supabase Auth/Next deployment. No raw customer links, token values,
Stripe identifiers, secrets or screenshots are committed.

## Remaining before customer/production use

Complete the remaining evidence checks from the Windows Sandbox run below
(raw sanitized webhook/counter output and manual link reopen in a fresh
browser context, if not already exercised). Test an explicitly approved
isolated Supabase/Next runtime, admin identity/session
revocation, public customer intake with rate/abuse controls and migration
of original requests; agree the final payment window, link delivery,
reconciliation of stale holds, paid cancellation/refunds, tax/invoice
and package/gift fulfillment before any production deployment.
Do not enable live mode or configure production here.
