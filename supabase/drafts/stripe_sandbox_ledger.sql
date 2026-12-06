-- DRAFT ONLY. Not a migration. Run exclusively in an isolated test database.
-- No existing bookings/gifts are referenced. No real payment can be recorded.
begin;
create table public.stripe_test_orders (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('appointment','gift')),
  title text not null check (char_length(title) between 1 and 200),
  amount_cents integer not null check (amount_cents between 50 and 1000000),
  currency text not null default 'usd' check (currency = 'usd'),
  created_at timestamptz not null default now(),
  unique (id, amount_cents, currency)
);
create table public.stripe_test_attempts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null,
  amount_cents integer not null,
  currency text not null default 'usd',
  status text not null default 'creating' check (status in
    ('creating','pending','paid','failed','expired','cancelled','partially_refunded','refunded','review')),
  stripe_session_id text unique check (stripe_session_id is null or stripe_session_id ~ '^cs_test_[A-Za-z0-9_]+$'),
  stripe_payment_intent_id text unique check (stripe_payment_intent_id is null or stripe_payment_intent_id ~ '^pi_[A-Za-z0-9_]+$'),
  session_expires_at timestamptz,
  paid_at timestamptz,
  refunded_cents integer not null default 0 check (refunded_cents between 0 and amount_cents),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (order_id, amount_cents, currency)
    references public.stripe_test_orders(id, amount_cents, currency) on delete restrict,
  check (status not in ('pending','paid','partially_refunded','refunded','expired') or stripe_session_id is not null),
  check (status not in ('paid','partially_refunded','refunded') or
    (paid_at is not null and stripe_payment_intent_id is not null)),
  check (status <> 'paid' or refunded_cents = 0),
  check (status <> 'partially_refunded' or refunded_cents between 1 and amount_cents - 1),
  check (status <> 'refunded' or refunded_cents = amount_cents)
);
-- Failed card attempts can still be retried in the same Checkout session.
-- Only a provider-verified expired/cancelled session may free the order.
-- Refunded and review records intentionally block a new charge.
create unique index stripe_test_one_blocking_attempt
  on public.stripe_test_attempts(order_id)
  where status not in ('expired','cancelled');
create index stripe_test_attempt_order_idx on public.stripe_test_attempts(order_id,created_at);
create table public.stripe_test_events (
  event_id text primary key check (event_id ~ '^evt_[A-Za-z0-9_]+$'),
  event_type text not null check (char_length(event_type) between 1 and 100),
  attempt_id uuid references public.stripe_test_attempts(id) on delete restrict,
  provider_created_at timestamptz not null,
  received_at timestamptz not null default now(),
  outcome text not null check (outcome in ('applied','ignored','review'))
);
-- No customer data, raw event bodies, checkout links or secrets are persisted.
alter table public.stripe_test_orders enable row level security;
alter table public.stripe_test_attempts enable row level security;
alter table public.stripe_test_events enable row level security;
revoke all on public.stripe_test_orders, public.stripe_test_attempts, public.stripe_test_events
  from public, anon, authenticated, service_role;
grant select, insert on public.stripe_test_orders to service_role;
grant select, insert, update on public.stripe_test_attempts to service_role;
grant select, insert on public.stripe_test_events to service_role;

-- Claims one stable attempt ID before a Stripe request. Reuse that ID as the
-- Stripe idempotency key. Never recreate after ambiguous network errors;
-- first reconcile with Stripe, including its idempotency retention window.
create function public.sg_test_claim_checkout(p_order_id uuid)
returns public.stripe_test_attempts
language plpgsql security invoker set search_path = ''
as $$
declare
  fixture public.stripe_test_orders;
  attempt public.stripe_test_attempts;
begin
  select * into fixture from public.stripe_test_orders
    where id = p_order_id for update;
  if not found then raise exception 'TEST_ORDER_NOT_FOUND' using errcode = 'P0002'; end if;
  select * into attempt from public.stripe_test_attempts
    where order_id = p_order_id and status not in ('expired','cancelled');
  if found then return attempt; end if;
  insert into public.stripe_test_attempts(order_id,amount_cents,currency)
    values (fixture.id,fixture.amount_cents,fixture.currency)
    returning * into attempt;
  return attempt;
end;
$$;
-- Row locks require UPDATE privilege. Grant only the fixture id column;
-- no public clients have access, and the FK blocks reassigning used IDs.
grant update(id) on public.stripe_test_orders to service_role;
revoke all on function public.sg_test_claim_checkout(uuid) from public, anon, authenticated;
grant execute on function public.sg_test_claim_checkout(uuid) to service_role;
commit;
