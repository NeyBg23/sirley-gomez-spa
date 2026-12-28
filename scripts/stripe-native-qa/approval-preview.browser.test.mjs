// Approval lab QA uses synthetic provider transport only; no real Stripe calls.
import assert from "node:assert/strict";
import { randomBytes,createHmac } from "node:crypto";
import { chromium } from "playwright-core";
import { startLocalPreview,ORIGIN } from "./local-preview.mjs";
const key="sk_test_syntheticLocalBrowser",secret="whsec_syntheticLocalBrowser";
const sessions=new Map(),keys=new Map();
const mock=async(url,init)=>{
  assert.ok(url.startsWith("https://api.stripe.com/v1/"));
  assert.equal(new Headers(init.headers).get("authorization"),"Bearer "+key);
  const path=url.slice("https://api.stripe.com/v1/".length);
  if(path==="account")return Response.json({object:"account",id:"acct_1UjkPlQ3GRVwfYIA"});
  if(path==="balance")return Response.json({object:"balance",livemode:false});
  if(path==="checkout/sessions"&&init.method==="POST"){
    const p=init.body,idempotencyKey=new Headers(init.headers).get("idempotency-key");
    assert.equal(p.get("line_items[0][price_data][unit_amount]"),"100");
    assert.equal(p.get("success_url"),ORIGIN+"/payment/result?lang=es");
    assert.equal(p.get("cancel_url"),ORIGIN+"/payment/result?lang=es&cancelled=1");
    const cached=keys.get(idempotencyKey);if(cached)return Response.json(cached);
    const id="cs_test_"+randomBytes(12).toString("hex");
    const session={id,object:"checkout.session",mode:"payment",livemode:false,currency:"usd",amount_total:100,status:"open",
      payment_status:"unpaid",payment_intent:null,expires_at:Number(p.get("expires_at")),client_reference_id:p.get("client_reference_id"),
      success_url:p.get("success_url"),cancel_url:p.get("cancel_url"),
      metadata:{order_kind:"appointment",order_id:p.get("metadata[order_id]"),attempt_id:p.get("metadata[attempt_id]")},
      payment_method_types:["card"],url:"https://checkout.stripe.com/c/pay/"+id};
    keys.set(idempotencyKey,session);sessions.set(id,session);return Response.json(session);
  }
  if(path.startsWith("checkout/sessions/")&&init.method==="GET"){
    const s=sessions.get(path.split("/").at(-1));return s?Response.json(s):new Response(null,{status:404});
  }
  throw new Error("Unexpected transport");
};
function event(session,type){
  return {id:"evt_"+randomBytes(12).toString("hex"),object:"event",api_version:"2026-11-18.endive",
    created:Math.floor(Date.now()/1000),livemode:false,type,data:{object:{...session}}};
}
async function deliver(e,signing=secret){
  const raw=JSON.stringify(e),ts=Math.floor(Date.now()/1000);
  const sig=createHmac("sha256",signing).update(ts+"."+raw).digest("hex");
  return fetch(ORIGIN+"/webhook",{method:"POST",headers:{"stripe-signature":"t="+ts+",v1="+sig},body:raw});
}
let qa,browser;
try{
  qa=await startLocalPreview({secretKey:key,signingSecret:secret,send:mock,approvalRequired:true,report:console.log});
  const request=async(path,data,token)=>fetch(ORIGIN+path,{method:"POST",headers:{"content-type":"application/json",origin:ORIGIN,...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(data)});
  const bad=await request("/api/qa/request",{requestId:"01234567-1234-4123-8123-123456789abc",phone:"a real phone"});
  assert.equal(bad.status,400);
  const host=process.env.CHROME_PATH;if(!host)throw new Error("CHROME_PATH required");
  browser=await chromium.launch({executablePath:host,headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
  const context=await browser.newContext({viewport:{width:1180,height:850}});
  await context.route("**/*",route=>{
    if(route.request().url().startsWith(ORIGIN+"/"))return route.continue();
    if(route.request().url().startsWith("https://checkout.stripe.com/"))return route.fulfill({status:204});
    return route.abort();
  });
  const page=await context.newPage();
  page.on("pageerror",e=>console.error("BROWSER_ERROR",e.message));
  await page.goto(ORIGIN+"/sandbox/booking?lang=es");
  const submit=page.getByRole("button",{name:"Solicitar cita"});
  await submit.waitFor();await page.locator("select option").first().waitFor({state:"attached"});
  // CSS resets used by this lab are present after removing the complete font import.
  assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor),"rgb(248, 244, 237)");
  await submit.click();
  await page.getByRole("heading",{name:"Pendiente de aprobación"}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Pagar USD 1 (prueba)"}).count(),0);
  const id=await page.evaluate(()=>sessionStorage.getItem("sirley-qa-approval-request"));
  assert.ok(id);assert.equal(sessions.size,0);
  assert.equal((await request("/api/qa/pay",{requestId:id})).status,403);
  assert.equal((await request("/api/sandbox/booking/start",{requestId:id})).status,403);
  assert.equal((await request("/api/qa/operator/approve",{requestId:id})).status,403);
  assert.equal((await request("/api/qa/operator/list",{},"invalid")).status,403);
  assert.equal(sessions.size,0);console.log("APPROVAL_BEFORE_CHECKOUT_REQUIRED=PASS");
  const operator=await context.newPage();
  await operator.goto(ORIGIN+"/sandbox/operator");
  await operator.getByLabel("Token privado").fill(qa.operatorToken);
  await operator.getByRole("button",{name:"Consultar solicitudes"}).click();
  const approve=operator.getByRole("button",{name:"Aprobar disponibilidad"});
  await approve.waitFor();
  const response=operator.waitForResponse(r=>r.url()===ORIGIN+"/api/qa/operator/approve");
  await approve.click();assert.equal((await response).status(),200);
  assert.equal(sessions.size,1);
  assert.equal((await request("/api/qa/operator/approve",{requestId:id},qa.operatorToken)).status,409);
  await page.getByRole("button",{name:"Consultar estado"}).click();
  const pay=page.getByRole("button",{name:"Pagar USD 1 (prueba)"});await pay.waitFor();
  const nav=page.waitForRequest(r=>r.url().startsWith("https://checkout.stripe.com/"));
  await pay.click();const next=await nav;
  const s=sessions.get(next.url().split("/").at(-1));assert.ok(s);assert.equal(sessions.size,1);
  assert.deepEqual(await qa.counts(),{confirmed:0,expired:0,paid_events:0});
  console.log("APPROVAL_ONCE_AND_PAYMENT_UNLOCKED=PASS");
  await page.goto(ORIGIN+"/payment/result?lang=es");
  await page.getByRole("heading",{name:"Verificando el pago…"}).waitFor();
  const paid={...s,status:"complete",payment_status:"paid",payment_intent:"pi_synthetic_approval",url:null};
  sessions.set(s.id,paid);const e=event(paid,"checkout.session.completed");
  assert.equal((await deliver(e,"whsec_wrong")).status,400);
  const good=await deliver(e);assert.equal(good.status,200);assert.equal((await good.json()).outcome,"applied");
  await page.getByRole("heading",{name:"Pago confirmado. Tu cita está reservada."}).waitFor({timeout:15000});
  assert.equal((await (await deliver(e)).json()).outcome,"duplicate");
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:0,paid_events:1});
  console.log("APPROVAL_VERIFIED_WEBHOOK_AND_DUPLICATE=PASS");
  // Rejected request is permanently unable to pay or be approved.
  const id2="01234567-1234-4123-8123-123456789abc";
  const payload={requestId:id2,serviceId:"qa-single",date:qa.date,time:"11:00",customer:"Cliente prueba",phone:"0000000000",email:"qa@example.com",company:"",locale:"es",revision:1};
  assert.equal((await request("/api/qa/request",payload)).status,200);
  assert.equal((await request("/api/qa/request",{...payload,time:"11:15"})).status,409);
  assert.equal((await request("/api/qa/operator/reject",{requestId:id2},qa.operatorToken)).status,200);
  assert.equal((await request("/api/qa/pay",{requestId:id2})).status,403);
  assert.equal((await request("/api/qa/operator/approve",{requestId:id2},qa.operatorToken)).status,409);
  assert.equal(sessions.size,1);console.log("REJECTED_REQUEST_CANNOT_PAY=PASS");
  // Two concurrent administrator approvals of another request yield one Checkout.
  const id3="01234567-1234-4123-8123-123456789abd";
  assert.equal((await request("/api/qa/request",{...payload,requestId:id3})).status,200);
  const approvals=await Promise.all([1,2].map(()=>request("/api/qa/operator/approve",{requestId:id3},qa.operatorToken)));
  assert.deepEqual(approvals.map(r=>r.status).sort(),[200,409]);assert.equal(sessions.size,2);
  const s2=[...sessions.values()].find(x=>x.id!==s.id);const expired={...s2,status:"expired",payment_status:"unpaid",url:null};
  sessions.set(s2.id,expired);
  const released=await deliver(event(expired,"checkout.session.expired"));assert.equal(released.status,200);
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:1,paid_events:1});
  const availability=await (await fetch(ORIGIN+"/api/sandbox/booking/availability?serviceId=qa-single&date="+qa.date)).json();
  assert.ok(availability.slots.includes("11:00"));assert.ok(!availability.slots.includes("09:00"));
  console.log("CONCURRENT_APPROVAL_EXPIRY_SLOT_RELEASE=PASS");
  console.log("MANUAL_APPROVAL_BROWSER_QA=PASS");
}catch(e){console.error("MANUAL_APPROVAL_BROWSER_QA=FAIL",e?.message);process.exitCode=1;}
finally{await browser?.close();await qa?.close();}
