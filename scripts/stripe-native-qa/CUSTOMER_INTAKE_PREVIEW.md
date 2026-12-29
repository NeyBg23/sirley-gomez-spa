# Customer-originated request, private tracking and payment — Sandbox

Date: 2026-12-28 (America/Bogota). Builds on the accepted admin/manual
payment link flow and the local notification simulation. Per Ferney's
decision, prioritize payments; real messaging, Web Push / iPhone PWA
and production activation remain out of scope.

## What changes

A separate, initially disabled browser-facing **synthetic customer**
page `/sandbox/request` and `/api/sandbox/intake/availability|request|status`
connect the customer to the same existing manual-approval panel. This is
not the original public booking form. The customer does not sign into the
admin panel, supply real personal information, or create a Stripe
session before approval.

1. The customer selects a date/slot for the single synthetic USD 1
   treatment `qa-single`. The server injects the fixed fictitious name,
   phone and email. No price or contact fields are accepted from this
   client. Availability is advisory; no calendar lock is created yet.
2. Before submitting, the browser generates a 128-bit UUID request key
   and an independent 256-bit random tracking capability, retaining the
   exact synthetic payload in sessionStorage across ambiguous responses.
   A repeat with the same ID, hash and payload returns the same
   acknowledgement, not another request. Different payloads fail closed.
3. The DB commits a **pending** approval request, with null creator to
   distinguish a customer submission. No hold, appointment, order,
   attempt, Stripe call or payment link exists yet. The operator sees
   "Solicitud recibida del cliente" in the existing admin list.
4. The customer can privately copy `/sandbox/request#<capability>`
   before or after submission and reopen it in a fresh browser. The
   fragment is removed from the address bar after reading, so retain the
   original link. Polling shows pending, approved, rejected, review or
   verified terminal state. It does not reveal contact data or internal
   DB/provider IDs. Only the matching secret can query status.
5. Authorized Sirley approves or rejects in the existing panel. Approval
   locks and revalidates the slot and catalog revision, creates the
   existing hold, verifies the Stripe test account, creates and durably
   binds one Checkout. Conflict/ambiguity preserves the existing guards.
6. **Design decision:** for customer-originated requests, the *original
   tracking capability* also authorizes access to the existing
   `/sandbox/payment` component after approval and verified binding.
   The operator need not create/copy a second link. The customer sees
   "Abrir pago de prueba" then the existing payment button. The normal
   admin-created manual link remains available; rotation of that
   separately scoped link does not revoke the tracking proof.
7. The existing signed webhook and current Stripe readback are the
   authority. The frontend redirect never confirms a payment. The
   customer can reopen the original tracking page after payment and see
   the verified state; the admin list reflects paid. Rejection and
   verified expiry do not allow payment.

## Safety boundaries

- Draft `stripe_sandbox_public_intake.sql` installs strictly after the
  existing initial schema, ledger, webhook, booking holds and manual
  approvals in a fresh isolated database. Existing manual draft changes:
  explicit null-safe creator ownership equality and a minimized
  admin-source marker. No changes in the migration directory.
- SQL constraints separate customer tracker fields from admin-origin
  fields; hashes are domain-separated from manually issued key hashes.
  Only SHA-256 digests are stored. Raw key appears solely on the
  customer's browser and no-store POST; no provider URL or key persisted
  in SQL. The user's browser uses cryptographic randomness; the
  synthetic endpoint cannot attest entropy of arbitrary caller tokens.
  No production enrollment/identity guarantees are claimed.
- The tracking credential expires after seven days (QA only). New
  requests are limited to today plus six days. The payment deadline is
  still the immutable 31-minute hold from approval, not seven days.
  A clock-only expiry yields review, not payment or slot release.
  Status projection is independent of the manual link deadline.
- A fixed **six new requests per hour global QA limit** is serialized
  by one advisory transaction lock; exact replays do not consume quota.
  This fits the single synthetic contact and is not a production rate
  limiting/anti-bot identity strategy. Honeypot and strict request
  schema reject extra data; SQL enforces exact synthetic contact,
  catalog revision/QA price, date and opening rules, and checks existing
  occupied slots. Approval rechecks the actual hold under transaction
  guarantees. Pending requests can target the same slot; only a valid
  later approval may hold it. RLS and service-only RPC/column permissions
  prevent anonymous database access.
- Next and Edge require **STRIPE_SANDBOX_INTAKE_ENABLED=true** in
  addition to prior manual+preview and exact Sandbox account/database
  settings. Next checks its distinct approved HTTPS host and same-origin
  writes; Edge independently requires the flags, Sandbox config,
  strict synthetic fixture and server-side validation. An exposed direct
  Edge endpoint still accepts only that synthetic contract and global
  SQL quota; no reliance on a browser's Origin header as authentication.
  The known public Netlify domain remains explicitly excluded by the
  existing fence. Never enable these flags in production.
- The manual access service only resolves trackers if the extra intake
  gate is enabled. It requires existing approved state, bound session
  and current vetted booking service; preapproval/rejection cannot
  obtain a Stripe URL. Raw tracker values, hashes, internal request
  IDs and customer details are excluded from status responses.
- Notification capture remains independently opt-in. The new local CLI
  mode does not install notification triggers or send messages. Native
  SQL regression tests also install both drafts together to check
  compatibility. Automatic link-ready notification on tracker approval
  will need deliberate design when real messaging work resumes.

