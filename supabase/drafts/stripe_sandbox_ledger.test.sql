-- Execute only after the DRAFT schema in an isolated PostgreSQL test DB.
-- All test rows roll back. No calls to Stripe.
begin;
-- Execute the original suite as the actual backend role, not as the schema owner.
set local role service_role;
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
  -- Validate the order's immutable price/currency on a fresh fixture.
  insert into public.stripe_test_orders(kind,title,amount_cents)
    values('gift','Synthetic gift',2500) returning id into fixture;
  rejected := false;
  begin
    insert into public.stripe_test_attempts(order_id,amount_cents) values(fixture,2499);
  exception when foreign_key_violation then rejected := true;
  end;
  if not rejected then raise exception 'Altered order amount accepted'; end if;
  rejected := false;
  begin
    insert into public.stripe_test_attempts(order_id,amount_cents,currency) values(fixture,2500,'eur');
  exception when foreign_key_violation then rejected := true;
  end;
  if not rejected then raise exception 'Altered order currency accepted'; end if;
  a := public.sg_test_claim_checkout(fixture);
  update public.stripe_test_attempts set status='paid',
    stripe_session_id='cs_test_paid_fixture',
    stripe_payment_intent_id='pi_paid_fixture',paid_at=now() where id=a.id;
  b := public.sg_test_claim_checkout(fixture);
  if a.id <> b.id or b.status <> 'paid' then raise exception 'Paid order allowed a new attempt'; end if;
  rejected := false;
  begin
    insert into public.stripe_test_attempts(order_id,amount_cents) values(fixture,2500);
  exception when unique_violation then rejected := true;
  end;
  if not rejected then raise exception 'Second attempt after payment accepted'; end if;
  rejected := false;
  begin
    update public.stripe_test_attempts set status='refunded',refunded_cents=500 where id=a.id;
  exception when check_violation then rejected := true;
  end;
  if not rejected then raise exception 'Incomplete refund marked fully refunded'; end if;
  update public.stripe_test_attempts set status='partially_refunded',refunded_cents=500 where id=a.id;
  update public.stripe_test_attempts set status='refunded',refunded_cents=2500 where id=a.id;
  b := public.sg_test_claim_checkout(fixture);
  if a.id <> b.id or b.status <> 'refunded' then raise exception 'Refunded order allowed a new attempt'; end if;
  rejected := false;
  begin
    perform public.sg_test_claim_checkout(gen_random_uuid());
  exception when no_data_found then rejected := true;
  end;
  if not rejected then raise exception 'Missing order accepted'; end if;
  raise notice 'Stripe sandbox ledger contract PASS';
end $$;
-- Exercise the public roles directly (not only catalog privilege metadata).
reset role;
set local role anon;
do $$
begin
  begin
    perform id from public.stripe_test_orders;
    raise exception 'anon can read test orders';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.sg_test_claim_checkout(gen_random_uuid());
    raise exception 'anon can claim checkout';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
set local role authenticated;
do $$
begin
  begin
    insert into public.stripe_test_events(event_id,event_type,provider_created_at,outcome)
      values('evt_public_fake','checkout.session.completed',now(),'applied');
    raise exception 'authenticated can insert event';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.sg_test_claim_checkout(gen_random_uuid());
    raise exception 'authenticated can claim checkout';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
rollback;
