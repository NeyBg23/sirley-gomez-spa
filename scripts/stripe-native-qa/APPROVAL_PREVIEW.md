# Manual approval lab — current booking requirement (2026-12-28)

**Next milestone:** [ADMIN_LINK_PREVIEW.md](ADMIN_LINK_PREVIEW.md) implements the authenticated admin preview and reopenable, expiring customer link; the evidence below remains the original paid-path milestone.

The current requirement is **manual availability approval before payment**.
The earlier automatic-booking draft and deployed preview routes remain
unchanged and are NOT the desired production workflow. This opt-in lab
proves the updated contract before building authenticated admin/customer
routes for a separate test deployment. No production migrations,
payments, deployment, accounts, or external database are used.

## Windows PowerShell
Stop the old local lab with Ctrl+C; wait for LOCAL_CLUSTER_REMOVED=PASS.
Keep a working Stripe CLI Sandbox listener, or stop/restart it with:

```powershell
stripe listen --events "checkout.session.completed,checkout.session.expired" --forward-to http://127.0.0.1:4242/webhook
```

In the second PowerShell, from the existing feature branch checkout:

```powershell
git pull --ff-only
$sk = Read-Host "Stripe test secret" -AsSecureString
$wh = Read-Host "Stripe CLI signing secret" -AsSecureString
try {
    @(
        [System.Net.NetworkCredential]::new("", $sk).Password
        [System.Net.NetworkCredential]::new("", $wh).Password
    ) | node scripts/stripe-native-qa/local-preview.mjs --approval-sandbox
} finally {
    Remove-Variable sk,wh -ErrorAction SilentlyContinue
}
```

Wait for APPROVAL_GATE=ON. Open the printed booking URL in a fresh tab.
Synthetic customer/contact/date values are filled by the lab; choose a
time and click **Solicitar cita**. There must be no payment button.
Open the printed operator URL in a separate tab. Enter the ephemeral
PRIVATE_OPERATOR_TOKEN from your terminal into the password field.
Do not include the token, Stripe keys, or Checkout links in screenshots
or chat. Click Consultar solicitudes, then Aprobar disponibilidad.
Return to the customer tab and click Consultar estado. Only now is
Pagar USD 1 (prueba) enabled. Use a Stripe synthetic test card only.
The payment result must be confirmed by the signed event plus Stripe
readback, not by the browser redirect. Check the ledger counters in the
terminal; duplicate event delivery must leave the counts unchanged.

The lab's operator token is random and confined to loopback; it is NOT
a substitute for deployed Supabase authentication. Request capability
is per-tab; there is no public delivery link or notification in this phase.
Approval atomically claims the request, checks/holds the slot with the
existing booking SQL, and binds one Stripe Checkout; this starts the
existing 31-minute Checkout hold, not a charge. The customer can then
retrieve the verified session. If approval cannot confirm a bound
Checkout, the request remains in review; uncertain holds are never
released on local time or automatically retried. Rejected requests
cannot pay. Actual price is the synthetic USD 1 catalog price.
The manual-approval laboratory uses a local temporary SQL table, and
the older automatic CLI mode remains available solely for regression QA.

## Offline verification

```sh
CHROME_PATH=/path/to/chromium node scripts/stripe-native-qa/approval-preview.browser.test.mjs
```

The test launches actual Chromium and disposable PostgreSQL, injects
a synthetic Stripe transport and denies non-loopback browser requests.
It checks the corrected local CSS, synthetic-form validation, pending
request with zero Checkout sessions, unauthenticated operator denial,
direct legacy-start bypass denial, approval once, operator-only
approval, gated payment, invalid webhook signature rejection, paid
event plus duplicate, rejection, concurrent approvals and expiry
release. It does not call Stripe or use real credentials.

The first browser run failed because the harness tried to wait for a
collapsed select option to be visible. Changed to attached; the full
suite passed. The previous real Windows automatic preview returned a
generic validation error; its exact invalid field was not established.
The approval lab pre-fills the strict synthetic customer/contact/date
fields and fixes font import removal so users can see selected controls.

## Operator-reported real Stripe Sandbox result (2026-12-28)

On Windows PowerShell, the operator successfully ran commit 81ffd13
against the authorized Sirley Gómez Spa Sandbox. The customer form
showed pending approval with no payment option; the operator approved
the 09:00 appointment, and the customer opened the real Stripe-hosted
Checkout. The customer return page showed paid/confirmed with USD 1,
and the local terminal reported:

```text
SANDBOX_ACCOUNT_AND_MODE=PASS
ISOLATED_POSTGRES=PASS
APPROVAL_GATE=ON
APPROVAL_REQUEST_RECEIVED=PASS
OPERATOR_APPROVAL=PASS
APPROVED_CHECKOUT_READBACK=PASS
WEBHOOK_HTTP_STATUS=200
WEBHOOK_OUTCOME=applied
BOOKING_CONFIRMED_COUNT=1
BOOKING_EXPIRED_COUNT=0
BOOKING_PAID_RECEIPTS=1
```

This is operator-provided UI/terminal evidence of the real Sandbox
paid path, not an independently rerun external Stripe call. No real
payment or production database was involved. No secrets, capabilities,
session links, or operator tokens are recorded.

The customer closed the original tab after submission. The lab
per-tab sessionStorage lost its reference, so the authorized local
operator restored the same request capability via the local operator
list and resumed the existing reservation; no second reservation was
made. This confirms the need for durable, expiring, customer-scoped
payment links before deployment. Stop the local lab to invalidate its
ephemeral operator token. Real Sandbox expiry/replay for the manual
approval path were not demonstrated by this particular paid run; the
offline browser suite covered both and the earlier independent Sandbox
webhook replay verified duplicate handling.

Remaining: production-grade authenticated approval SQL and
admin/customer endpoints, expiring customer payment capabilities and
notifications, package/gift-card flows, tax/invoice decisions, refund
policy and authorized separate deployment. No production activation
until explicitly authorized.
