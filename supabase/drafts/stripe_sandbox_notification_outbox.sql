-- DRAFT ONLY. Local notification simulation; install after manual approvals.
-- No recipient addresses, capabilities, network calls, provider or delivery claims.
begin;
create table public.stripe_test_notification_outbox (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.stripe_test_approval_requests(request_id) on delete restrict,
  kind text not null,
  audience text not null,
  created_at timestamptz not null default clock_timestamp(),
  unique(request_id,kind,audience),
  check ((audience='operator' and kind in ('request_received','payment_confirmed','payment_expired','approval_review'))
      or (audience='customer' and kind in ('payment_link_ready','payment_confirmed','payment_expired','request_rejected')))
);
create index stripe_test_notification_recent on public.stripe_test_notification_outbox(created_at desc,id);
alter table public.stripe_test_notification_outbox enable row level security;
revoke all on public.stripe_test_notification_outbox from public,anon,authenticated,service_role;
grant select,insert on public.stripe_test_notification_outbox to service_role;

-- One immutable notice of each kind/audience per request, in the same
-- transaction as the source change. A rotated private link is NOT resent
-- by this outbox; use the current link in the admin UI, not stored secrets.
create function public.sg_test_capture_approval_notice() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='INSERT' then
    if new.state='requested' then
      insert into public.stripe_test_notification_outbox(request_id,kind,audience)
      values(new.request_id,'request_received','operator') on conflict(request_id,kind,audience) do nothing;
    end if;
  else
    if new.state='rejected' and old.state='requested' then
      insert into public.stripe_test_notification_outbox(request_id,kind,audience)
      values(new.request_id,'request_rejected','customer') on conflict(request_id,kind,audience) do nothing;
    elsif new.state='review' and old.state='approving' then
      insert into public.stripe_test_notification_outbox(request_id,kind,audience)
      values(new.request_id,'approval_review','operator') on conflict(request_id,kind,audience) do nothing;
    end if;
    if new.state='approved' and old.link_hash is null and new.link_hash is not null then
      insert into public.stripe_test_notification_outbox(request_id,kind,audience)
      values(new.request_id,'payment_link_ready','customer') on conflict(request_id,kind,audience) do nothing;
    end if;
  end if;
  return new;
end; $$;
create trigger stripe_test_capture_approval_notice after insert or update on public.stripe_test_approval_requests
for each row execute function public.sg_test_capture_approval_notice();

-- Existing payment projection validates the Stripe receipt before changing
-- the appointment. A second verification here limits notices to linked,
-- provider-confirmed payments/expirations, never a redirect or local timer.
create function public.sg_test_capture_booking_notice() returns trigger
language plpgsql security invoker set search_path='' as $$
declare k text; expected_state text; expected_event text; rid uuid;
begin
  if old.status<>'pending' then return new; end if;
  if new.status='confirmed' then
    k:='payment_confirmed';expected_state:='paid';expected_event:='checkout.session.completed';
  elsif new.status='cancelled' then
    k:='payment_expired';expected_state:='expired';expected_event:='checkout.session.expired';
  else return new; end if;
  select r.request_id into rid from public.stripe_test_approval_requests r
    join public.stripe_test_booking_holds h on h.request_id=r.request_id
    join public.stripe_test_attempts a on a.id=h.attempt_id
    where h.appointment_id=new.id and a.status=expected_state
      and exists(select 1 from public.stripe_test_events e where e.attempt_id=a.id
        and e.order_id=h.order_id and e.event_type=expected_event and e.outcome='applied');
  if found then
    insert into public.stripe_test_notification_outbox(request_id,kind,audience)
      values(rid,k,'operator'),(rid,k,'customer') on conflict(request_id,kind,audience) do nothing;
  end if;
  return new;
end; $$;
create trigger stripe_test_capture_booking_notice after update of status on public.appointments
for each row execute function public.sg_test_capture_booking_notice();

-- Only the allowlisted operator sees a bounded, minimized preview. No
-- private token, email, phone, raw events or provider IDs leave this query.
create function public.sg_test_notification_list(p_actor uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
begin
  perform public.sg_test_approval_actor(p_actor);
  return coalesce((select jsonb_agg(x order by x."createdAt" desc,x.id) from (
    select n.id,n.kind,n.audience,n.created_at as "createdAt", r.payload->>'date' as date,
      (r.payload->>'start')::int as start,
      case when n.audience='operator' then 'es' else r.payload->>'locale' end as locale,
      case when n.kind in ('payment_link_ready','payment_confirmed','payment_expired') then o.amount_cents else null end as "amountCents"
    from public.stripe_test_notification_outbox n
    join public.stripe_test_approval_requests r on r.request_id=n.request_id
    left join public.stripe_test_booking_holds h on h.request_id=r.request_id
    left join public.stripe_test_orders o on o.id=h.order_id
    order by n.created_at desc,n.id limit 100
  ) x),'[]'::jsonb);
end; $$;
revoke all on function public.sg_test_capture_approval_notice(),public.sg_test_capture_booking_notice(),
  public.sg_test_notification_list(uuid) from public,anon,authenticated,service_role;
grant execute on function public.sg_test_capture_approval_notice(),public.sg_test_capture_booking_notice(),
  public.sg_test_notification_list(uuid) to service_role;
commit;
