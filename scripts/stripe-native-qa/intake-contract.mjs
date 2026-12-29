// Native SQL, shared preview services, existing fake Stripe adapter.
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createIntakeService,parseIntake} from "../../supabase/functions/spa-api/stripe-intake.ts";
import {createApprovalService,capabilityHash,intakeCapabilityHash} from "../../supabase/functions/spa-api/stripe-approval.ts";
import {intakePreviewAllowed,intakePreviewRoute} from "../../lib/stripe-preview-config.ts";
export async function runIntakeContract({o,a,b,race,check,service,sessions,makeEvent,deliver,posts}){
  const one=async(c,sql,args=[])=>(await c.query(sql,args)).rows[0];
  await o.query(await readFile(new URL("../../supabase/drafts/stripe_sandbox_public_intake.sql",import.meta.url),"utf8"));
  await o.query("update public.site_content set revision=3,payload=jsonb_set(payload,'{services}',payload->'services'||jsonb_build_array($1::jsonb)) where key='main'",
    [{id:"qa-single",title:{es:"Synthetic intake QA",en:"Synthetic intake QA"},duration:60,price:1,sessions:1,active:true}]);
  const actor=randomUUID();
  await o.query("insert into auth.users(id) values($1)",[actor]);
  await o.query("insert into public.admins(user_id,email) values($1,'qa@example.com')",[actor]);
  const keys={sg_test_intake_submit:["p_id","p_payload","p_hash"],sg_test_intake_read:["p_hash"],sg_test_intake_resolve:["p_hash"],
    sg_test_approval_submit:["p_actor","p_id","p_payload"],sg_test_approval_list:["p_actor"],sg_test_approval_begin:["p_actor","p_id"],
    sg_test_approval_finish:["p_actor","p_id","p_success"],sg_test_approval_reject:["p_actor","p_id"],sg_test_approval_issue:["p_actor","p_id","p_hash"],sg_test_approval_resolve:["p_hash"]};
  const rpcFor=c=>async(name,args)=>{
    assert.ok(keys[name]);const value=(await one(c,"select public."+name+"("+keys[name].map((_,i)=>"$"+(i+1)).join(",")+") as value",keys[name].map(k=>args[k]))).value;
    return value instanceof Date?value.toISOString():value;
  };
  const intake=createIntakeService(rpcFor(a),service),second=createIntakeService(rpcFor(b),service),approval=createApprovalService(rpcFor(a),service,true),
    disabled=createApprovalService(rpcFor(a),service,false);
  // Use a clean, unblocked date within the intentionally short QA horizon.
  const date=(await one(o,"select ((now() at time zone 'America/New_York')::date+5)::text as d")).d;
  const secret=()=>randomBytes(32).toString("hex");
  const req=(time="09:00",patch={})=>({requestId:randomUUID(),token:secret(),serviceId:"qa-single",date,time,locale:"es",revision:3,company:"",...patch});
  const row=id=>one(o,"select created_by,intake_hash,payload,state from public.stripe_test_approval_requests where request_id=$1",[id]);
  const env={STRIPE_SANDBOX_PREVIEW_ENABLED:"true",STRIPE_SANDBOX_MANUAL_ENABLED:"true",STRIPE_SANDBOX_INTAKE_ENABLED:"true",NEXT_PUBLIC_SITE_URL:"https://preview.example.com",NEXT_PUBLIC_SUPABASE_URL:"https://db.example.com",STRIPE_SANDBOX_PREVIEW_DB_URL:"https://db.example.com"};
  assert.equal(intakePreviewAllowed("preview.example.com",k=>env[k]),true);
  assert.equal(intakePreviewAllowed("preview.example.com",k=>k==="STRIPE_SANDBOX_INTAKE_ENABLED"?undefined:env[k]),false);
  assert.equal(intakePreviewAllowed("wrong.example.com",k=>env[k]),false);
  assert.equal(intakePreviewRoute("sandbox/intake/approve"),null);
  assert.equal(intakePreviewRoute("sandbox/intake/request"),"request");
  check("INTAKE_EXPLICIT_HOST_AND_ROUTE_GATES");

  const r=req(),before=posts();
  assert.equal(parseIntake({...r,amountCents:1}),null);assert.equal(parseIntake({...r,company:"bot"}),null);
  assert.equal(parseIntake({...r,customer:"Real identity"}),null);
  await assert.rejects(intake.submit({...r,revision:2}),e=>e.message==="TEST_BOOKING_CATALOG_CHANGED");
  await assert.rejects(intake.submit({...r,time:"08:00"}),e=>e.message==="TEST_BOOKING_SLOT_UNAVAILABLE");
  assert.equal(await row(r.requestId),undefined);
  check("INTAKE_SYNTHETIC_IDENTITY_CATALOG_AND_SLOT_GUARDS");

  const replay=await race(()=>intake.submit(r),()=>second.submit(r));
  assert.ifError(replay.error);assert.deepEqual(replay.firstResult,{state:"received"});assert.deepEqual(replay.value,{state:"received"});
  assert.equal((await row(r.requestId)).created_by,null);
  assert.equal((await row(r.requestId)).intake_hash,await intakeCapabilityHash(r.token));
  assert.notEqual(await capabilityHash(r.token),await intakeCapabilityHash(r.token));
  const projection=await intake.status(r.token);
  assert.deepEqual(projection,{state:"requested",date,start:540,locale:"es"});
  assert.equal(await intake.status(secret()),null);
  assert.equal(await approval.access(r.token,true),null);assert.equal(posts(),before);
  assert.equal((await one(o,"select count(*)::int as n from public.stripe_test_booking_holds where request_id=$1",[r.requestId])).n,0);
  check("INTAKE_CONCURRENT_REPLAY_PRIVATE_HASH_NO_HOLD_OR_CHECKOUT");

  await assert.rejects(intake.submit({...r,time:"09:15"}),e=>e.message==="TEST_BOOKING_REQUEST_CONFLICT");
  await assert.rejects(intake.submit({...r,requestId:randomUUID()}),e=>e.message==="TEST_BOOKING_REQUEST_CONFLICT");
  await assert.rejects(intake.submit({...r,token:secret()}),e=>e.message==="TEST_BOOKING_REQUEST_CONFLICT");
  await assert.rejects(approval.submit(actor,(await row(r.requestId)).payload),e=>e.message==="TEST_BOOKING_REQUEST_CONFLICT");
  assert.equal((await approval.list(actor)).find(x=>x.requestId===r.requestId).source,"customer");
  check("INTAKE_REPLAY_CONFLICT_AND_ADMIN_SOURCE_BOUNDARY");

  await assert.rejects(approval.approve(randomUUID(),r.requestId),e=>e.message==="TEST_APPROVAL_UNAUTHORIZED");
  assert.equal((await approval.approve(actor,r.requestId)).state,"approved");
  assert.equal(posts(),before+1);assert.equal((await intake.status(r.token)).state,"approved");
  assert.equal(await disabled.access(r.token,true),null);
  const checkout=await approval.access(r.token,true);assert.equal(checkout.amountCents,100);assert.ok(checkout.checkoutUrl);
  assert.equal((await approval.access(r.token,true)).checkoutUrl,checkout.checkoutUrl);assert.equal(posts(),before+1);
  check("INTAKE_AUTHORIZED_APPROVAL_REUSES_ONE_CHECKOUT");

  const s=[...sessions.values()].find(x=>checkout.checkoutUrl.includes(x.id));assert.ok(s);
  const paid={...s,status:"complete",payment_status:"paid",payment_intent:"pi_"+secret(),url:null};
  sessions.set(s.id,paid);const event=makeEvent(paid,"checkout.session.completed");
  assert.equal((await deliver(event)).status,200);assert.equal((await (await deliver(event)).json()).outcome,"duplicate");
  assert.equal((await intake.status(r.token)).state,"confirmed");assert.equal((await approval.access(r.token,true)).checkoutUrl,undefined);
  assert.equal(posts(),before+1);
  check("INTAKE_TRACKER_PAID_ONLY_AFTER_VERIFIED_WEBHOOK");

  const declined=req("10:00");await intake.submit(declined);await approval.reject(actor,declined.requestId);
  assert.equal((await intake.status(declined.token)).state,"rejected");assert.equal(await approval.access(declined.token,true),null);
  assert.equal(posts(),before+1);
  await o.query("update public.stripe_test_approval_requests set intake_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[r.requestId]);
  assert.equal(await intake.status(r.token),null);assert.equal(await approval.access(r.token,true),null);
  check("INTAKE_REJECTION_AND_TRACKER_EXPIRY");

  // The shared fixed limit includes rejected/expired trackers; retries are free.
  const additional=[req("11:00"),req("11:15"),req("11:30"),req("11:45")];
  for(const input of additional)await intake.submit(input);
  assert.deepEqual(await intake.submit(additional[0]),{state:"received"});
  await assert.rejects(intake.submit(req("12:00")),e=>e.message==="TEST_BOOKING_RATE_LIMIT");
  check("INTAKE_GLOBAL_RATE_LIMIT_AND_REPLAY_EXCEPTION");
  for(const role of ["anon","authenticated"]){
    await o.query("set role "+role);
    try{
      await assert.rejects(o.query("select public.sg_test_intake_read($1)",[await intakeCapabilityHash(declined.token)]),e=>e.code==="42501");
      await assert.rejects(o.query("select public.sg_test_intake_resolve($1)",[await intakeCapabilityHash(declined.token)]),e=>e.code==="42501");
      await assert.rejects(o.query("select public.sg_test_intake_submit($1,$2,$3)",[r.requestId,{},secret()]),e=>e.code==="42501");
    }finally{await o.query("reset role");}
  }
  check("INTAKE_DIRECT_PUBLIC_RPC_DENIAL");
}
