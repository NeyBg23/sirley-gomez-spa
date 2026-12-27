-- DRAFT ONLY. Install after stripe_sandbox_ledger.sql in an isolated test database.
-- Not a migration. No production tables or customer data are referenced.
begin;

-- Store the known order independently of the attempt. A signed event with a
-- mismatched attempt ID can still demand review of the known order.
alter table public.stripe_test_events
  add column order_id uuid references public.stripe_test_orders(id) on delete restrict;
create index stripe_test_webhook_review_order_idx
  on public.stripe_test_events(order_id) where outcome = 'review';

create function public.sg_test_apply_checkout_paid(
  p_event_id text,
  p_provider_created_at timestamptz,
  p_order_id uuid,
  p_attempt_id uuid,
  p_order_kind text,
  p_session_id text,
  p_payment_intent_id text,
  p_amount_cents integer,
  p_currency text,
  p_livemode boolean
)
returns text
language plpgsql security invoker set search_path = ''
as $$
declare
  fixture public.stripe_test_orders;
  attempt public.stripe_test_attempts;
  linked_order uuid;
  linked_attempt uuid;
  decision text := 'review';
  inserted integer;
begin
  -- Defense in depth: the trusted caller must verify Stripe's signature first.
  if p_event_id is null or length(p_event_id) > 255 or p_event_id !~ '^evt_[A-Za-z0-9_]+$'
    or p_provider_created_at is null or not isfinite(p_provider_created_at)
    or p_order_id is null or p_attempt_id is null
    or p_order_kind is null or p_order_kind not in ('appointment','gift')
    or p_session_id is null or length(p_session_id) > 255 or p_session_id !~ '^cs_test_[A-Za-z0-9_]+$'
    or p_payment_intent_id is null or length(p_payment_intent_id) > 255 or p_payment_intent_id !~ '^pi_[A-Za-z0-9_]+$'
    or p_amount_cents is null or p_amount_cents not between 50 and 1000000
    or p_currency is distinct from 'usd' or p_livemode is distinct from false then
    raise exception 'INVALID_TEST_WEBHOOK' using errcode = '22023';
  end if;

  if exists (select 1 from public.stripe_test_events where event_id = p_event_id) then
    return 'duplicate';
  end if;

  -- Lock the order before the attempt, matching the existing claim function.
  -- The event unique key and this lock protect replays and distinct event IDs.
  select * into fixture from public.stripe_test_orders where id = p_order_id for update;
  if found then
    linked_order := fixture.id;
    select * into attempt from public.stripe_test_attempts
      where id = p_attempt_id and order_id = fixture.id for update;
    if found then
      linked_attempt := attempt.id;
      if fixture.kind = p_order_kind
        and fixture.amount_cents = p_amount_cents and fixture.currency = p_currency
        and attempt.amount_cents = p_amount_cents and attempt.currency = p_currency then
        -- A webhook may arrive before the server saves the session ID. Do not
        -- record an event in that race: let Stripe retry after the binding exists.
        if attempt.status = 'creating' and attempt.stripe_session_id is null then
          raise exception 'TEST_CHECKOUT_NOT_READY' using errcode = 'P0001';
        elsif attempt.stripe_session_id = p_session_id then
          if attempt.status in ('paid','partially_refunded','refunded')
              and attempt.stripe_payment_intent_id = p_payment_intent_id then
            decision := 'ignored'; -- do not regress a refunded payment
          elsif attempt.status in ('pending','failed')
              and (attempt.stripe_payment_intent_id is null or
                   attempt.stripe_payment_intent_id = p_payment_intent_id)
              and attempt.paid_at is null and attempt.refunded_cents = 0 then
            decision := 'applied';
          end if;
        end if;
      end if;
    end if;
  end if;

  -- The event receipt and state transition are one transaction. No raw body is kept.
  -- A duplicate ID (even across different orders) cannot mutate another payment.
  begin
    insert into public.stripe_test_events(event_id,event_type,order_id,attempt_id,provider_created_at,outcome)
      values (p_event_id,'checkout.session.completed',linked_order,linked_attempt,p_provider_created_at,decision)
      on conflict (event_id) do nothing;
    get diagnostics inserted = row_count;
    if inserted = 0 then return 'duplicate'; end if;

    if decision = 'applied' then
      update public.stripe_test_attempts
        set status = 'paid', stripe_payment_intent_id = p_payment_intent_id,
            paid_at = p_provider_created_at, updated_at = now()
        where id = linked_attempt;
    end if;
  exception when unique_violation then
    -- A reused PaymentIntent may conflict with another attempt. The subtransaction
    -- rolls back the provisional event and update before preserving a review record.
    decision := 'review';
    insert into public.stripe_test_events(event_id,event_type,order_id,attempt_id,provider_created_at,outcome)
      values (p_event_id,'checkout.session.completed',linked_order,linked_attempt,p_provider_created_at,decision)
      on conflict (event_id) do nothing;
    get diagnostics inserted = row_count;
    if inserted = 0 then return 'duplicate'; end if;
  end;

  return decision;
end;
$$;
revoke all on function public.sg_test_apply_checkout_paid(text,timestamptz,uuid,uuid,text,text,text,integer,text,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.sg_test_apply_checkout_paid(text,timestamptz,uuid,uuid,text,text,text,integer,text,boolean)
  to service_role;
-- Any linked contradictory paid event requires reconciliation before an
-- automatic Checkout claim, including when an old attempt is expired/cancelled.
-- No review-clearing workflow exists in this draft; never silently clear it.
create or replace function public.sg_test_claim_checkout(p_order_id uuid)
returns public.stripe_test_attempts
language plpgsql security invoker set search_path = ''
as $$
declare
  fixture public.stripe_test_orders;
  attempt public.stripe_test_attempts;
begin
  select * into fixture from public.stripe_test_orders where id = p_order_id for update;
  if not found then raise exception 'TEST_ORDER_NOT_FOUND' using errcode = 'P0002'; end if;
  if exists (
    select 1 from public.stripe_test_events e
      left join public.stripe_test_attempts a on a.id = e.attempt_id
    where (e.order_id = p_order_id or a.order_id = p_order_id) and e.outcome = 'review'
  ) then
    raise exception 'TEST_PAYMENT_REVIEW_REQUIRED' using errcode = 'P0001';
  end if;
  select * into attempt from public.stripe_test_attempts
    where order_id = p_order_id and status not in ('expired','cancelled');
  if found then return attempt; end if;
  insert into public.stripe_test_attempts(order_id,amount_cents,currency)
    values (fixture.id,fixture.amount_cents,fixture.currency) returning * into attempt;
  return attempt;
end;
$$;
revoke all on function public.sg_test_claim_checkout(uuid) from public, anon, authenticated, service_role;
grant execute on function public.sg_test_claim_checkout(uuid) to service_role;
commit;
