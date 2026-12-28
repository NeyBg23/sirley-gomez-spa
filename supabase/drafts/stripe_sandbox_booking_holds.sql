-- DRAFT ONLY: install only over the actual initial schema and Stripe drafts
-- within a disposable database. No production migration, routes or live payments.
begin;
-- Explicit composite link prevents an attempt from another order being linked.
alter table public.stripe_test_attempts add constraint stripe_test_attempt_id_order_key unique(id,order_id);
create table public.stripe_test_booking_holds (
  request_id uuid primary key,
  appointment_id uuid not null unique references public.appointments(id) on delete restrict,
  order_id uuid not null unique references public.stripe_test_orders(id) on delete restrict,
  attempt_id uuid not null unique,
  content_revision integer not null check (content_revision > 0),
  checkout_expires_at timestamptz not null check (isfinite(checkout_expires_at)),
  created_at timestamptz not null default now(),
  foreign key(attempt_id,order_id) references public.stripe_test_attempts(id,order_id) on delete restrict
);
alter table public.stripe_test_booking_holds enable row level security;
revoke all on public.stripe_test_booking_holds from public, anon, authenticated, service_role;
grant select, insert on public.stripe_test_booking_holds to service_role;

-- Trusted server caller only. The current catalog is read under a shared row
-- lock; browser-provided prices, durations and titles are never accepted.
-- Only single-session services are enabled in this draft.
create function public.sg_test_create_booking_hold(
  p_request_id uuid, p_service_id text, p_date date, p_start integer,
  p_customer text, p_phone text, p_email text, p_locale text,
  p_requester_hash text, p_content_revision integer
) returns public.stripe_test_booking_holds
language plpgsql security invoker set search_path = ''
as $$
declare
  h public.stripe_test_booking_holds;
  ap public.appointments;
  fixture public.stripe_test_orders;
  attempt public.stripe_test_attempts;
  catalog public.site_content;
  svc jsonb;
  settings jsonb;
  local_now timestamp;
  starts_at timestamp;
  duration_minutes integer;
  amount numeric;
  expiry timestamptz;
