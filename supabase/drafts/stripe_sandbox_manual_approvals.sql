-- DRAFT ONLY. Install after native booking drafts in an isolated Sandbox DB.
-- Do not apply to production. A request is not a hold until admin approval.
begin;
create table public.stripe_test_approval_requests (
  request_id uuid primary key,
  payload jsonb not null check (jsonb_typeof(payload)='object'),
  state text not null default 'requested' check (state in ('requested','approving','approved','rejected','review')),
  created_by uuid not null,
  decided_by uuid,
  created_at timestamptz not null default clock_timestamp(),
  decided_at timestamptz,
  link_hash text unique check(link_hash is null or link_hash ~ '^[a-f0-9]{64}$'),
  link_expires_at timestamptz,
  check ((state='requested' and decided_by is null and decided_at is null) or
         (state<>'requested' and decided_by is not null and decided_at is not null)),
  check ((link_hash is null and link_expires_at is null) or
         (state='approved' and link_hash is not null and link_expires_at is not null and isfinite(link_expires_at)))
);
create index stripe_test_approval_queue on public.stripe_test_approval_requests(state,created_at desc);
alter table public.stripe_test_approval_requests enable row level security;
revoke all on public.stripe_test_approval_requests from public,anon,authenticated,service_role;
grant select,insert,update(state,decided_by,decided_at,link_hash,link_expires_at) on public.stripe_test_approval_requests to service_role;

create function public.sg_test_approval_actor(p_actor uuid) returns void
language plpgsql security invoker set search_path='' as $$
begin
  if not exists(select 1 from public.admins where user_id=p_actor) then
    raise exception 'TEST_APPROVAL_UNAUTHORIZED' using errcode='42501';
  end if;
end; $$;

