# Local browser and real Stripe Sandbox lab (opt-in; never production)

**Historical automatic flow.** For the current requirement (Sirley must
approve before payment), use [APPROVAL_PREVIEW.md](APPROVAL_PREVIEW.md).

Use the existing public BookingForm's private preview variant and the
existing payment result component against an independent local HTTP server,
the actual draft SQL over a disposable native PostgreSQL 17 cluster, and
the existing Stripe booking service. A pinned browser bundle uses a
normal anchor shim for Next Link; it does not run the actual Next/Edge
deployment or authenticate via production Supabase. The actual booking UI,
price revision guard, status polling and payment/expiration projections
are reused. Only a synthetic USD 1 appointment exists, no real customer
data, real catalog, hosted Supabase, production routes, Docker or paid
services. The local server listens only on 127.0.0.1:4242, checks Host and
same-origin POSTs, and accepts only the synthetic form values described
below. It cannot accept live Stripe keys. The one explicit HTTP redirect
exception is restricted to the exact loopback lab origin and test checkout
deadline; the deployable preview environment configuration still requires
a distinct HTTPS origin.

## Windows PowerShell (Node 24, Stripe CLI already authorized)

From the existing temporary checkout of `feature/stripe-payments`:

```powershell
git pull --ff-only
npm.cmd --prefix scripts/stripe-native-qa ci --ignore-scripts --no-audit --no-fund
stripe get /v1/account | ConvertFrom-Json | Select-Object id
stripe listen --events "checkout.session.completed,checkout.session.expired" --forward-to http://127.0.0.1:4242/webhook
```

Check the account is Sirley Gómez Spa Sandbox
(`acct_1UjkPlQ3GRVwfYIA`), API version `2026-11-18.endive`, and keep
the CLI listener running. Copy its complete signing secret privately.
In another PowerShell in the same checkout (never put secrets in
commands, screenshots or chat):

```powershell
$sk = Read-Host "Stripe TEST secret (sk_test_)" -AsSecureString
$wh = Read-Host "Stripe CLI signing secret (whsec_)" -AsSecureString
try {
    @(
        [System.Net.NetworkCredential]::new("", $sk).Password
        [System.Net.NetworkCredential]::new("", $wh).Password
    ) | node scripts/stripe-native-qa/local-preview.mjs --sandbox
} finally {
    Remove-Variable sk,wh -ErrorAction SilentlyContinue
}
```

The runner verifies the exact Stripe Sandbox account and test balance
before serving the local browser. Wait for `ISOLATED_POSTGRES=PASS`,
`LOCAL_PREVIEW_READY` and `QA_DATE`. Open the printed local URL in your
browser, use the printed date (two days in the future in New York), an
available time, and **only** this test contact information:

- Customer: Cliente prueba
- Phone: 0000000000
- Email: qa@example.com

Click the test book-and-pay button. It creates/binds one real Sandbox
Checkout for USD 1 and opens Stripe-hosted Checkout. Use only Stripe's
synthetic card 4242 4242 4242 4242, a future expiry, and a fictitious
CVC. Do not enter a real card or customer data. On return the UI polls
the local ledger; the URL is not proof of payment. Check the runner
reports `WEBHOOK_HTTP_STATUS=200`, `WEBHOOK_OUTCOME=applied`,
`BOOKING_CONFIRMED_COUNT=1`, and `BOOKING_PAID_RECEIPTS=1`. A duplicate
delivery must keep both counts at one.

Optional separate unpaid expiration test: only after the first paid
test is verified, create a second synthetic booking, leave it unpaid,
then expire the correct test Checkout or wait for its configured expiry.
The signed expiration plus current Stripe readback must release the
second slot without changing the paid count. Never release a slot on a
browser cancel link alone. Do not repeat ambiguous Checkout failures
blindly. To stop, close the Stripe listener first, then Ctrl+C the lab;
the disposable DB is removed on normal shutdown. Real Sandbox objects
may remain in Stripe; no real-mode objects are created.

## Offline browser QA

`node local-preview.browser.test.mjs` (from this directory) uses an
installed Chromium-compatible binary specified as `CHROME_PATH`, a
fake injected Stripe transport, actual React form/result components,
an independent native DB, signed synthetic events and browser
automation. Do not run it alongside the live lab on port 4242. It
intercepts all non-local network requests; the attempted Stripe
navigation is captured and receives a synthetic 204 without showing
a fake Checkout page. No external images, fonts, Stripe objects or
 hosted databases are accessed by this browser test.

Verified on Linux x64 with Chromium 143 and Playwright Core:
- Actual form inputs, availability and attempted Checkout redirect.
- A payment return URL does not confirm an unpaid booking.
- Invalid signature rejected; verified paid event updates UI and ledger
  once, including duplicate delivery.
- Browser cancellation leaves hold pending; verified expiration updates
  UI and makes the second slot available again.
- Normal cleanup removes the cluster.

The system Chromium wrapper was initially missing its executable.
An isolated Chromium binary was used instead. The first automation
attempt lost the response body when navigation began; the harness was
corrected to intercept the navigation and assert its requested URL.
These were test-environment/harness issues, not payment failures. The
real Stripe Sandbox run on Windows, actual hosted Checkout redirect
to the local origin, and real deployed Next/Supabase runtime remain
unverified until the operator completes separate tests.
