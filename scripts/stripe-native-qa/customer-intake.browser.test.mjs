// Customer-originated request, operator approval, tracking and payment in fresh browser profiles.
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
  qa=await startLocalPreview({secretKey:key,signingSecret:secret,send:mock,manualLinkRequired:true,intakeRequired:true,report:console.log});
  const host=process.env.CHROME_PATH;if(!host)throw Error("CHROME_PATH required");
  browser=await chromium.launch({executablePath:host,headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
  const context=async()=>{
    const c=await browser.newContext({viewport:{width:900,height:950}});
    await c.route("**/*",route=>{
      if(route.request().url().startsWith(ORIGIN+"/"))return route.continue();
      if(route.request().url().startsWith("https://checkout.stripe.com/"))return route.fulfill({status:204});
      return route.abort();
    });return c;
  };
  const post=(path,body,origin=ORIGIN)=>fetch(ORIGIN+"/api/"+path,{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});
  const customer=await context(),page=await customer.newPage();
  await page.goto(ORIGIN+"/sandbox/request");
  await page.getByLabel("Fecha").fill(qa.date);
  await page.getByLabel("Hora (Sterling, VA)").selectOption("09:00");
  const posted=page.waitForRequest(r=>r.url()===ORIGIN+"/api/sandbox/intake/request");
  await page.getByRole("button",{name:"Solicitar cita",exact:true}).click();
  const payload=(await posted).postDataJSON();
  await page.getByRole("heading",{name:"Pendiente de aprobación"}).waitFor();
  assert.equal(sessions.size,0);assert.equal(await page.getByRole("link",{name:"Abrir pago de prueba"}).count(),0);
  const link=await page.getByLabel("Conserva tu enlace privado de seguimiento").inputValue();
  assert.match(link,/^http:\/\/127\.0\.0\.1:4242\/sandbox\/request#[a-f0-9]{64}$/);
  assert.equal((await post("sandbox/intake/request",payload)).status,201);
  assert.equal((await post("sandbox/intake/request",{...payload,amountCents:1})).status,400);
  assert.equal((await post("sandbox/intake/request",payload,"https://example.invalid")).status,403);
  assert.equal((await post("sandbox/manual/access/pay",{token:payload.token})).status,404);
  assert.equal((await post("sandbox/manual/list",{})).status,403);
  assert.equal((await post("sandbox/manual/approve",{requestId:payload.requestId})).status,403);
  assert.equal((await post("sandbox/intake/status",{token:"0".repeat(64)})).status,404);
  assert.equal((await customer.cookies()).some(x=>x.name==="sirley_qa_admin"),false);
  await customer.close();
  console.log("CUSTOMER_INTAKE_NO_ADMIN_NO_PREAPPROVAL_PAYMENT=PASS");
  const reopened=await context(),client=await reopened.newPage();await client.goto(link);
  await client.getByRole("heading",{name:"Pendiente de aprobación"}).waitFor();assert.ok(!client.url().includes("#"));
  const admin=await context(),operator=await admin.newPage();await operator.goto(ORIGIN+"/admin/payments");
  await operator.getByLabel("Token privado").fill(qa.operatorToken);
  await operator.getByRole("button",{name:"Entrar al panel de prueba"}).click();
  await operator.getByText("Solicitud recibida del cliente",{exact:true}).waitFor();
  assert.equal(await operator.getByRole("button",{name:"Aprobar disponibilidad"}).count(),1);
  await operator.getByRole("button",{name:"Aprobar disponibilidad"}).click();
  await client.getByRole("heading",{name:"Disponibilidad aprobada"}).waitFor({timeout:15000});
  assert.equal(sessions.size,1);
  await client.getByRole("link",{name:"Abrir pago de prueba"}).click();
  await client.getByRole("heading",{name:"Disponibilidad aprobada"}).waitFor();
  const nav=client.waitForRequest(r=>r.url().startsWith("https://checkout.stripe.com/"));
  await client.getByRole("button",{name:"Pagar con Stripe (prueba)"}).click();
  const s=sessions.get((await nav).url().split("/").at(-1));assert.ok(s);assert.equal(sessions.size,1);
  await client.goto(ORIGIN+"/payment/result?lang=es");
  assert.deepEqual(await qa.counts(),{confirmed:0,expired:0,paid_events:0});
  const paid={...s,status:"complete",payment_status:"paid",payment_intent:"pi_synthetic_customer_intake",url:null};
  sessions.set(s.id,paid);const e=event(paid,"checkout.session.completed");
  assert.equal((await deliver(e,"whsec_wrong")).status,400);
  assert.equal((await deliver(e)).status,200);
  await client.getByRole("heading",{name:"Pago confirmado. Tu cita está reservada."}).waitFor({timeout:15000});
  assert.equal((await (await deliver(e)).json()).outcome,"duplicate");
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:0,paid_events:1});
  await operator.getByRole("button",{name:"Actualizar solicitudes"}).click();
  await operator.getByText(/Pagada/).waitFor();
  await reopened.close();
  const receipt=await context(),tracking=await receipt.newPage();await tracking.goto(link);
  await tracking.getByRole("heading",{name:"Pago confirmado. Tu cita está reservada."}).waitFor();
  assert.equal(await tracking.getByRole("link",{name:"Abrir pago de prueba"}).count(),0);
  console.log("CUSTOMER_INTAKE_TRACKER_REOPENS_AND_PAID=PASS");
  const rejected=await context(),rejectPage=await rejected.newPage();
  await rejectPage.goto(ORIGIN+"/sandbox/request");
  await rejectPage.getByLabel("Fecha").fill(qa.date);await rejectPage.getByLabel("Hora (Sterling, VA)").selectOption("10:00");
  await rejectPage.getByRole("button",{name:"Solicitar cita",exact:true}).click();
  await rejectPage.getByRole("heading",{name:"Pendiente de aprobación"}).waitFor();
  await operator.getByRole("button",{name:"Actualizar solicitudes"}).click();
  await operator.getByRole("button",{name:"Rechazar",exact:true}).click();
  await rejectPage.getByRole("heading",{name:"Solicitud rechazada"}).waitFor({timeout:15000});assert.equal(sessions.size,1);
  assert.equal(await rejectPage.getByRole("link",{name:"Abrir pago de prueba"}).count(),0);
  console.log("CUSTOMER_INTAKE_BROWSER_QA=PASS");
}catch(e){console.error("CUSTOMER_INTAKE_BROWSER_QA=FAIL",e?.message);process.exitCode=1;}
finally{await browser?.close();await qa?.close();}