## Windows local acceptance (no paid services)

If the previous local notification lab is running, stop it and the CLI
listener using Ctrl+C and wait for LOCAL_CLUSTER_REMOVED=PASS. Record
sanitized evidence if available; do not pay an old synthetic session just
to complete a notification test. The old local database is disposable;
Stripe sandbox history is not deleted.

```powershell
cd "$env:TEMP\sirley-stripe-qa-d8224210e37b46a59660125c76e164b2"
git pull --ff-only
git rev-parse --short HEAD
npm.cmd --prefix scripts/stripe-native-qa test
```

Expected NATIVE_CONCURRENCY_CHECKS=64, NATIVE_CONCURRENCY_QA=PASS.
No new npm packages.

First PowerShell, only one listener:

```powershell
stripe listen --events "checkout.session.completed,checkout.session.expired" --forward-to http://127.0.0.1:4242/webhook
```

Second PowerShell, same checkout:

```powershell
$sk = Read-Host "Clave secreta Stripe de prueba" -AsSecureString
$wh = Read-Host "Clave webhook del listener" -AsSecureString
try {
    @(
        [System.Net.NetworkCredential]::new("", $sk).Password
        [System.Net.NetworkCredential]::new("", $wh).Password
    ) | node scripts/stripe-native-qa/local-preview.mjs --customer-intake-sandbox
} finally {
    Remove-Variable sk,wh -ErrorAction SilentlyContinue
}
```

Expect verified account/mode, isolated database, CUSTOMER_INTAKE_GATE=ON,
CUSTOMER_READY=http://127.0.0.1:4242/sandbox/request and the printed QA_DATE.
The local runner uses the real new customer/admin React components and
shared services; it substitutes a private local operator token/HttpOnly
cookie for real Supabase Auth, and only offers the printed QA date.

- Open the customer URL in a new private window. Choose printed QA_DATE
  and a free slot (09:00), then request. No pay button. Keep the original
  private tracker locally and close/reopen the window with that link.
- In a separate regular browser profile open
  http://127.0.0.1:4242/admin/payments and sign in with the local private
  token. **Do not register a second synthetic request from admin.**
  Refresh requests. The customer's request should already be there.
  Approve availability; do not manually generate a second link.
- Return to the customer tracker and consult status. "Disponibilidad
  aprobada" and "Abrir pago de prueba" appear. Open it, then pay with
  Stripe's synthetic 4242 4242 4242 4242 card, future expiry and fake CVC.
  No actual card or contact data.
- Verify "Pago confirmado. Tu cita está reservada." and admin Pagada.
  Reopen original tracking link in another private window and verify
  paid. Record only CUSTOMER_INTAKE_REQUEST=PASS,
  ADMIN_LINK_APPROVAL_STATE=approved, WEBHOOK_HTTP_STATUS=200,
  WEBHOOK_OUTCOME=applied, BOOKING_CONFIRMED_COUNT=1 and
  BOOKING_PAID_RECEIPTS=1 from the terminal. No token or private link in
  screenshots; crop the field/URL before sharing.
- Optional rejection scenario from a new independent customer context:
  no payment link, tracker remains rejected, Checkout count unchanged.
  Stop both processes and check local cleanup.

## Verification here

- PostgreSQL 17.12 with distinct connections: **64/64 PASS** (55 prior
  checks plus 9 new assertions): gates, fixed synthetic data and
  authoritative catalog/slot, concurrent repeated request/hash binding,
  conflicting replays and ownership/source, approval with exactly one
  Checkout, verified paid + duplicate, rejection and tracking expiry,
  global request limit, direct public RPC denial. Local cluster removed.
- Actual Chromium with mock Stripe transport:
  `CHROME_PATH=<isolated Chromium> node scripts/stripe-native-qa/customer-intake.browser.test.mjs`
  **PASS**. Customer in separate context requested without admin, denied
  a forged approval and preapproval pay, reopened tracker, operator
  approved, one Checkout, wrong signature rejected, signed webhook
  applied once, customer and admin paid state, reopened tracking receipt,
  second request rejected with no additional Checkout.
- Prior manual-link and notification Chromium lab regressions: PASS;
  intake route and page denied when disabled. Existing embedded SQL
  contract and 88/88 webhook/replay tests: PASS.
- Targeted Edge and available Next TypeScript checks: PASS. Complete
  hosted Next build, deployment, Supabase Auth and hosted Data API
  runtime have not been tested. No production routes enabled.
- Actual Windows Stripe Sandbox checkout with this new customer-origin
  path is still pending; prior operator-observed checkout used an
  admin-originated request. No real external Stripe call in these
  automated tests.

## Remaining for actual booking launch

Provision an explicitly authorized separate HTTPS/Supabase preview
without paid services or production changes; verify flags and SQL grants,
real admin identity/session and runtime. Then plan real customer intake
with verified abuse limits, contact/privacy/retention policy,
capability lifecycle and recovery, human approval payment deadline and
customer link delivery, recovery of ambiguous Stripe/payment states,
cancellations/refunds, package and gift-card fulfillment; decide invoice
and tax configuration with owner before enabling real money. Existing
site/legacy public booking remains unchanged; no production merge here.
