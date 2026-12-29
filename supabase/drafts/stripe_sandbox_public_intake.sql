-- DRAFT ONLY. Synthetic public intake on explicitly isolated preview.
-- No actual customer data, provider call or booking hold until approval.
begin;
alter table public.stripe_test_approval_requests
  alter column created_by drop not null,
  add column intake_hash text unique,
  add column intake_expires_at timestamptz,
  add constraint stripe_test_intake_origin check (
    (created_by is not null and intake_hash is null and intake_expires_at is null)
    or (created_by is null and intake_hash is not null and intake_hash ~ '^[a-f0-9]{64}$'
        and intake_expires_at is not null and isfinite(intake_expires_at))
  );
create index stripe_test_intake_rate on public.stripe_test_approval_requests(created_at) where created_by is null;

create function public.sg_test_intake_submit(p_id uuid,p_payload jsonb,p_hash text) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare r public.stripe_test_approval_requests; c public.site_content; svc jsonb; settings jsonb;
  d date; s int; dt timestamp; local_now timestamp; opening int; closing int; duration int;
begin
  if p_id is null or p_hash is null or p_hash !~ '^[a-f0-9]{64}$'
    or p_payload is null or jsonb_typeof(p_payload)<>'object' or length(p_payload::text)>4096
    or not (p_payload ?& array['requestId','serviceId','date','start','customer','phone','email','locale','requesterHash','revision'])
    or (p_payload-array['requestId','serviceId','date','start','customer','phone','email','locale','requesterHash','revision'])<>'{}'::jsonb
    or p_payload->>'requestId' is distinct from p_id::text
    or p_payload->>'serviceId' is distinct from 'qa-single'
    or p_payload->>'customer' is distinct from 'Cliente prueba'
    or p_payload->>'phone' is distinct from '0000000000'
    or p_payload->>'email' is distinct from 'qa@example.com'
    or coalesce(p_payload->>'locale','') not in ('es','en')
    or p_payload->>'requesterHash' is distinct from encode(sha256(convert_to('sirley-gomez-spa|0000000000','UTF8')),'hex')
    or jsonb_typeof(p_payload->'start') is distinct from 'number'
    or jsonb_typeof(p_payload->'revision') is distinct from 'number'
    or coalesce(p_payload->>'date','') !~ '^\d{4}-\d{2}-\d{2}$'
    then raise exception 'INVALID_TEST_BOOKING' using errcode='22023'; end if;
  d:=(p_payload->>'date')::date;s:=(p_payload->>'start')::int;
  -- One fixed global limit for intentionally single-identity synthetic QA.
  -- Replay first, so transport ambiguity does not consume another request.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('stripe-test-public-intake',0));
  select * into r from public.stripe_test_approval_requests where request_id=p_id or intake_hash=p_hash;
  if found then
    if r.request_id<>p_id or r.created_by is not null or r.intake_hash is distinct from p_hash
      or r.payload is distinct from p_payload or r.intake_expires_at<=clock_timestamp()
      then raise exception 'TEST_BOOKING_REQUEST_CONFLICT' using errcode='22023'; end if;
    return jsonb_build_object('state','received');
  end if;
  if (select count(*) from public.stripe_test_approval_requests where created_by is null
       and created_at>clock_timestamp()-interval '1 hour')>=6 then
    raise exception 'TEST_BOOKING_RATE_LIMIT' using errcode='P0001';
  end if;
  select * into c from public.site_content where key='main' for share;
  if not found or c.revision is distinct from (p_payload->>'revision')::int then
    raise exception 'TEST_BOOKING_CATALOG_CHANGED' using errcode='P0001';
  end if;
  settings:=c.payload->'settings';
  select value into svc from jsonb_array_elements(c.payload->'services') where value->>'id'='qa-single';
  if not found or svc->'active' is distinct from 'true'::jsonb or svc->>'sessions' is distinct from '1'
    or (svc->>'price')::numeric is distinct from 1::numeric
    or settings->>'timezone' is distinct from 'America/New_York'
    then raise exception 'TEST_BOOKING_SERVICE_UNAVAILABLE' using errcode='P0001'; end if;
  local_now:=clock_timestamp() at time zone 'America/New_York';
  if svc ? 'expires' and coalesce((svc->>'expires')::date<local_now::date,true) then
    raise exception 'TEST_BOOKING_SERVICE_UNAVAILABLE' using errcode='P0001'; end if;
  duration:=(svc->>'duration')::int;
  opening:=extract(hour from (settings->>'open')::time)*60+extract(minute from (settings->>'open')::time);
  closing:=extract(hour from (settings->>'close')::time)*60+extract(minute from (settings->>'close')::time);
  dt:=d::timestamp+s*interval '1 minute';
  if duration is null or duration not between 15 and 150 or opening is null or closing is null
    or d>local_now::date+6 or dt<local_now+interval '35 minutes'
    or not coalesce(settings->'days' @> jsonb_build_array(extract(dow from d)::int),false)
    or coalesce(settings->'blockedDates' @> jsonb_build_array(to_char(d,'YYYY-MM-DD')),true)
    or s<opening or s+duration>closing or s%15<>opening%15
    or exists(select 1 from public.appointments where date=d and status<>'cancelled'
        and "start"<s+duration and "end">s)
    then raise exception 'TEST_BOOKING_SLOT_UNAVAILABLE' using errcode='P0001'; end if;
  insert into public.stripe_test_approval_requests(request_id,payload,created_by,intake_hash,intake_expires_at)
    values(p_id,p_payload,null,p_hash,clock_timestamp()+interval '7 days');
  return jsonb_build_object('state','received');
end; $$;

-- Never expose a raw key or customer information. Returned requestId is
-- internal RPC data only; the service's external projection removes it.
create function public.sg_test_intake_read(p_hash text) returns jsonb
language sql security invoker set search_path='' as $$
  select jsonb_build_object('requestId',r.request_id,'state',r.state,'date',r.payload->>'date',
    'start',(r.payload->>'start')::int,'locale',r.payload->>'locale')
  from public.stripe_test_approval_requests r where r.created_by is null and r.intake_hash=p_hash
    and r.intake_expires_at>clock_timestamp()
$$;

-- A separate tracker capability can resolve to a payable booking only
-- after the existing authorized approval and durable Stripe binding.
-- Manual-link rotation affects the manual link, not the original tracker.
-- Seven-day tracking is not a seven-day payment deadline: the original
-- 31-minute immutable hold still governs whether checkout is accessible.
create function public.sg_test_intake_resolve(p_hash text) returns jsonb
language sql security invoker set search_path='' as $$
  select r.payload from public.stripe_test_approval_requests r
    join public.stripe_test_booking_holds h on h.request_id=r.request_id
    join public.stripe_test_attempts a on a.id=h.attempt_id
    where r.created_by is null and r.intake_hash=p_hash and r.intake_expires_at>clock_timestamp()
      and r.state='approved' and a.stripe_session_id is not null
      and a.session_expires_at=h.checkout_expires_at and a.status in ('pending','failed','paid','expired')
$$;
revoke all on function public.sg_test_intake_submit(uuid,jsonb,text),public.sg_test_intake_read(text),public.sg_test_intake_resolve(text)
  from public,anon,authenticated,service_role;
grant execute on function public.sg_test_intake_submit(uuid,jsonb,text),public.sg_test_intake_read(text),public.sg_test_intake_resolve(text) to service_role;
commit;
