// Run only inside the disposable native QA cluster; no Stripe or hosted DB.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

export async function runBookingContract({o,a,b,race,check}) {
  const one = async (c,sql,args=[]) => (await c.query(sql,args)).rows[0];
  const tok = prefix => prefix + randomBytes(12).toString("hex");
  const err = (promise, message, code="P0001") =>
    assert.rejects(promise,e=>e.code===code && (message===null || e.message===message));
  // Minimal stand-in for Supabase Auth, not a copy of any actual accounts.
  await o.query("create schema auth; create table auth.users(id uuid primary key); create schema extensions");
  const base=await readFile(new URL("../../supabase/migrations/20261024215716_spa_initial_schema.sql", import.meta.url),"utf8");
  await o.query("begin;\n"+base+"\ncommit;");
  await o.query(await readFile(new URL("../../supabase/drafts/stripe_sandbox_booking_holds.sql",import.meta.url),"utf8"));
  const date = (await one(o,"select ((now() at time zone 'America/New_York')::date+2)::text as d")).d;
  const blocked = (await one(o,"select ((now() at time zone 'America/New_York')::date+3)::text as d")).d;
  const payload = {
    settings:{timezone:"America/New_York",open:"09:00",close:"19:00",days:[0,1,2,3,4,5,6],blockedDates:[blocked]},
    services:[
      {id:"single",title:{es:"Servicio sintético",en:"Synthetic service"},duration:60,price:100.50,sessions:1,active:true},
      {id:"package",title:{es:"Paquete",en:"Package"},duration:60,price:600,sessions:6,active:true},
      {id:"inactive",title:{es:"Inactivo",en:"Inactive"},duration:60,price:100,sessions:1,active:false}
    ]
  };
  await o.query("insert into public.site_content(key,payload) values('main',$1)",[payload]);
  check("REAL_BOOKING_SCHEMA_AND_CONTRACT");
  const request = (start=540,overrides={}) => ({request_id:randomUUID(),service_id:"single",date,start,
    customer:"Synthetic QA",phone:"0000000000",email:"qa@example.com",locale:"es",hash:randomBytes(32).toString("hex"),
    revision:1,...overrides});
  const hold = (c,r) => one(c,"select * from public.sg_test_create_booking_hold($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[
    r.request_id,r.service_id,r.date,r.start,r.customer,r.phone,r.email,r.locale,r.hash,r.revision]);
  const ap = h => one(o,"select status,price,\"start\",\"end\" from public.appointments where id=$1",[h.appointment_id]);
  const attempt = h => one(o,"select status,stripe_session_id,amount_cents from public.stripe_test_attempts where id=$1",[h.attempt_id]);
  const bind = async (c,h,session=tok("cs_test_"),expiry=h.checkout_expires_at) => {
    await one(c,"select id,status from public.sg_test_bind_booking_checkout($1,$2,$3,$4)",[h.order_id,h.attempt_id,session,expiry]);
    return {...h,session,event:tok("evt_"),pi:tok("pi_")};
  };
  const pay = async (c,h,overrides={}) => {
    const x={...h,...overrides};
    return (await one(c,"select public.sg_test_apply_checkout_paid($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result",
      [x.event,new Date(),x.order_id,x.attempt_id,"appointment",x.session,x.pi,x.amount??10050,"usd",false])).result;
  };
  const expire = async (c,h,overrides={}) => {
    const x={...h,...overrides};
    return (await one(c,"select public.sg_test_release_expired_booking($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result",
      [x.event,new Date(),x.order_id,x.attempt_id,x.session,x.amount??10050,"usd",x.status??"expired",x.payment_status??"unpaid",x.live??false])).result;
  };
  const count = async table => Number((await one(o,"select count(*) as n from public."+table)).n);
  const eventCount = async h => Number((await one(o,"select count(*) as n from public.stripe_test_events where order_id=$1",[h.order_id])).n);
  const guard = (h,status) => err(a.query("update public.appointments set status=$1 where id=$2",[status,h.appointment_id]),"TEST_BOOKING_PAYMENT_GUARD");

  // Server-derived immutable price and duration; same key only for exact same input.
  const r0=request(540), h0=await hold(a,r0);
  assert.equal((await ap(h0)).status,"pending");
  assert.equal((await ap(h0)).price,"100.50");
  assert.equal((await ap(h0)).end,600);
  assert.equal((await attempt(h0)).amount_cents,10050);
  assert.equal((await attempt(h0)).status,"creating");
  assert.equal((await hold(a,r0)).attempt_id,h0.attempt_id);
  await err(hold(a,{...r0,start:555}),"TEST_BOOKING_REQUEST_CONFLICT","22023");
  check("BOOKING_TRUSTED_PRICE_DURATION_IDEMPOTENCY");

  // Invalid catalog revisions, blocked days and ineligible services.
  for (const [overrides,message] of [
    [{revision:2},"TEST_BOOKING_CATALOG_CHANGED"],
    [{service_id:"package"},"TEST_BOOKING_SERVICE_UNAVAILABLE"],
    [{service_id:"inactive"},"TEST_BOOKING_SERVICE_UNAVAILABLE"],
    [{date:blocked},"TEST_BOOKING_SLOT_UNAVAILABLE"],
    [{start:480},"TEST_BOOKING_SLOT_UNAVAILABLE"],
    [{start:1110},"TEST_BOOKING_SLOT_UNAVAILABLE"]
  ]) await err(hold(a,request(900,overrides)),message);
  check("BOOKING_CATALOG_AND_SCHEDULE_GATES");

  // Existing manual appointments use the same no-overlap constraint.
  const manual=(await one(a,`insert into public.appointments(reference,customer,phone,service_id,service_name,price,date,"start","end",locale,requester_hash)
    values('QA-MANUAL','Synthetic QA','0000000','legacy','{}',10,$1,600,660,'en','legacy') returning id`,[date])).id;
  const tables=["appointments","stripe_test_booking_holds","stripe_test_orders","stripe_test_attempts"];
  const before=[];for(const table of tables)before.push(await count(table));
  await err(hold(a,request(615)),null,"23P01");
  const after=[];for(const table of tables)after.push(await count(table));
  assert.deepEqual(after,before);
  await a.query("update public.appointments set status='confirmed' where id=$1",[manual]);
  check("BOOKING_LEGACY_OVERLAP_AND_MANUAL_WORKFLOW");

  // Independent clients race for the same slot / same request.
  const r1=request(660),r2=request(675);
  const competing=await race(()=>hold(a,r1),()=>hold(b,r2));
  assert.equal(competing.error?.code,"23P01");
  assert.equal((await ap(competing.firstResult)).status,"pending");
  const r3=request(720);
  const duplicate=await race(()=>hold(a,r3),()=>hold(b,r3));
  assert.ifError(duplicate.error);
  assert.equal(duplicate.firstResult.attempt_id,duplicate.value.attempt_id);
  check("BOOKING_NATIVE_CONCURRENT_SLOT_AND_REQUEST");

  await guard(h0,"confirmed"); await guard(h0,"cancelled");
  await err(a.query("update public.appointments set price=1 where id=$1",[h0.appointment_id]),"TEST_BOOKING_PAYMENT_GUARD");
  await err(a.query("delete from public.appointments where id=$1",[h0.appointment_id]),"TEST_BOOKING_PAYMENT_GUARD");
  await err(bind(a,h0,tok("cs_test_"),new Date(h0.checkout_expires_at.getTime()+1000)),"TEST_BOOKING_BINDING_INVALID");
  const paid=await bind(a,h0);
  assert.equal((await attempt(paid)).status,"pending");
  await bind(a,h0,paid.session);
  await err(bind(a,h0),"TEST_BOOKING_BINDING_INVALID");
  await err(a.query("update public.stripe_test_attempts set status='expired' where id=$1",[paid.attempt_id]),"TEST_BOOKING_EXPIRATION_EVIDENCE_REQUIRED");
  await err(a.query("update public.stripe_test_attempts set status='paid',paid_at=now(),stripe_payment_intent_id=$1 where id=$2",[paid.pi,paid.attempt_id]),"TEST_BOOKING_PAYMENT_EVIDENCE_REQUIRED");
  check("BOOKING_BINDING_AND_MANUAL_BYPASS_GUARDS");

  // Event/ledger/appointment in exactly the same transaction. Observer sees
  // no partial confirmation while an applied event is still uncommitted.
  const rPay=await race(async()=>{
    const result=await pay(a,paid);
    assert.equal((await ap(paid)).status,"pending");
    assert.equal((await attempt(paid)).status,"pending");
    assert.equal(await eventCount(paid),0);
    return result;
  },()=>pay(b,paid));
  assert.equal(rPay.firstResult,"applied"); assert.equal(rPay.value,"duplicate");
  assert.equal((await ap(paid)).status,"confirmed");
  assert.equal((await attempt(paid)).status,"paid");
  assert.equal(await eventCount(paid),1);
  await guard(paid,"cancelled");
  await a.query("update public.appointments set status='completed' where id=$1",[paid.appointment_id]);
  check("BOOKING_PAID_EVENT_ATOMIC_CONFIRMATION_AND_DUPLICATE");

  // A failed payment keeps the slot. Expiration only when verified + correlated.
  const pending=await bind(a,competing.firstResult);
  await a.query("update public.stripe_test_attempts set status='failed' where id=$1",[pending.attempt_id]);
  await err(hold(a,r2),null,"23P01");
  for(const overrides of [{status:"open"},{payment_status:"paid"},{live:true}]) {
    await err(expire(a,pending,overrides),"INVALID_TEST_BOOKING_EXPIRATION","22023");
  }
  await err(expire(a,pending,{session:tok("cs_test_")}),"TEST_BOOKING_EXPIRATION_MISMATCH");
  await err(expire(a,pending,{amount:10000}),"TEST_BOOKING_EXPIRATION_MISMATCH");
  assert.equal((await ap(pending)).status,"pending");
  const expiration=await race(()=>expire(a,pending),()=>expire(b,pending));
  assert.equal(expiration.firstResult,"applied"); assert.equal(expiration.value,"duplicate");
  assert.equal((await ap(pending)).status,"cancelled");
  assert.equal((await attempt(pending)).status,"expired");
  assert.equal(await eventCount(pending),1);
  assert.equal(await expire(a,pending,{event:tok("evt_")}),"duplicate");
  assert.equal(Number((await one(o,"select count(*) as n from public.stripe_test_events where order_id=$1 and outcome='applied'",[pending.order_id])).n),1);
  await err(one(a,"select id from public.sg_test_claim_checkout($1)",[pending.order_id]),"TEST_BOOKING_HOLD_TERMINAL");
  const newHold=await hold(a,request(660));
  assert.equal((await ap(newHold)).status,"pending");
  check("BOOKING_VERIFIED_EXPIRATION_AND_SLOT_REUSE");

  // Paid vs expired races in both directions. Expiry cannot undo payment.
  const payFirst=await bind(a,duplicate.firstResult);
  const expireID=tok("evt_");
  const win=await race(()=>pay(a,payFirst),()=>expire(b,payFirst,{event:expireID}));
  assert.equal(win.firstResult,"applied");
  assert.equal(win.error?.message,"TEST_BOOKING_EXPIRATION_REVIEW");
  assert.equal((await ap(payFirst)).status,"confirmed");
  const expiryFirst=await bind(a,await hold(a,request(780)));
  const lost=await race(()=>expire(a,expiryFirst),()=>pay(b,expiryFirst,{event:tok("evt_")}));
  assert.equal(lost.firstResult,"applied"); assert.equal(lost.value,"review");
  assert.equal((await ap(expiryFirst)).status,"cancelled");
  assert.equal((await attempt(expiryFirst)).status,"expired");
  check("BOOKING_PAYMENT_EXPIRATION_RACE_BOTH_ORDERS");

  // Unbound attempts must remain blocked even when caller claims expiry.
  const unbound=await hold(a,request(840));
  await err(expire(a,{...unbound,session:tok("cs_test_"),event:tok("evt_")}),"TEST_BOOKING_EXPIRATION_MISMATCH");
  await guard(unbound,"cancelled");
  await err(pay(a,{...unbound,session:tok("cs_test_"),event:tok("evt_"),pi:tok("pi_")}),"TEST_CHECKOUT_NOT_READY");
  assert.equal(await eventCount(unbound),0);
  assert.equal((await ap(unbound)).status,"pending");
  check("BOOKING_UNBOUND_FAIL_CLOSED");

  // The old price is immutable when catalog changes; new requests get the new price.
  const changed={...payload,services:payload.services.map(x=>x.id==="single"?{...x,price:120}:x)};
  await o.query("update public.site_content set payload=$1,revision=2 where key='main'",[changed]);
  assert.equal((await ap(unbound)).price,"100.50");
  const newPrice=await hold(a,request(900,{revision:2}));
  assert.equal((await ap(newPrice)).price,"120.00");
  assert.equal((await attempt(newPrice)).amount_cents,12000);
  check("BOOKING_IMMUTABLE_PRICE_SNAPSHOT");

  // A rolled-back payment must not leave a confirmed appointment or receipt.
  const recovering=await bind(a,await hold(a,request(960,{revision:2})));
  const rr=await race(async()=>{
    const result=await pay(a,recovering,{amount:12000});
    assert.equal((await ap(recovering)).status,"pending");
    assert.equal(await eventCount(recovering),0);
    return result;
  },()=>pay(b,recovering,{amount:12000}),"rollback");
  assert.equal(rr.firstResult,"applied"); assert.equal(rr.value,"applied");
  assert.equal((await ap(recovering)).status,"confirmed");
  assert.equal(await eventCount(recovering),1);
  check("BOOKING_ROLLBACK_AND_CONCURRENT_RETRY");

  // Rate limit serializes concurrent new requests for the same trusted hash.
  const rateDate=(await one(o,"select ((now() at time zone 'America/New_York')::date+4)::text as d")).d;
  const hash=randomBytes(32).toString("hex");
  for(let i=0;i<5;i++) await hold(a,request(540+i*60,{revision:2,date:rateDate,hash}));
  const limit=await race(()=>hold(a,request(840,{revision:2,date:rateDate,hash})),
    ()=>hold(b,request(900,{revision:2,date:rateDate,hash})));
  assert.equal(limit.error?.message,"TEST_BOOKING_RATE_LIMIT");
  assert.equal(Number((await one(o,"select count(*) as n from public.appointments where requester_hash=$1",[hash])).n),6);
  check("BOOKING_CONCURRENT_RATE_LIMIT");

  await o.query("set role anon");
  try {
    await err(o.query("select * from public.stripe_test_booking_holds"),null,"42501");
    await err(hold(o,request(960,{revision:2})),null,"42501");
    await err(expire(o,paid),null,"42501");
    await err(bind(o,h0,paid.session),null,"42501");
  } finally { await o.query("reset role"); }
  check("BOOKING_PUBLIC_ROLE_DENIED");
}
