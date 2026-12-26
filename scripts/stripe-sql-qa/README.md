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
