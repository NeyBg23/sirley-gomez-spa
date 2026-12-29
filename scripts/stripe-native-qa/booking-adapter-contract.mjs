// Full preview service with the existing native cluster and a fake Stripe API.
import assert from "node:assert/strict";
import { createHmac,randomBytes,randomUUID } from "node:crypto";
import { createBookingService,sandboxBookingConfig } from "../../supabase/functions/spa-api/stripe-booking.ts";
import { previewAllowed } from "../../lib/stripe-preview-config.ts";
import { runIntakeContract } from "./intake-contract.mjs";
import { runManualApprovalContract } from "./manual-approval-contract.mjs";
import { checkoutPreviewUrl } from "../../lib/stripe-preview-client.ts";

export async function runBookingAdapterContract({o,a,b,race,check}) {
  const one=async(c,sql,args=[])=>(await c.query(sql,args)).rows[0];
  const env={
    STRIPE_SANDBOX_BOOKING_ENABLED:"true",STRIPE_SANDBOX_SECRET_KEY:"sk_test_syntheticQA",
    STRIPE_SANDBOX_WEBHOOK_SECRET:"whsec_syntheticQA",STRIPE_SANDBOX_SITE_ORIGIN:"https://example.com",
    SUPABASE_URL:"https://sandbox-db.example.com",STRIPE_SANDBOX_DB_URL:"https://sandbox-db.example.com",
  };
  const config=sandboxBookingConfig(k=>env[k]); assert.ok(config);
  for(const patch of [
    {STRIPE_SANDBOX_BOOKING_ENABLED:"false"},{STRIPE_SANDBOX_SECRET_KEY:"sk_live_invalid"},
    {STRIPE_SANDBOX_DB_URL:"https://wrong.example.com"},{STRIPE_SANDBOX_SITE_ORIGIN:"https://sirley-gomez-spa.netlify.app"},
    {STRIPE_SANDBOX_WEBHOOK_SECRET:"wrong"}
  ]) assert.equal(sandboxBookingConfig(k=>({...env,...patch})[k]),null);
  check("BOOKING_ADAPTER_DEFAULT_OFF_CONFIG_GUARDS");
  const webEnv={STRIPE_SANDBOX_PREVIEW_ENABLED:"true",NEXT_PUBLIC_SITE_URL:"https://preview.example.com",
    STRIPE_SANDBOX_PREVIEW_DB_URL:"https://db.example.com",NEXT_PUBLIC_SUPABASE_URL:"https://db.example.com"};
  assert.equal(previewAllowed("preview.example.com",k=>webEnv[k]),true);
  assert.equal(previewAllowed("sirley-gomez-spa.netlify.app",k=>webEnv[k]),false);
  assert.equal(previewAllowed("sirley-gomez-spa.netlify.app",k=>({...webEnv,NEXT_PUBLIC_SITE_URL:"https://sirley-gomez-spa.netlify.app"})[k]),false);
  assert.equal(previewAllowed("preview.example.com",k=>({...webEnv,STRIPE_SANDBOX_PREVIEW_ENABLED:"false"})[k]),false);
  assert.equal(previewAllowed("preview.example.com",k=>({...webEnv,STRIPE_SANDBOX_PREVIEW_DB_URL:"https://other.example.com"})[k]),false);
  assert.equal(checkoutPreviewUrl("https://checkout.stripe.com/c/pay/cs_test_abc"),"https://checkout.stripe.com/c/pay/cs_test_abc");
  for(const url of ["https://checkout.stripe.com/c/pay/cs_live_abc","https://checkout.stripe.com.evil.example/cs_test_abc","javascript:alert(1)"])
    assert.throws(()=>checkoutPreviewUrl(url));
  check("BOOKING_PREVIEW_HOST_FLAG_AND_TEST_LINK_GUARDS");
  let failPaid=false;
  const ledger={
    async hold(r){await a.query("select * from public.sg_test_create_booking_hold($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [r.requestId,r.serviceId,r.date,r.start,r.customer,r.phone,r.email,r.locale,r.requesterHash,r.revision]);},
    async read(id){return (await one(o,"select public.sg_test_read_booking_hold($1) as s",[id])).s;},
    async readOrder(order,attempt){return (await one(o,"select public.sg_test_read_booking_order($1,$2) as s",[order,attempt])).s;},
    async bind(order,attempt,id,expiresAt){
      await a.query("select * from public.sg_test_bind_booking_checkout($1,$2,$3,$4)",[order,attempt,id,new Date(expiresAt*1000)]);},
    async paid(x){
      if(failPaid){failPaid=false;throw new Error("Synthetic transient database failure");}
      return (await one(a,"select public.sg_test_apply_checkout_paid($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as r",
        [x.p_event_id,x.p_provider_created_at,x.p_order_id,x.p_attempt_id,x.p_order_kind,x.p_session_id,
          x.p_payment_intent_id,x.p_amount_cents,x.p_currency,x.p_livemode])).r;},
    async expired(x){return (await one(a,"select public.sg_test_release_expired_booking($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as r",
      [x.p_event_id,x.p_provider_created_at,x.p_order_id,x.p_attempt_id,x.p_session_id,x.p_amount_cents,x.p_currency,
        x.p_status,x.p_payment_status,x.p_livemode])).r;}
  };
  const date=(await one(o,"select ((now() at time zone 'America/New_York')::date+10)::text as d")).d;
  const req=start=>({requestId:randomUUID(),serviceId:"single",date,start,customer:"Synthetic API QA",
    phone:"0000000000",email:"qa@example.com",locale:"es",requesterHash:randomBytes(32).toString("hex"),revision:2});

  const sessions=new Map(),byKey=new Map();
  let wrongAccount=false,live=false,lostResponse=false,mismatchOnce=false,postCount=0;
  const mock=async(url,init)=>{
    assert.ok(url.startsWith("https://api.stripe.com/v1/"));
    const path=url.slice("https://api.stripe.com/v1/".length);
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer "+config.secretKey);
    if(path==="account")return Response.json({object:"account",id:wrongAccount?"acct_wrong":"acct_1UjkPlQ3GRVwfYIA"});
    if(path==="balance")return Response.json({object:"balance",livemode:live});
    if(path==="checkout/sessions"&&init.method==="POST"){
      postCount++;
      const p=init.body;assert.ok(p instanceof URLSearchParams);
      const key=new Headers(init.headers).get("idempotency-key");
      assert.equal(key,"spa-checkout-"+p.get("metadata[attempt_id]"));
      const expected=p.get("line_items[0][price_data][product_data][name]")==="Synthetic intake QA"?100:12000;
      assert.equal(p.get("line_items[0][price_data][unit_amount]"),String(expected));
      assert.equal(p.get("allowed_payment_method_types[0]"),"card");
      assert.equal(p.get("automatic_tax[enabled]"),"false");
      assert.equal(p.get("success_url"),"https://example.com/payment/result?lang=es");
      const deadline=Number(p.get("expires_at"));
      assert.ok(deadline>=Math.floor(Date.now()/1000)+1800);
      const previous=byKey.get(key);
      if(previous){assert.equal(previous.body,p.toString());return Response.json(previous.original);}
      const id="cs_test_"+randomBytes(10).toString("hex");
      const session={id,object:"checkout.session",mode:"payment",livemode:false,currency:"usd",amount_total:expected,
        status:"open",payment_status:"unpaid",payment_intent:null,expires_at:deadline,client_reference_id:p.get("client_reference_id"),
        success_url:p.get("success_url"),cancel_url:p.get("cancel_url"),
        metadata:{order_kind:"appointment",order_id:p.get("metadata[order_id]"),attempt_id:p.get("metadata[attempt_id]")},
        payment_method_types:["card"],url:"https://checkout.stripe.com/c/pay/"+id+"#synthetic"};
      sessions.set(id,session);byKey.set(key,{body:p.toString(),original:{...session}});
      if(lostResponse){lostResponse=false;throw new Error("Synthetic lost POST response");}
      return Response.json(session);
    }
    if(path.startsWith("checkout/sessions/")&&init.method==="GET"){
      const s=sessions.get(path.split("/").at(-1));
      if(s&&mismatchOnce){mismatchOnce=false;return Response.json({...s,success_url:"https://untrusted.example.com"});}
      return s?Response.json(s):new Response(null,{status:404});
    }
    throw new Error("Unexpected mocked provider request");
  };
  const service=createBookingService(ledger,config,mock);
  const r=req(540);
  wrongAccount=true;await assert.rejects(service.start(r));wrongAccount=false;
  live=true;await assert.rejects(service.start(r));live=false;
  assert.equal(await ledger.read(r.requestId),null);assert.equal(postCount,0);
  check("BOOKING_ADAPTER_ACCOUNT_MODE_BEFORE_HOLD");

  const start=await service.start(r);
  assert.equal(start.state,"waiting");assert.equal(start.amountCents,12000);assert.ok(start.checkoutUrl);
  const snapshot=await ledger.read(r.requestId);assert.ok(snapshot.sessionId);
  const session=sessions.get(snapshot.sessionId);assert.equal(snapshot.expiresAt,session.expires_at);
  assert.equal((await ledger.read(r.requestId)).appointmentStatus,"pending");
  const replay=await service.start(r);assert.equal(replay.checkoutUrl,start.checkoutUrl);assert.equal(postCount,1);
  assert.equal((await service.getStatus(r.requestId)).state,"waiting");
  check("BOOKING_ADAPTER_CREATE_BIND_AND_REUSE");

  const r2=req(600);lostResponse=true;await assert.rejects(service.start(r2));
  const pending=await ledger.read(r2.requestId);assert.equal(pending.attemptStatus,"creating");assert.equal(pending.sessionId,null);
  const retry=await service.start(r2);assert.ok(retry.checkoutUrl);
  assert.equal(sessions.size,2);assert.equal(postCount,3);
  check("BOOKING_ADAPTER_LOST_RESPONSE_IDEMPOTENT_RETRY");

  const makeEvent=(s,type)=>({id:"evt_"+randomBytes(10).toString("hex"),object:"event",api_version:"2026-11-18.endive",
    created:Math.floor(Date.now()/1000),livemode:false,type,data:{object:{...s}}});
  const deliver=async(event,secret=config.signingSecret)=>{
    const raw=JSON.stringify(event),ts=Math.floor(Date.now()/1000);
    const sig=createHmac("sha256",secret).update(ts+"."+raw).digest("hex");
    return service.webhook(new Request("http://127.0.0.1/webhook",{method:"POST",headers:{"stripe-signature":"t="+ts+",v1="+sig},body:raw}));
  };
  const paidSession={...session,status:"complete",payment_status:"paid",payment_intent:"pi_synthetic",url:null};
  const paid=makeEvent(paidSession,"checkout.session.completed");
  assert.equal((await deliver(paid,"whsec_wrong")).status,400);
  // A correctly signed event still cannot confirm while the readback is open.
  assert.equal((await deliver(paid)).status,503);
  assert.equal((await service.getStatus(r.requestId)).state,"waiting");
  sessions.set(session.id,paidSession);
  failPaid=true;assert.equal((await deliver(paid)).status,503);
  assert.equal((await service.getStatus(r.requestId)).state,"waiting");
  const confirmed=await deliver(paid);assert.equal(confirmed.status,200);
  assert.equal((await confirmed.json()).outcome,"applied");
  assert.equal((await service.getStatus(r.requestId)).state,"confirmed");
  assert.equal((await service.start(r)).checkoutUrl,undefined);
  const dup=await deliver(paid);assert.equal((await dup.json()).outcome,"duplicate");
  check("BOOKING_ADAPTER_SIGNED_PAID_READBACK_RETRY_AND_DUPLICATE");

  const s2=await ledger.read(r2.requestId),open=sessions.get(s2.sessionId);
  const expiredSession={...open,status:"expired",payment_status:"unpaid",url:null};
  const expired=makeEvent(expiredSession,"checkout.session.expired");
  assert.equal((await deliver(expired,"whsec_wrong")).status,400);
  assert.equal((await deliver(expired)).status,503); // GET remains open
  assert.equal((await service.getStatus(r2.requestId)).state,"waiting");
  sessions.set(open.id,expiredSession);
  const release=await deliver(expired);assert.equal(release.status,200);assert.equal((await release.json()).outcome,"applied");
  assert.equal((await service.getStatus(r2.requestId)).state,"expired");
  assert.equal((await (await deliver(expired)).json()).outcome,"duplicate");
  const rebook=await service.start(req(600));assert.ok(rebook.checkoutUrl);
  assert.equal(sessions.size,3);
  check("BOOKING_ADAPTER_SIGNED_EXPIRY_READBACK_AND_REBOOK");
  const statusKeys=Object.keys(await service.getStatus(r.requestId)).sort();
  assert.deepEqual(statusKeys,["amountCents","expiresAt","reference","state"]);
  assert.equal(await service.getStatus(randomUUID()),null);
  check("BOOKING_ADAPTER_STATUS_MINIMAL_NO_PII");
  const r3=req(660);mismatchOnce=true;
  await assert.rejects(service.start(r3),/BOOKING_STRIPE_MISMATCH/);
  const unmatched=await ledger.read(r3.requestId);
  assert.equal(unmatched.attemptStatus,"creating");assert.equal(unmatched.sessionId,null);
  const recovered=await service.start(r3);assert.ok(recovered.checkoutUrl);
  assert.equal(sessions.size,4); // no extra session on retry
  check("BOOKING_ADAPTER_REJECTS_MISMATCHED_RETURN_URL_BEFORE_BIND");
  await runManualApprovalContract({o,a,b,race,check,service,sessions,makeEvent,deliver,posts:()=>postCount,loseResponse:()=>{lostResponse=true;}});
  await runIntakeContract({o,a,b,race,check,service,sessions,makeEvent,deliver,posts:()=>postCount});
}
