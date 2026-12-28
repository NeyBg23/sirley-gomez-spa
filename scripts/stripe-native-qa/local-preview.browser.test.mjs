// Browser QA uses synthetic provider transport only; never creates Stripe objects.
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
  qa=await startLocalPreview({secretKey:key,signingSecret:secret,send:mock,report:console.log});
  const host=process.env.CHROME_PATH;
  if(!host)throw new Error("Set CHROME_PATH to an installed Chromium-compatible browser executable");
  browser=await chromium.launch({executablePath:host,headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
  const context=await browser.newContext({viewport:{width:1180,height:850}});
  // Deny every network destination except the local lab. Do not display a fake Stripe UI.
  await context.route("**/*",route=>{
    if(route.request().url().startsWith(ORIGIN+"/"))return route.continue();
    if(route.request().url().startsWith("https://checkout.stripe.com/"))return route.fulfill({status:204});
    return route.abort();
  });
  const page=await context.newPage();
  page.on("pageerror",e=>console.error("BROWSER_ERROR",e.message));
  await page.goto(ORIGIN+"/sandbox/booking?lang=es");
  await page.getByRole("heading",{name:"Reserva automática de prueba"}).waitFor();
  const fill=async()=>{
    await page.locator('input[type="date"]').fill(qa.date);
    await page.locator(".time-grid button").first().waitFor();
    await page.locator(".time-grid button").first().click();
    await page.locator('input[name="customer"]').fill("Cliente prueba");
    await page.locator('input[name="phone"]').fill("0000000000");
    await page.locator('input[name="email"]').fill("qa@example.com");
    const response=page.waitForResponse(r=>r.url()===ORIGIN+"/api/sandbox/booking/start");
    const redirect=page.waitForRequest(r=>r.url().startsWith("https://checkout.stripe.com/"));
    await page.getByRole("button",{name:"Reservar y pagar (prueba)"}).click();
    const r=await response;
    assert.equal(r.status(),200);
    const next=await redirect;
    return sessions.get(next.url().split("/").at(-1));
  };
  const s=await fill();
  assert.ok(s);assert.equal(sessions.size,1);
  console.log("LOCAL_BROWSER_REAL_FORM_AND_CHECKOUT_REDIRECT=PASS");
  // A successful return URL cannot confirm an unpaid booking.
  await page.goto(ORIGIN+"/payment/result?lang=es&session_id="+s.id);
  await page.getByRole("heading",{name:"Verificando el pago…"}).waitFor();
  assert.equal((await qa.counts()).confirmed,0);
  const paid={...s,status:"complete",payment_status:"paid",payment_intent:"pi_synthetic_browser",url:null};
  sessions.set(s.id,paid);const e=event(paid,"checkout.session.completed");
  assert.equal((await deliver(e,"whsec_wrong")).status,400);
  const r=await deliver(e);assert.equal(r.status,200);assert.equal((await r.json()).outcome,"applied");
  await page.getByRole("heading",{name:"Pago confirmado. Tu cita está reservada."}).waitFor({timeout:15000});
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:0,paid_events:1});
  const duplicate=await deliver(e);assert.equal((await duplicate.json()).outcome,"duplicate");
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:0,paid_events:1});
  console.log("LOCAL_BROWSER_VERIFIED_PAID_AND_DUPLICATE=PASS");
  await page.getByRole("button",{name:"Nueva reserva de prueba"}).click();
  await page.getByRole("heading",{name:"Reserva automática de prueba"}).waitFor();
  const s2=await fill();assert.ok(s2);assert.notEqual(s2.id,s.id);
  await page.goto(ORIGIN+"/payment/result?lang=es&cancelled=1");
  await page.getByRole("heading",{name:"Verificando el pago…"}).waitFor();
  assert.equal((await qa.counts()).expired,0);
  const expired={...s2,status:"expired",payment_status:"unpaid",url:null};
  sessions.set(s2.id,expired);const release=await deliver(event(expired,"checkout.session.expired"));
  assert.equal(release.status,200);assert.equal((await release.json()).outcome,"applied");
  await page.getByRole("heading",{name:"La reserva de prueba expiró sin pago."}).waitFor({timeout:15000});
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:1,paid_events:1});
  console.log("LOCAL_BROWSER_VERIFIED_EXPIRY=PASS");
  await page.getByRole("button",{name:"Nueva reserva de prueba"}).click();
  await page.locator('input[type="date"]').fill(qa.date);
  await page.locator(".time-grid button").first().waitFor();
  const labels=await page.locator(".time-grid button").allTextContents();
  assert.ok(labels.some(x=>x.includes("10:00")));
  assert.ok(!labels.some(x=>x.includes("9:00")));
  console.log("LOCAL_BROWSER_EXPIRED_SLOT_REAPPEARS=PASS");
  console.log("LOCAL_BROWSER_QA=PASS");
}catch(e){console.error("LOCAL_BROWSER_QA=FAIL",e?.message);process.exitCode=1;}
finally{await browser?.close();await qa?.close();}