begin
  if p_request_id is null or p_service_id is null or p_service_id !~ '^[a-z0-9-]{1,60}$'
     or p_date is null or not isfinite(p_date) or p_start is null or p_start not between 0 and 1439
     or p_customer is null or char_length(p_customer) not between 2 and 100
     or p_phone is null or char_length(p_phone) not between 7 and 30 or p_phone !~ '^[+0-9 ().-]+$'
     or p_email is null or char_length(p_email) > 150
     or p_locale is null or p_locale not in ('es','en')
     or p_requester_hash is null or p_requester_hash !~ '^[a-f0-9]{64}$'
     or p_content_revision is null or p_content_revision <= 0 then
    raise exception 'INVALID_TEST_BOOKING' using errcode = '22023';
  end if;

  -- Same request key serializes; exactly the same request may be replayed.
  -- The trusted server must bind this high-entropy key to the initiating client.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('stripe-booking:' || p_request_id::text,0));
  select * into h from public.stripe_test_booking_holds where request_id=p_request_id;
  if found then
    select * into ap from public.appointments where id=h.appointment_id;
    if not found or (ap.service_id,ap.date,ap."start",ap.customer,ap.phone,ap.email,ap.locale,ap.requester_hash,h.content_revision)
        is distinct from (p_service_id,p_date,p_start,p_customer,p_phone,p_email,p_locale,p_requester_hash,p_content_revision) then
      raise exception 'TEST_BOOKING_REQUEST_CONFLICT' using errcode='22023';
    end if;
    return h;
  end if;

  -- Match the existing per-phone rate limit, serializing automatic requests.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('stripe-booking-phone:' || p_requester_hash,0));
  if (select count(*) from public.appointments
      where requester_hash=p_requester_hash and created_at > clock_timestamp()-interval '1 hour') >= 6 then
    raise exception 'TEST_BOOKING_RATE_LIMIT' using errcode='P0001';
  end if;
  select * into catalog from public.site_content where key='main' for share;
  if not found or catalog.revision <> p_content_revision then
    raise exception 'TEST_BOOKING_CATALOG_CHANGED' using errcode='P0001';
  end if;
  settings := catalog.payload->'settings';
  if settings->>'timezone' is distinct from 'America/New_York' then
    raise exception 'TEST_BOOKING_SETTINGS_INVALID' using errcode='P0001';
  end if;
  select value into svc from jsonb_array_elements(catalog.payload->'services')
    where value->>'id'=p_service_id;
  if not found or svc->'active' is distinct from 'true'::jsonb or svc->>'sessions' is distinct from '1' then
    raise exception 'TEST_BOOKING_SERVICE_UNAVAILABLE' using errcode='P0001';
  end if;
  local_now := clock_timestamp() at time zone 'America/New_York';
  if svc ? 'expires' and coalesce((svc->>'expires')::date < local_now::date,true) then
    raise exception 'TEST_BOOKING_SERVICE_UNAVAILABLE' using errcode='P0001';
  end if;
  duration_minutes := (svc->>'duration')::integer;
  amount := (svc->>'price')::numeric;
  if duration_minutes is null or duration_minutes not between 15 and 150
     or amount is null or amount not between 0.50 and 10000
     or amount*100 <> trunc(amount*100)
     or coalesce(char_length(svc->'title'->>p_locale),0) not between 1 and 200 then
    raise exception 'TEST_BOOKING_CATALOG_INVALID' using errcode='P0001';
  end if;
  starts_at := p_date::timestamp + p_start * interval '1 minute';
  -- 31 minutes total, including a one-minute margin to satisfy Checkout's
  -- 30-minute minimum at creation. The deadline is immutable for retries.
  expiry := date_trunc('second',clock_timestamp())+interval '31 minutes';
  if starts_at < local_now+interval '35 minutes'
     or p_date > local_now::date+90
     or not coalesce(settings->'days' @> jsonb_build_array(extract(dow from p_date)::integer),false)
     or coalesce(settings->'blockedDates' @> jsonb_build_array(to_char(p_date,'YYYY-MM-DD')),true)
     or p_start % 15 <> coalesce((extract(hour from (settings->>'open')::time)*60+extract(minute from (settings->>'open')::time))::integer % 15,-1)
     or p_start < coalesce(extract(hour from (settings->>'open')::time)*60+extract(minute from (settings->>'open')::time),1440)
     or p_start+duration_minutes > coalesce(extract(hour from (settings->>'close')::time)*60+extract(minute from (settings->>'close')::time),0)
     or expiry >= (starts_at at time zone 'America/New_York') then
    raise exception 'TEST_BOOKING_SLOT_UNAVAILABLE' using errcode='P0001';
  end if;

  -- The original exclusion constraint is authoritative, including overlap
  -- with legacy manual appointments. All three inserts are atomic.
  insert into public.appointments(reference,customer,phone,email,service_id,service_name,price,date,"start","end",status,locale,requester_hash)
    values ('QA-'||replace(gen_random_uuid()::text,'-',''),p_customer,p_phone,p_email,p_service_id,svc->'title',amount,
      p_date,p_start,p_start+duration_minutes,'pending',p_locale,p_requester_hash) returning * into ap;
  insert into public.stripe_test_orders(kind,title,amount_cents)
    values ('appointment',svc->'title'->>p_locale,(amount*100)::integer) returning * into fixture;
  select * into attempt from public.sg_test_claim_checkout(fixture.id);
  insert into public.stripe_test_booking_holds(request_id,appointment_id,order_id,attempt_id,content_revision,checkout_expires_at)
    values(p_request_id,ap.id,fixture.id,attempt.id,catalog.revision,expiry) returning * into h;
  return h;
