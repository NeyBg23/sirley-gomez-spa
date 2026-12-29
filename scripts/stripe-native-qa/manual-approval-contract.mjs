// Native PostgreSQL + synthetic Stripe transport, after the existing booking contract.
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createApprovalService,capabilityHash} from "../../supabase/functions/spa-api/stripe-approval.ts";
import {manualPreviewAllowed,manualPreviewRoute} from "../../lib/stripe-preview-config.ts";
export async function runManualApprovalContract({o,a,b,race,check,service,sessions,makeEvent,deliver,posts,loseResponse}){
  const one=async(c,sql,args=[])=>(await c.query(sql,args)).rows[0];
  await o.query(await readFile(new URL("../../supabase/drafts/stripe_sandbox_manual_approvals.sql",import.meta.url),"utf8"));
  await o.query(await readFile(new URL("../../supabase/drafts/stripe_sandbox_notification_outbox.sql",import.meta.url),"utf8"));
  const actor=randomUUID(),other=randomUUID();
  await o.query("insert into auth.users(id) values($1),($2)",[actor,other]);
  await o.query("insert into public.admins(user_id,email) values($1,'qa@example.com')",[actor]);
  const signature={
    sg_test_approval_submit:["p_actor","p_id","p_payload"],sg_test_approval_list:["p_actor"],
    sg_test_approval_begin:["p_actor","p_id"],sg_test_approval_finish:["p_actor","p_id","p_success"],
    sg_test_approval_reject:["p_actor","p_id"],sg_test_approval_issue:["p_actor","p_id","p_hash"],sg_test_approval_resolve:["p_hash"]
  };
  const rpcFor=c=>async(name,args)=>{
    const keys=signature[name];assert.ok(keys);
    const value=(await one(c,"select public."+name+"("+keys.map((_,i)=>"$"+(i+1)).join(",")+") as value",keys.map(k=>args[k]))).value;
    return value instanceof Date?value.toISOString():value;
  };
  const rpc=rpcFor(a),second=rpcFor(b),manual=createApprovalService(rpc,service);
  const date=(await one(o,"select ((now() at time zone 'America/New_York')::date+12)::text as d")).d;
  const req=(start=540,patch={})=>({requestId:randomUUID(),serviceId:"single",date,start,customer:"Cliente prueba",phone:"0000000000",email:"qa@example.com",
    locale:"es",requesterHash:randomBytes(32).toString("hex"),revision:2,...patch});
  const secret=()=>randomBytes(32).toString("hex");
  const row=id=>one(o,"select state,link_hash,link_expires_at from public.stripe_test_approval_requests where request_id=$1",[id]);
  const countHold=async id=>(await one(o,"select count(*)::int as n from public.stripe_test_booking_holds where request_id=$1",[id])).n;
  const err=(p,msg)=>assert.rejects(p,e=>e.message===msg);
  const notices=async id=>(await o.query("select kind||':'||audience as label from public.stripe_test_notification_outbox where request_id=$1 order by label",[id])).rows.map(x=>x.label);
  const inbox=async who=>(await one(a,"select public.sg_test_notification_list($1) as value",[who])).value;
  const expectedReceived=["request_received:operator"];
  const rolled=req(540);
  await a.query("begin");
  try {
    await manual.submit(actor,rolled);
    assert.equal((await one(a,"select count(*)::int as n from public.stripe_test_notification_outbox where request_id=$1",[rolled.requestId])).n,1);
    assert.deepEqual(await notices(rolled.requestId),[]);
  } finally {await a.query("rollback");}
  assert.deepEqual(await notices(rolled.requestId),[]);
  assert.equal(await row(rolled.requestId),undefined);
  check("NOTIFICATION_ATOMIC_REQUEST_ROLLBACK");
  const env={STRIPE_SANDBOX_PREVIEW_ENABLED:"true",STRIPE_SANDBOX_MANUAL_ENABLED:"true",NEXT_PUBLIC_SITE_URL:"https://preview.example.com",NEXT_PUBLIC_SUPABASE_URL:"https://db.example.com",STRIPE_SANDBOX_PREVIEW_DB_URL:"https://db.example.com"};
  assert.equal(manualPreviewAllowed("preview.example.com",k=>env[k]),true);
  assert.equal(manualPreviewAllowed("preview.example.com",k=>({...env,STRIPE_SANDBOX_MANUAL_ENABLED:"false"})[k]),false);
  assert.equal(manualPreviewAllowed("wrong.example.com",k=>env[k]),false);
  assert.equal(manualPreviewRoute("sandbox/manual/approve"),"admin");
  assert.equal(manualPreviewRoute("sandbox/manual/access/pay"),"capability");
  assert.equal(manualPreviewRoute("sandbox/manual/access/unknown"),null);
  check("MANUAL_PREVIEW_FLAGS_AND_ROUTE_ALLOWLIST");
  const r=req(),before=posts();
  await err(manual.submit(other,r),"TEST_APPROVAL_UNAUTHORIZED");
  assert.equal((await manual.submit(actor,r)).state,"requested");
  assert.equal((await manual.submit(actor,r)).state,"requested");
  await err(manual.submit(actor,{...r,start:555}),"TEST_BOOKING_REQUEST_CONFLICT");
  await err(manual.issue(actor,r.requestId),"TEST_APPROVAL_LINK_UNAVAILABLE");
  assert.equal(await manual.access(secret(),true),null);
  assert.equal(await manual.access(r.requestId,true),null);
  assert.equal(await countHold(r.requestId),0);assert.equal(posts(),before);
  check("MANUAL_REQUEST_NO_HOLD_NO_STRIPE_PREAPPROVAL");
  assert.deepEqual(await notices(r.requestId),expectedReceived);
  await err(inbox(other),"TEST_APPROVAL_UNAUTHORIZED");
  check("NOTIFICATION_REQUEST_REPLAY_AND_OPERATOR_AUTH");
  await err(manual.approve(other,r.requestId),"TEST_APPROVAL_UNAUTHORIZED");
  assert.equal((await manual.approve(actor,r.requestId)).state,"approved");
  assert.equal(posts(),before+1);
  assert.equal(await countHold(r.requestId),1);
  await err(manual.approve(actor,r.requestId),"TEST_APPROVAL_NOT_PENDING");
  check("MANUAL_AUTHORIZED_APPROVAL_ONLY_ONE_CHECKOUT");
  assert.deepEqual(await notices(r.requestId),expectedReceived);
  check("NOTIFICATION_NO_LINK_BEFORE_ISSUANCE");
  const l1=await manual.issue(actor,r.requestId),l2=await manual.issue(actor,r.requestId);
  assert.notEqual(l1.token,l2.token);assert.equal(l1.expiresAt,l2.expiresAt);
  assert.equal((await row(r.requestId)).link_hash,await capabilityHash(l2.token));
  assert.equal(await manual.access(l1.token,true),null);
  assert.equal(await manual.access(secret(),true),null);
  assert.deepEqual(Object.keys(await manual.access(l2.token)).sort(),["amountCents","expiresAt","reference","state"]);
  const checkout=await manual.access(l2.token,true);
  assert.equal(checkout.amountCents,12000);assert.ok(checkout.checkoutUrl);
  assert.equal((await manual.access(l2.token,true)).checkoutUrl,checkout.checkoutUrl);assert.equal(posts(),before+1);
  assert.ok((await manual.list(actor)).every(x=>!("link_hash" in x)&&!("payload" in x)&&!("requesterHash" in x)));
  check("MANUAL_CAPABILITY_HASH_ROTATION_PRIVACY_AND_CHECKOUT_REUSE");
  assert.deepEqual(await notices(r.requestId),["payment_link_ready:customer",...expectedReceived]);
  const prepay=await inbox(actor);
  assert.equal(prepay.length,2);
  assert.ok(prepay.every(x=>Object.keys(x).sort().join(",")==="amountCents,audience,createdAt,date,id,kind,locale,start"));
  assert.ok(!JSON.stringify(prepay).includes(l2.token));
  assert.equal(prepay.find(x=>x.kind==="payment_link_ready").amountCents,12000);
  check("NOTIFICATION_LINK_ROTATION_DEDUP_AND_MINIMAL_PROJECTION");
  const snap=await service.getStatus(r.requestId);
  const bound=[...sessions.values()].find(s=>checkout.checkoutUrl.includes(s.id));assert.ok(bound);
  const complete={...bound,status:"complete",payment_status:"paid",payment_intent:"pi_"+secret(),url:null};
  sessions.set(bound.id,complete);
  const e=makeEvent(complete,"checkout.session.completed");
  assert.equal((await deliver(e)).status,200);assert.equal((await (await deliver(e)).json()).outcome,"duplicate");
  assert.equal((await manual.access(l2.token)).state,"confirmed");
  const ap=(await one(o,"select appointment_id from public.stripe_test_booking_holds where request_id=$1",[r.requestId])).appointment_id;
  const map=(await one(a,"select public.sg_test_admin_booking_states($1,$2::uuid[]) as value",[actor,[ap]])).value;
  assert.deepEqual(map,{[ap]:"paid"});
  assert.equal((await manual.access(l2.token,true)).checkoutUrl,undefined);assert.equal(posts(),before+1);
  await err(manual.issue(actor,r.requestId),"TEST_APPROVAL_LINK_UNAVAILABLE");
  assert.equal((await manual.access(l2.token)).reference,snap.reference);
  check("MANUAL_CAPABILITY_VERIFIED_PAID_AND_DUPLICATE");
  assert.equal((await deliver(makeEvent(complete,"checkout.session.completed"))).status,200);
  assert.deepEqual(await notices(r.requestId),["payment_confirmed:customer","payment_confirmed:operator","payment_link_ready:customer",...expectedReceived]);
  check("NOTIFICATION_PAID_BOTH_AUDIENCES_NO_DUPLICATES");

  const reject=req(600);
  await manual.submit(actor,reject);assert.equal(await manual.reject(actor,reject.requestId),"rejected");
  await err(manual.approve(actor,reject.requestId),"TEST_APPROVAL_NOT_PENDING");
  await err(manual.issue(actor,reject.requestId),"TEST_APPROVAL_LINK_UNAVAILABLE");
  assert.equal(await countHold(reject.requestId),0);
  const conflict=req(555);await manual.submit(actor,conflict);
  await assert.rejects(manual.approve(actor,conflict.requestId),e=>e.code==="23P01");
  assert.equal((await row(conflict.requestId)).state,"requested");assert.equal(await countHold(conflict.requestId),0);
  check("MANUAL_REJECTION_AND_OVERLAP_AT_APPROVAL");
  assert.deepEqual(await notices(reject.requestId),["request_received:operator","request_rejected:customer"]);
  assert.deepEqual(await notices(conflict.requestId),expectedReceived);
  check("NOTIFICATION_REJECTION_AND_FAILED_APPROVAL");

  const rr=req(660);await manual.submit(actor,rr);
  const raced=await race(()=>rpc("sg_test_approval_begin",{p_actor:actor,p_id:rr.requestId}),
    ()=>second("sg_test_approval_begin",{p_actor:actor,p_id:rr.requestId}));
  assert.equal(raced.error?.message,"TEST_APPROVAL_NOT_PENDING");
  assert.equal(await countHold(rr.requestId),1);
  assert.equal((await row(rr.requestId)).state,"approving");
  await err(manual.issue(actor,rr.requestId),"TEST_APPROVAL_LINK_UNAVAILABLE");
  assert.equal(await rpc("sg_test_approval_finish",{p_actor:actor,p_id:rr.requestId,p_success:true}),"review");
  check("MANUAL_CONCURRENT_CLAIM_AND_NO_UNBOUND_APPROVAL");

  const ambiguous=req(720);await manual.submit(actor,ambiguous);loseResponse();
  assert.equal((await manual.approve(actor,ambiguous.requestId)).state,"review");
  await err(manual.issue(actor,ambiguous.requestId),"TEST_APPROVAL_LINK_UNAVAILABLE");
  await err(manual.approve(actor,ambiguous.requestId),"TEST_APPROVAL_NOT_PENDING");
  assert.equal(await countHold(ambiguous.requestId),1);
  check("MANUAL_AMBIGUOUS_PROVIDER_FAILURE_FAIL_CLOSED");
  assert.deepEqual(await notices(ambiguous.requestId),["approval_review:operator",...expectedReceived]);
  check("NOTIFICATION_AMBIGUITY_OPERATOR_ONLY");

  const late=req(780);await manual.submit(actor,late);assert.equal((await manual.approve(actor,late.requestId)).state,"approved");
  const l3=await manual.issue(actor,late.requestId);
  await o.query("update public.stripe_test_approval_requests set link_expires_at=clock_timestamp()-interval '1 second' where request_id=$1",[late.requestId]);
  assert.equal(await manual.access(l3.token),null);assert.equal(await manual.access(l3.token,true),null);
  // Local expiry only revokes access; cannot release the actual booked slot.
  assert.equal((await service.getStatus(late.requestId)).state,"waiting");
  assert.equal(await countHold(late.requestId),1);
  assert.deepEqual(await notices(late.requestId),["payment_link_ready:customer",...expectedReceived]);
  const l4=await manual.issue(actor,late.requestId);
  const c4=await manual.access(l4.token,true),s4=[...sessions.values()].find(x=>c4.checkoutUrl.includes(x.id));
  const expired={...s4,status:"expired",payment_status:"unpaid",url:null};
  sessions.set(s4.id,expired);assert.equal((await deliver(makeEvent(expired,"checkout.session.expired"))).status,200);
  assert.equal((await manual.access(l4.token)).state,"expired");
  await err(manual.issue(actor,late.requestId),"TEST_APPROVAL_LINK_UNAVAILABLE");
  check("MANUAL_LINK_TIMEOUT_AND_VERIFIED_EXPIRY");
  assert.equal((await deliver(makeEvent(expired,"checkout.session.expired"))).status,200);
  assert.deepEqual(await notices(late.requestId),["payment_expired:customer","payment_expired:operator","payment_link_ready:customer",...expectedReceived]);
  check("NOTIFICATION_VERIFIED_EXPIRY_NOT_LOCAL_TIMER");

  const concurrent=req(900);
  const submitArgs={p_actor:actor,p_id:concurrent.requestId,p_payload:concurrent};
  const same=await race(()=>rpc("sg_test_approval_submit",submitArgs),()=>second("sg_test_approval_submit",submitArgs));
  assert.ifError(same.error);assert.equal(same.firstResult.state,"requested");assert.equal(same.value.state,"requested");
  assert.deepEqual(await notices(concurrent.requestId),expectedReceived);
  check("NOTIFICATION_CONCURRENT_SAME_REQUEST_ONCE");

  // A removed admin cannot keep approving/issuing with a stale identity.
  await o.query("delete from public.admins where user_id=$1",[actor]);
  await err(manual.list(actor),"TEST_APPROVAL_UNAUTHORIZED");
  await err(inbox(actor),"TEST_APPROVAL_UNAUTHORIZED");
  for(const role of ["anon","authenticated"]){
    await o.query("set role "+role);
    try{
      await assert.rejects(o.query("select * from public.stripe_test_approval_requests"),e=>e.code==="42501");
      await assert.rejects(o.query("select * from public.stripe_test_notification_outbox"),e=>e.code==="42501");
      await assert.rejects(o.query("select public.sg_test_notification_list($1)",[actor]),e=>e.code==="42501");
      await assert.rejects(o.query("select public.sg_test_approval_resolve($1)",[await capabilityHash(l2.token)]),e=>e.code==="42501");
    }finally{await o.query("reset role");}
  }
  check("MANUAL_PUBLIC_ROLES_DENIED_AND_ADMIN_REVOCATION");
  check("NOTIFICATION_PUBLIC_ROLE_DENIAL_AND_ADMIN_REVOCATION");
}
