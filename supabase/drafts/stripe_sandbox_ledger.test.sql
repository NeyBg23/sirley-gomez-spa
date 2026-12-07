-- Execute only after the DRAFT schema in an isolated PostgreSQL test DB.
-- All test rows roll back. No calls to Stripe.
begin;
do $$
declare
  fixture uuid;
  a public.stripe_test_attempts;
  b public.stripe_test_attempts;
  rejected boolean;
begin
  if has_table_privilege('anon','public.stripe_test_attempts','SELECT') or
     has_table_privilege('authenticated','public.stripe_test_attempts','INSERT') or
     has_function_privilege('anon','public.sg_test_claim_checkout(uuid)','EXECUTE') or
     has_function_privilege('authenticated','public.sg_test_claim_checkout(uuid)','EXECUTE') then
    raise exception 'Unexpected client privilege';
  end if;
  insert into public.stripe_test_orders(kind,title,amount_cents)
    values('appointment','Synthetic appointment',5000) returning id into fixture;
  a := public.sg_test_claim_checkout(fixture);
  b := public.sg_test_claim_checkout(fixture);
  if a.id <> b.id or a.amount_cents <> 5000 or a.currency <> 'usd' then raise exception 'Claim not stable'; end if;
  rejected := false;
  begin
    insert into public.stripe_test_attempts(order_id,amount_cents) values(fixture,5000);
  exception when unique_violation then rejected := true;
  end;
  if not rejected then raise exception 'Duplicate active attempt accepted'; end if;
  rejected := false;
  begin
    update public.stripe_test_attempts set stripe_session_id='cs_live_fake' where id=a.id;
  exception when check_violation then rejected := true;
  end;
  if not rejected then raise exception 'Live session accepted'; end if;
  rejected := false;
  begin
    update public.stripe_test_attempts set status='paid' where id=a.id;
  exception when check_violation then rejected := true;
  end;
  if not rejected then raise exception 'Paid state without evidence accepted'; end if;
  update public.stripe_test_attempts set stripe_session_id='cs_test_fake', status='expired' where id=a.id;
  b := public.sg_test_claim_checkout(fixture);
  if a.id = b.id then raise exception 'Expired attempt cannot be replaced'; end if;
  insert into public.stripe_test_events(event_id,event_type,attempt_id,provider_created_at,outcome)
    values('evt_test_fake','checkout.session.expired',a.id,now(),'applied');
  rejected := false;
  begin
    insert into public.stripe_test_events(event_id,event_type,attempt_id,provider_created_at,outcome)
      values('evt_test_fake','checkout.session.expired',a.id,now(),'applied');
  exception when unique_violation then rejected := true;
  end;
  if not rejected then raise exception 'Duplicate event accepted'; end if;
  raise notice 'Stripe sandbox ledger contract PASS';
end $$;
rollback;
