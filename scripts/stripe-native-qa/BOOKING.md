# Automatic paid booking — Sandbox-only draft

Historical automatic-booking draft (superseded by the manual approval
requirement; see [APPROVAL_PREVIEW.md](APPROVAL_PREVIEW.md)).
Earlier workflow: Sirley configures working days and hours; customers
choose an available single-session treatment and pay its full catalog
price in USD; verified successful payment confirms their reservation
automatically, without a manual approval. Existing manual reservations
and the public production API remain unchanged. Packages with multiple
sessions and gift cards remain separate future fulfillment flows.

## State and invariants

| State | Appointment | Checkout attempt | Availability |
| --- | --- | --- | --- |
| Hold created | pending | creating | blocked |
| Checkout bound | pending | pending / failed | blocked |
| Verified paid event | confirmed | paid | blocked |
| Verified unpaid expiration | cancelled | expired | released |
| Contradictory or unknown outcome | retained | retained / review evidence | do not release speculatively |

The draft `supabase/drafts/stripe_sandbox_booking_holds.sql` is installed
**only in the disposable PostgreSQL test cluster** after the actual
initial appointment schema and the two existing Stripe drafts. It
reuses the existing appointment exclusion constraint rather than
creating a second, disagreeing calendar. The native test fixture is a
new synthetic catalog, mock auth schema and fake roles, not copied
customer data.

- A service-only RPC locks the current content row and snapshots
  the server catalog's price, duration, title and revision; it rejects
  stale revisions, inactive and expired services, multisession packages,
  unsupported prices, blocked dates and hours outside the configured
  calendar, using America/New_York, 15-minute starts, a 35-minute minimum
  booking lead time and the original 90-day booking horizon.
- The hold, pending appointment, order and single Checkout attempt are
  atomic. A high-entropy request UUID is immutable and exact replays reuse
  it; the future API must securely bind it to the initiating client.
  Concurrent automatic requests with the same trusted phone hash are
  subjected to the existing six-per-hour policy. Legacy manual requests
  retain their existing, separate rate-limit behavior.
- **Provisional deadline:** 31 minutes from hold creation, including one
  minute of setup margin. Stripe requires a scheduled Checkout expiration
  between 30 minutes and 24 hours from creation. The deadline is stored
  once and must be used unchanged in every idempotent create request; the
  adapter must not create if the provider's minimum can no longer be met.
  It must verify the account, correlation metadata, USD amount, card-only
  mode and expiry before binding. A timed-out or unbound creation can be
  ambiguous; keep the slot blocked and reconcile rather than blindly
  creating another session. No URL or secret is stored in the ledger.
- The existing signed paid-event SQL transaction writes the corresponding
  receipt and transitions the ledger; an atomic trigger projects that
  transition to the linked appointment. Duplicates cannot reconfirm or
  regress it. Manual edits/deletes/confirm/cancel cannot bypass payment
  guards, while unrelated legacy appointments remain editable.
- Freeing an unpaid slot requires matching trusted Stripe expiration
  evidence for the bound session. The future adapter must verify raw
  webhook signatures and corroborate the expired/unpaid status with a
  Stripe readback. Local time alone, the browser return URL, a failed card
  or an ambiguous network error cannot free a slot. The draft expiration
  RPC atomically writes an event receipt, updates the ledger and cancels
  the appointment; the exclusion constraint is then available for a
  **new** reservation. It cannot cancel a paid booking. A late paid event
  after expiration creates review instead of resurrecting the old slot.
  Paid cancellation, refunds and rescheduling need a separate policy.
- If the administrator changes hours or closes a day, existing confirmed
  bookings and holds are not silently canceled. Future admin UI must
  surface conflicts. This phase does not add a per-service manual override.

Provider references:
- https://docs.stripe.com/api/checkout/sessions/create (expires_at)
- https://docs.stripe.com/api/checkout/sessions/expire
- https://docs.stripe.com/payments/checkout/managing-limited-inventory

## Native verification (2026-12-28)

From the repo root, run the existing native QA command in
[README.md](README.md). The combined runner uses PostgreSQL 17.12, three
independent backends, READ COMMITTED and observed lock waits.
Three independent clean cluster runs all returned
`NATIVE_CONCURRENCY_CHECKS=26` and `NATIVE_CONCURRENCY_QA=PASS`.
This comprises the prior 12 checks plus these 14 new checks:

1. Actual original appointment schema plus booking contract.
2. Trusted price/duration and exact-request idempotency.
3. Catalog revision, closed schedule, inactive/package gates.
4. Legacy manual overlap rejection and full hold rollback.
5. Concurrent overlapping claims and same request key.
6. Immutable session binding and direct-edit/payment-evidence guards.
7. Atomic paid-event confirmation and duplicate receipt handling.
8. Verified expiration, repeated expiration, release and slot reuse.
9. Concurrent payment/expiration in both commit orders.
10. Unbound Checkout fails closed for payment and expiration.
11. Prior price snapshot survives catalog revision.
12. Atomic rollback and concurrent retry of booking confirmation.
13. Concurrent rate limit.
14. Anon role denied access/execute.

The first test fixture for a freed slot still overlapped a different
pending booking. PostgreSQL correctly rejected it. The test was
corrected to rebook only the released range, and then passed. Linux was
used; Windows has not been exercised. No hosted database, real charges,
Stripe object creation, data migration or frontend deployment took
place in this QA.

## Remaining gates before activation

- Add opt-in Sandbox API routes and a secure expiring client checkout
  capability, validation and abuse controls. Keep feature flag OFF by
  default. Preserve existing manual flow.
- Immutable deadline parameter in Checkout helper and verified binding
  / readback; signed expiration handling and automatic reconciliation of
  stale and unbound holds, without a paid worker requirement.
- Local end-to-end recurring delivery, failure/retry recovery, genuine
  Stripe Sandbox purchase and expiration; document DST/time-zone
  boundary validation and verify the actual deployed schema in a
  separately authorized test environment.
- Bilingual booking/payment-result UI plus admin visibility; no payment
  confirmation based solely on a redirect.
- Define and test packages, gift cards, cancellations/refunds,
  taxes/invoices and any special/manual services.
- Explicit operator approval, test environment verification, then
  separate production-deployment and live-payments authorization.


## Private preview implementation

The subsequent [preview adapter milestone](PREVIEW.md) adds the immutable
expiry parameter, verified Stripe readbacks, signed expiration handling,
authenticated preview routes and bilingual form/result views. They remain
disabled by default. Repeat the native suite for the updated 35-check
baseline; the 26-check result above is the earlier SQL-only milestone.