create function public.sg_test_approval_submit(p_actor uuid,p_id uuid,p_payload jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare row public.stripe_test_approval_requests;
begin
  perform public.sg_test_approval_actor(p_actor);
  -- Edge applies the strict typed form schema. Reject mismatched IDs and
  -- unexpected fields again here; the trusted SQL hold validates the catalog.
  if p_id is null or p_payload is null or jsonb_typeof(p_payload)<>'object'
    or p_payload->>'requestId' is distinct from p_id::text
    or not (p_payload ?& array['requestId','serviceId','date','start','customer','phone','email','locale','requesterHash','revision'])
    or (p_payload-array['requestId','serviceId','date','start','customer','phone','email','locale','requesterHash','revision'])<>'{}'::jsonb
    or jsonb_typeof(p_payload->'start')<>'number' or jsonb_typeof(p_payload->'revision')<>'number'
    or length(p_payload::text)>4096 then
    raise exception 'INVALID_TEST_BOOKING' using errcode='22023';
  end if;
  insert into public.stripe_test_approval_requests(request_id,payload,created_by)
    values(p_id,p_payload,p_actor) on conflict do nothing;
  select * into row from public.stripe_test_approval_requests where request_id=p_id;
  if not found or row.created_by is distinct from p_actor or row.payload<>p_payload then
    raise exception 'TEST_BOOKING_REQUEST_CONFLICT' using errcode='22023';
  end if;
  return jsonb_build_object('requestId',row.request_id,'state',row.state);
end; $$;

create function public.sg_test_approval_list(p_actor uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
begin
  perform public.sg_test_approval_actor(p_actor);
  return coalesce((select jsonb_agg(x order by x.created_at desc) from (
    select r.request_id as "requestId", r.state, case when r.created_by is null then 'customer' else 'operator' end as source, r.payload->>'customer' as customer,
      r.payload->>'serviceId' as "serviceId", r.payload->>'date' as date,
      (r.payload->>'start')::int as start, r.payload->>'locale' as locale,
      r.created_at, r.decided_at, a.status as "paymentState", h.checkout_expires_at as "checkoutExpiresAt",
      o.amount_cents as "amountCents", r.link_expires_at as "linkExpiresAt"
    from public.stripe_test_approval_requests r
    left join public.stripe_test_booking_holds h on h.request_id=r.request_id
    left join public.stripe_test_attempts a on a.id=h.attempt_id
    left join public.stripe_test_orders o on o.id=h.order_id
    order by r.created_at desc limit 100
  ) x),'[]'::jsonb);
end; $$;

-- The decision and slot claim are one transaction. Competing approvals,
-- stale catalog, overlaps or changed schedules cannot issue a Checkout.
create function public.sg_test_approval_begin(p_actor uuid,p_id uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare r public.stripe_test_approval_requests; p jsonb;
begin
  perform public.sg_test_approval_actor(p_actor);
  select * into r from public.stripe_test_approval_requests where request_id=p_id for update;
  if not found or r.state<>'requested' then raise exception 'TEST_APPROVAL_NOT_PENDING' using errcode='P0001'; end if;
  p:=r.payload;
  perform public.sg_test_create_booking_hold(p_id,p->>'serviceId',(p->>'date')::date,(p->>'start')::int,
    p->>'customer',p->>'phone',p->>'email',p->>'locale',p->>'requesterHash',(p->>'revision')::int);
  update public.stripe_test_approval_requests set state='approving',decided_by=p_actor,decided_at=clock_timestamp()
    where request_id=p_id;
  return p;
end; $$;

create function public.sg_test_approval_finish(p_actor uuid,p_id uuid,p_success boolean) returns text
language plpgsql security invoker set search_path='' as $$
declare r public.stripe_test_approval_requests; next_state text;
begin
  perform public.sg_test_approval_actor(p_actor);
  select * into r from public.stripe_test_approval_requests where request_id=p_id for update;
  if not found or r.state<>'approving' or r.decided_by<>p_actor then
    raise exception 'TEST_APPROVAL_NOT_PENDING' using errcode='P0001';
  end if;
  next_state:='review';
  if p_success is true and exists(
    select 1 from public.stripe_test_booking_holds h join public.stripe_test_attempts a on a.id=h.attempt_id
    join public.appointments ap on ap.id=h.appointment_id
    where h.request_id=p_id and a.status='pending' and a.stripe_session_id is not null
      and a.session_expires_at=h.checkout_expires_at and h.checkout_expires_at>clock_timestamp() and ap.status='pending'
  ) then next_state:='approved'; end if;
  update public.stripe_test_approval_requests set state=next_state where request_id=p_id;
  return next_state;
end; $$;

create function public.sg_test_approval_reject(p_actor uuid,p_id uuid) returns text
language plpgsql security invoker set search_path='' as $$
begin
  perform public.sg_test_approval_actor(p_actor);
  update public.stripe_test_approval_requests set state='rejected',decided_by=p_actor,decided_at=clock_timestamp()
    where request_id=p_id and state='requested';
  if not found then raise exception 'TEST_APPROVAL_NOT_PENDING' using errcode='P0001'; end if;
  return 'rejected';
end; $$;

-- The raw 256-bit capability is only returned once by Edge. Rotation revokes
-- app access with the prior hash, not a previously disclosed Stripe URL.
create function public.sg_test_approval_issue(p_actor uuid,p_id uuid,p_hash text) returns timestamptz
language plpgsql security invoker set search_path='' as $$
declare r public.stripe_test_approval_requests; deadline timestamptz;
begin
  perform public.sg_test_approval_actor(p_actor);
  if p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_TEST_BOOKING' using errcode='22023'; end if;
  select * into r from public.stripe_test_approval_requests where request_id=p_id for update;
  if not found or r.state<>'approved' then raise exception 'TEST_APPROVAL_LINK_UNAVAILABLE' using errcode='P0001'; end if;
  select h.checkout_expires_at into deadline from public.stripe_test_booking_holds h
    join public.stripe_test_attempts a on a.id=h.attempt_id
    join public.appointments ap on ap.id=h.appointment_id
    where h.request_id=p_id and a.status='pending' and a.stripe_session_id is not null
      and a.session_expires_at=h.checkout_expires_at and ap.status='pending';
  if not found or deadline<=clock_timestamp() then raise exception 'TEST_APPROVAL_LINK_UNAVAILABLE' using errcode='P0001'; end if;
  update public.stripe_test_approval_requests set link_hash=p_hash,link_expires_at=deadline where request_id=p_id;
  return deadline;
end; $$;

create function public.sg_test_approval_resolve(p_hash text) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  if p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then return null; end if;
  select r.payload into result from public.stripe_test_approval_requests r
    join public.stripe_test_booking_holds h on h.request_id=r.request_id
    join public.stripe_test_attempts a on a.id=h.attempt_id
    where r.link_hash=p_hash and r.state='approved' and r.link_expires_at>clock_timestamp()
      and r.link_expires_at<=h.checkout_expires_at and a.stripe_session_id is not null
      and a.status in ('pending','failed','paid','expired');
  return result;
end; $$;

-- Existing admin agenda can distinguish Stripe holds from legacy manual
-- appointments without returning provider IDs, capabilities or raw events.
create function public.sg_test_admin_booking_states(p_actor uuid,p_ids uuid[]) returns jsonb
language plpgsql security invoker set search_path='' as $$
begin
  perform public.sg_test_approval_actor(p_actor);
  if p_ids is null or cardinality(p_ids)>500 then raise exception 'INVALID_TEST_BOOKING' using errcode='22023'; end if;
  return coalesce((select jsonb_object_agg(h.appointment_id::text,a.status)
    from public.stripe_test_booking_holds h join public.stripe_test_attempts a on a.id=h.attempt_id
    where h.appointment_id=any(p_ids)),'{}'::jsonb);
end; $$;
revoke all on function public.sg_test_admin_booking_states(uuid,uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.sg_test_admin_booking_states(uuid,uuid[]) to service_role;

revoke all on function public.sg_test_approval_actor(uuid),public.sg_test_approval_submit(uuid,uuid,jsonb),
  public.sg_test_approval_list(uuid),public.sg_test_approval_begin(uuid,uuid),public.sg_test_approval_finish(uuid,uuid,boolean),
  public.sg_test_approval_reject(uuid,uuid),public.sg_test_approval_issue(uuid,uuid,text),public.sg_test_approval_resolve(text)
  from public,anon,authenticated,service_role;
grant execute on function public.sg_test_approval_actor(uuid),public.sg_test_approval_submit(uuid,uuid,jsonb),
  public.sg_test_approval_list(uuid),public.sg_test_approval_begin(uuid,uuid),public.sg_test_approval_finish(uuid,uuid,boolean),
  public.sg_test_approval_reject(uuid,uuid),public.sg_test_approval_issue(uuid,uuid,text),public.sg_test_approval_resolve(text)
  to service_role;
commit;
