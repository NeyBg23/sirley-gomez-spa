# Stripe native PostgreSQL concurrency QA

This opt-in runner uses **native PostgreSQL 17** (not PGlite) and three
independent PostgreSQL backend connections. It never accepts a database
URL or external database credentials and does not contact Stripe,
Supabase, Netlify or other deployed services. It installs no global
services, uses no Docker, and requires no paid subscription or GitHub Actions.

From the repository root, with Node.js 24:

```powershell
npm.cmd --prefix scripts/stripe-native-qa ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix scripts/stripe-native-qa test
```

On Linux/macOS use `npm` instead of `npm.cmd`. Network access is required
for the first npm installation. The lockfile pins the third-party
`embedded-postgres` packaging release 17.12.0-beta.19 and its platform
binaries (PostgreSQL engine 17.12, as reported by the server). The
packaging release has a beta suffix; it is used exclusively for QA.
Lifecycle scripts are disabled during installation; the wrapper
rehydrates PostgreSQL's packaged binary symlinks as needed when starting.
No administrator/root account or system user creation is needed.
Linux x64 is the validated runtime; the package provides Windows x64
binaries, but this runner has not yet been exercised on Windows.

The runner creates a new randomly named directory beneath the OS temp
directory, initializes an empty cluster with an ephemeral random password
and SCRAM authentication, binds a dynamically selected port on IPv4
loopback only, and checks the server's data directory, port, version, role
and three distinct backend PIDs before applying any SQL. It uses the ledger, webhook, booking and manual approval draft SQL files
with synthetic fixtures and simulated Supabase roles. It does not read an application database configuration
or a Stripe API key. It runs transactions at READ COMMITTED and uses an
observer connection to verify that the second backend is actually blocked
by the first before allowing it to commit or roll back.

## Assertions

- Concurrent claims for one order produce exactly one blocking attempt.
- The same event received simultaneously applies once; the other is duplicate.
- Different event IDs for the same paid session do not pay it twice.
- The same event ID across different orders cannot pay both.
- A reused PaymentIntent across orders records review on the other order,
  retaining its pending state and blocking subsequent claims.
- A webhook before binding is retryable and records no receipt; a concurrent
  delivery waits for the session binding and then succeeds.
- A provisional applied receipt and paid state roll back atomically; a
  concurrent retry can apply exactly once.
- A simultaneous review record prevents a new automatic claim.

The cluster is stopped and its temporary directory deleted on normal
completion, including assertion failures after startup. If stopping
fails, the temporary database is retained for diagnosis rather than
deleting active database files. Hard process termination can interrupt
cleanup; never point this runner at another cluster.
The automatic booking extension now runs within the same native cluster.
Expect `NATIVE_CONCURRENCY_CHECKS=64` (35 earlier checks, 10 manual
approval/capability checks, 10 notification checks, 9 customer-intake checks) and
`NATIVE_CONCURRENCY_QA=PASS`. See [booking design](BOOKING.md) and
[preview adapter/test evidence](PREVIEW.md), and the current
[admin and customer link milestone](ADMIN_LINK_PREVIEW.md). See also
[local notification simulation](NOTIFICATIONS_PREVIEW.md) and
[customer-originated request and payment preview](CUSTOMER_INTAKE_PREVIEW.md).

## Recorded baseline (2026-12-28)

Linux x64, Node 24.24.0, PostgreSQL server version 170012 (17.12).
All 12 checks passed on three successive clean clusters and again after
a clean lockfile installation (four runs), with the temporary directory
removed on each run; no external payments or
database connections were made. No draft SQL changes were required.
An initial guard assertion comparing PostgreSQL's inet text with a bare
IPv4 address was corrected before the passing runs.

This establishes multi-backend ledger behavior under the controlled
scenarios at READ COMMITTED. It does not prove every possible transaction
schedule, deployed Supabase behavior, provider HTTP retry recovery,
refund fulfillment, or booking/gift issuance. No production modifications
or real payment activation are authorized by this result.