end;
$$;
revoke all on function public.sg_test_create_booking_hold(uuid,text,date,integer,text,text,text,text,text,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.sg_test_create_booking_hold(uuid,text,date,integer,text,text,text,text,text,integer) to service_role;

-- A linked order has exactly one lifetime Checkout attempt. After verified
-- expiration a NEW reservation must claim the slot, not recycle an old order.
create function public.sg_test_booking_single_attempt() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if exists(select 1 from public.stripe_test_booking_holds where order_id=new.order_id) then
    raise exception 'TEST_BOOKING_HOLD_TERMINAL' using errcode='P0001';
  end if;
  return new;
end;
$$;
create trigger stripe_test_booking_single_attempt before insert on public.stripe_test_attempts
  for each row execute function public.sg_test_booking_single_attempt();

-- Preserve manual booking behavior, but reserve transitions of linked rows
-- for the verified ledger. No direct edit, deletion, cancellation or
-- confirmation of a payment-linked booking while payment is unresolved.
create function public.sg_test_guard_booking_hold() returns trigger
language plpgsql security invoker set search_path='' as $$
declare payment_state text;
begin
  select a.status into payment_state from public.stripe_test_booking_holds h
    join public.stripe_test_attempts a on a.id=h.attempt_id where h.appointment_id=old.id;
  if not found then
    if tg_op='DELETE' then return old; end if;
    return new;
  end if;
  if tg_op='DELETE' then raise exception 'TEST_BOOKING_PAYMENT_GUARD' using errcode='P0001'; end if;
  if (to_jsonb(new)-'status') is distinct from (to_jsonb(old)-'status') then
    raise exception 'TEST_BOOKING_PAYMENT_GUARD' using errcode='P0001';
  end if;
  if new.status=old.status
    or (old.status='pending' and new.status='confirmed' and payment_state='paid')
    or (old.status='pending' and new.status='cancelled' and payment_state='expired')
    or (old.status='confirmed' and new.status='completed' and payment_state='paid') then
    return new;
  end if;
  raise exception 'TEST_BOOKING_PAYMENT_GUARD' using errcode='P0001';
end;
$$;
create trigger stripe_test_guard_booking_hold before update or delete on public.appointments
  for each row execute function public.sg_test_guard_booking_hold();

-- The verified paid-event RPC's existing transaction updates the ledger.
-- Its trigger confirms the appointment in the very same transaction, or
-- rolls back BOTH the receipt and the payment if confirmation cannot apply.
create function public.sg_test_project_booking_payment() returns trigger
language plpgsql security invoker set search_path='' as $$
declare
  h public.stripe_test_booking_holds;
  changed integer;
begin
  select * into h from public.stripe_test_booking_holds where attempt_id=new.id;
  if not found then return new; end if;
  if (new.order_id,new.amount_cents,new.currency) is distinct from (old.order_id,old.amount_cents,old.currency)
     or (old.stripe_session_id is not null and
       (new.stripe_session_id,new.session_expires_at) is distinct from (old.stripe_session_id,old.session_expires_at)) then
    raise exception 'TEST_BOOKING_BINDING_IMMUTABLE' using errcode='P0001';
  end if;
  if new.status in ('pending','paid','expired') and
     (new.stripe_session_id is null or new.session_expires_at is distinct from h.checkout_expires_at) then
    raise exception 'TEST_BOOKING_BINDING_INVALID' using errcode='P0001';
  end if;
  if old.status=new.status then return new; end if;
  if new.status='paid' and old.status in ('pending','failed') then
    if not exists(select 1 from public.stripe_test_events where attempt_id=new.id and order_id=new.order_id
        and event_type='checkout.session.completed' and outcome='applied') then
      raise exception 'TEST_BOOKING_PAYMENT_EVIDENCE_REQUIRED' using errcode='P0001';
    end if;
    update public.appointments set status='confirmed' where id=h.appointment_id and status='pending';
    get diagnostics changed=row_count;
  elsif new.status='expired' and old.status in ('pending','failed') then
    if not exists(select 1 from public.stripe_test_events where attempt_id=new.id and order_id=new.order_id
        and event_type='checkout.session.expired' and outcome='applied') then
      raise exception 'TEST_BOOKING_EXPIRATION_EVIDENCE_REQUIRED' using errcode='P0001';
    end if;
    update public.appointments set status='cancelled' where id=h.appointment_id and status='pending';
    get diagnostics changed=row_count;
  elsif (old.status='creating' and new.status='pending') or
        (old.status='pending' and new.status='failed') or
        (old.status='failed' and new.status='pending') then
    return new;
  else
    raise exception 'TEST_BOOKING_TRANSITION_UNSUPPORTED' using errcode='P0001';
  end if;
  if changed <> 1 then raise exception 'TEST_BOOKING_PROJECTION_CONFLICT' using errcode='P0001'; end if;
  return new;
end;
$$;
create trigger stripe_test_project_booking_payment after update on public.stripe_test_attempts
  for each row execute function public.sg_test_project_booking_payment();

-- Bind only the exact, precomputed deadline, after a trusted server verified
-- the Stripe account, session, metadata, amount, currency and open status.
-- A stale creation response never permits new Checkout or releasing the slot.
create function public.sg_test_bind_booking_checkout(
  p_order_id uuid,p_attempt_id uuid,p_session_id text,p_expires_at timestamptz
) returns public.stripe_test_attempts
language plpgsql security invoker set search_path='' as $$
declare h public.stripe_test_booking_holds; attempt public.stripe_test_attempts;
begin
  perform 1 from public.stripe_test_orders where id=p_order_id for update;
  select * into h from public.stripe_test_booking_holds where order_id=p_order_id and attempt_id=p_attempt_id;
  if not found or p_session_id is null or p_session_id !~ '^cs_test_[A-Za-z0-9_]+$'
     or length(p_session_id)>255 or p_expires_at is distinct from h.checkout_expires_at then
    raise exception 'TEST_BOOKING_BINDING_INVALID' using errcode='P0001';
  end if;
  select * into attempt from public.stripe_test_attempts where id=p_attempt_id for update;
  if attempt.stripe_session_id=p_session_id and attempt.session_expires_at=p_expires_at then return attempt; end if;
  if attempt.status<>'creating' or attempt.stripe_session_id is not null or p_expires_at<=clock_timestamp() then
    raise exception 'TEST_BOOKING_BINDING_INVALID' using errcode='P0001';
  end if;
  update public.stripe_test_attempts set stripe_session_id=p_session_id,session_expires_at=p_expires_at,
    status='pending',updated_at=now() where id=p_attempt_id returning * into attempt;
  return attempt;
end;
$$;
revoke all on function public.sg_test_bind_booking_checkout(uuid,uuid,text,timestamptz)
  from public,anon,authenticated,service_role;
grant execute on function public.sg_test_bind_booking_checkout(uuid,uuid,text,timestamptz) to service_role;

-- Only verified provider expiration (signed snapshot + corroborated readback
-- in the future adapter) releases a bound unpaid slot. A wall clock, browser
-- return/cancel URL, missing session, or failed card never releases it.
create function public.sg_test_release_expired_booking(
  p_event_id text,p_provider_created_at timestamptz,p_order_id uuid,p_attempt_id uuid,
  p_session_id text,p_amount_cents integer,p_currency text,p_status text,p_payment_status text,p_livemode boolean
) returns text
language plpgsql security invoker set search_path='' as $$
declare h public.stripe_test_booking_holds; attempt public.stripe_test_attempts;
  existing public.stripe_test_events; inserted integer;
begin
  if p_event_id is null or length(p_event_id)>255 or p_event_id !~ '^evt_[A-Za-z0-9_]+$'
     or p_provider_created_at is null or not isfinite(p_provider_created_at)
     or p_livemode is distinct from false or p_status is distinct from 'expired'
     or p_payment_status is distinct from 'unpaid' or p_currency is distinct from 'usd'
     or p_session_id is null or p_session_id !~ '^cs_test_[A-Za-z0-9_]+$' or length(p_session_id)>255 then
    raise exception 'INVALID_TEST_BOOKING_EXPIRATION' using errcode='22023';
  end if;
  perform 1 from public.stripe_test_orders where id=p_order_id for update;
  select * into h from public.stripe_test_booking_holds where order_id=p_order_id and attempt_id=p_attempt_id;
  if not found then raise exception 'TEST_BOOKING_EXPIRATION_MISMATCH' using errcode='P0001'; end if;
  select * into attempt from public.stripe_test_attempts where id=p_attempt_id for update;
  if attempt.stripe_session_id is distinct from p_session_id or attempt.amount_cents is distinct from p_amount_cents
     or attempt.session_expires_at is distinct from h.checkout_expires_at then
    raise exception 'TEST_BOOKING_EXPIRATION_MISMATCH' using errcode='P0001';
  end if;
  select * into existing from public.stripe_test_events where event_id=p_event_id;
  if found then
    if (existing.order_id,existing.attempt_id,existing.event_type)
      is distinct from (p_order_id,p_attempt_id,'checkout.session.expired')
      or existing.outcome not in ('applied','ignored') then
      raise exception 'TEST_BOOKING_EVENT_CONFLICT' using errcode='P0001';
    end if;
    return 'duplicate';
  end if;
  if attempt.status<>'expired' and (attempt.status not in ('pending','failed')
     or attempt.paid_at is not null or attempt.refunded_cents<>0
     or exists(select 1 from public.stripe_test_events where order_id=p_order_id and outcome='review')) then
    raise exception 'TEST_BOOKING_EXPIRATION_REVIEW' using errcode='P0001';
  end if;
  insert into public.stripe_test_events(event_id,event_type,order_id,attempt_id,provider_created_at,outcome)
    values(p_event_id,'checkout.session.expired',p_order_id,p_attempt_id,p_provider_created_at,
      case when attempt.status='expired' then 'ignored' else 'applied' end)
    on conflict(event_id) do nothing;
  get diagnostics inserted=row_count;
  if inserted<>1 then raise exception 'TEST_BOOKING_EVENT_CONFLICT' using errcode='P0001'; end if;
  if attempt.status='expired' then return 'duplicate'; end if;
  update public.stripe_test_attempts set status='expired',updated_at=now() where id=p_attempt_id;
  return 'applied';
end;
$$;
revoke all on function public.sg_test_release_expired_booking(text,timestamptz,uuid,uuid,text,integer,text,text,text,boolean)
  from public,anon,authenticated,service_role;
grant execute on function public.sg_test_release_expired_booking(text,timestamptz,uuid,uuid,text,integer,text,text,text,boolean) to service_role;
-- Atomic non-PII projection for trusted preview/status and webhook adapters.
create function public.sg_test_read_booking_hold(p_request_id uuid)
returns jsonb language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'requestId',h.request_id,'orderId',h.order_id,'attemptId',h.attempt_id,
    'amountCents',o.amount_cents,'name',o.title,'locale',ap.locale,
    'expiresAt',extract(epoch from h.checkout_expires_at)::bigint,
    'sessionId',a.stripe_session_id,'attemptStatus',a.status,'appointmentStatus',ap.status,
    'review',exists(select 1 from public.stripe_test_events e where e.order_id=h.order_id and e.outcome='review'),
    'reference',ap.reference
  )
  from public.stripe_test_booking_holds h
  join public.stripe_test_orders o on o.id=h.order_id
  join public.stripe_test_attempts a on a.id=h.attempt_id and a.order_id=h.order_id
  join public.appointments ap on ap.id=h.appointment_id
  where h.request_id=p_request_id;
$$;
create function public.sg_test_read_booking_order(p_order_id uuid,p_attempt_id uuid)
returns jsonb language sql stable security invoker set search_path='' as $$
  select public.sg_test_read_booking_hold(h.request_id) from public.stripe_test_booking_holds h
    where h.order_id=p_order_id and h.attempt_id=p_attempt_id;
$$;
revoke all on function public.sg_test_read_booking_hold(uuid) from public,anon,authenticated,service_role;
revoke all on function public.sg_test_read_booking_order(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.sg_test_read_booking_hold(uuid),public.sg_test_read_booking_order(uuid,uuid) to service_role;
commit;
