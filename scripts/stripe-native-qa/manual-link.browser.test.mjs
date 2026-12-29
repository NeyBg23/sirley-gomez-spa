// Real admin and capability client components, native SQL, synthetic provider only.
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
const notifications=process.argv.includes("--notifications");
let qa,browser;
try{
  qa=await startLocalPreview({secretKey:key,signingSecret:secret,send:mock,manualLinkRequired:true,notificationsRequired:notifications,report:console.log});
  const host=process.env.CHROME_PATH;if(!host)throw Error("CHROME_PATH required");
  browser=await chromium.launch({executablePath:host,headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
  const context=async()=>{
    const c=await browser.newContext({viewport:{width:1180,height:850}});
    await c.route("**/*",route=>{
      if(route.request().url().startsWith(ORIGIN+"/"))return route.continue();
      if(route.request().url().startsWith("https://checkout.stripe.com/"))return route.fulfill({status:204});
      return route.abort();
    });
    return c;
  };
  const admin=await context(),operator=await admin.newPage();
  operator.on("pageerror",e=>console.error("BROWSER_ERROR",e.message));
  await operator.goto(ORIGIN+"/admin/payments");
  await operator.getByLabel("Token privado").fill(qa.operatorToken);
  await operator.getByRole("button",{name:"Entrar al panel de prueba"}).click();
  await operator.getByRole("heading",{name:"Registrar solicitud ficticia"}).waitFor();
  await operator.getByLabel("Fecha").fill(qa.date);
  await operator.locator('select option').filter({hasText:"09:00"}).waitFor({state:"attached"});
  await operator.getByLabel("Hora (Sterling, VA)").selectOption("09:00");
  await operator.getByRole("button",{name:"Registrar solicitud"}).click();
  const approve=operator.getByRole("button",{name:"Aprobar disponibilidad"});
  await approve.waitFor();assert.equal(sessions.size,0);
  assert.equal(await operator.getByRole("button",{name:"Generar enlace de pago"}).count(),0);
  console.log("ADMIN_COMPONENT_PENDING_NO_CHECKOUT=PASS");
  const inbox=operator.getByRole("region",{name:"Notificaciones simuladas"});
  async function verifyInbox(count,title,times=1){
    if(!notifications)return;
    await inbox.getByRole("button",{name:"Actualizar notificaciones"}).click();
    await inbox.getByText(count+" aviso(s) registrado(s) · últimos 100",{exact:true}).waitFor();
    assert.equal(await inbox.getByRole("heading",{name:title,exact:true}).count(),times);
  }
  if(notifications){
    await verifyInbox(1,"Nueva solicitud");
    const denied=await fetch(ORIGIN+"/api/qa/notifications",{method:"POST",headers:{origin:ORIGIN,"content-type":"application/json"},body:"{}"});
    assert.equal(denied.status,403);
    const cross=await fetch(ORIGIN+"/api/qa/notifications",{method:"POST",headers:{origin:"https://example.invalid","content-type":"application/json"},body:"{}"});
    assert.equal(cross.status,403);
  }else{
    assert.equal(await inbox.count(),0);
    const off=await fetch(ORIGIN+"/api/qa/notifications",{method:"POST",headers:{origin:ORIGIN,"content-type":"application/json"},body:"{}"});
    assert.equal(off.status,404);
  }
  await approve.click();
  const issue=operator.getByRole("button",{name:"Generar enlace de pago"});await issue.waitFor();
  assert.equal(sessions.size,1);await issue.click();
  const field=operator.getByLabel("Enlace privado de prueba");await field.waitFor();
  await verifyInbox(2,"Enlace de pago disponible");
  const link=await field.inputValue();assert.match(link,/^http:\/\/127\.0\.0\.1:4242\/sandbox\/payment#[a-f0-9]{64}$/);
  // Customer in an independent profile has no administrative session.
  const customer=await context(),page=await customer.newPage();
  assert.equal((await fetch(ORIGIN+"/sandbox/request")).status,404);
  assert.equal((await fetch(ORIGIN+"/api/sandbox/intake/status",{method:"POST",headers:{origin:ORIGIN,"content-type":"application/json"},body:"{}"})).status,404);
  const unauthorized=await fetch(ORIGIN+"/api/sandbox/manual/list",{method:"POST",headers:{origin:ORIGIN,"content-type":"application/json"},body:"{}"});
  assert.equal(unauthorized.status,403);
  const bypass=await fetch(ORIGIN+"/api/sandbox/booking/start",{method:"POST",headers:{origin:ORIGIN,"content-type":"application/json"},body:JSON.stringify({requestId:"01234567-1234-4123-8123-123456789abc"})});
  assert.equal(bypass.status,403);
  await page.goto(link);
  await page.getByRole("heading",{name:"Disponibilidad aprobada"}).waitFor();
  assert.ok(!page.url().includes("#"));assert.equal(await page.evaluate(()=>sessionStorage.getItem("sirley-sandbox-payment-capability")?.length),64);
  assert.equal((await customer.cookies()).some(x=>x.name==="sirley_qa_admin"),false);
  await customer.close();
  // A new browser context reopens the original link, not the old storage.
  const reopened=await context(),client=await reopened.newPage();
  await client.goto(link);await client.getByRole("heading",{name:"Disponibilidad aprobada"}).waitFor();
  console.log("CUSTOMER_LINK_REOPENS_WITHOUT_ADMIN_OR_OLD_TAB=PASS");
  const nav=client.waitForRequest(r=>r.url().startsWith("https://checkout.stripe.com/"));
  await client.getByRole("button",{name:"Pagar con Stripe (prueba)"}).click();
  const request=await nav,s=sessions.get(request.url().split("/").at(-1));assert.ok(s);assert.equal(sessions.size,1);
  await client.goto(ORIGIN+"/payment/result?lang=es");
  await client.getByRole("heading",{name:"Verificando la reserva…"}).waitFor();
  assert.deepEqual(await qa.counts(),{confirmed:0,expired:0,paid_events:0});
  const paid={...s,status:"complete",payment_status:"paid",payment_intent:"pi_synthetic_manual_link",url:null};
  sessions.set(s.id,paid);const e=event(paid,"checkout.session.completed");
  assert.equal((await deliver(e,"whsec_wrong")).status,400);
  assert.equal((await deliver(e)).status,200);
  await client.getByRole("heading",{name:"Pago confirmado. Tu cita está reservada."}).waitFor({timeout:15000});
  assert.equal((await (await deliver(e)).json()).outcome,"duplicate");
  assert.deepEqual(await qa.counts(),{confirmed:1,expired:0,paid_events:1});
  await reopened.close();
  const final=await context(),receipt=await final.newPage();await receipt.goto(link);
  await receipt.getByRole("heading",{name:"Pago confirmado. Tu cita está reservada."}).waitFor();
  assert.equal(await receipt.getByRole("button",{name:"Pagar con Stripe (prueba)"}).count(),0);
  const bad=await final.newPage();await bad.goto(ORIGIN+"/sandbox/payment#"+"0".repeat(64));
  await bad.getByRole("heading",{name:"Enlace no disponible"}).waitFor();
  console.log("CUSTOMER_LINK_PAID_RETURN_AND_REOPEN=PASS");
  await operator.getByRole("button",{name:"Actualizar solicitudes"}).click();
  await operator.getByText(/Pagada/).waitFor();
  console.log("ADMIN_COMPONENT_SEES_PAID=PASS");
  if(notifications){
    await verifyInbox(4,"Pago confirmado",2);
    assert.ok(!(await inbox.innerText()).includes(link));
    await operator.getByLabel("Fecha").fill(qa.date);
    await operator.getByLabel("Hora (Sterling, VA)").selectOption("10:00");
    await operator.getByRole("button",{name:"Registrar solicitud"}).click();
    await operator.getByRole("button",{name:"Rechazar",exact:true}).click();
    await verifyInbox(6,"Solicitud rechazada");
    assert.equal(sessions.size,1);
    console.log("NOTIFICATION_BROWSER_QA=PASS");
  }
  console.log("MANUAL_LINK_BROWSER_QA=PASS");
}catch(e){console.error("MANUAL_LINK_BROWSER_QA=FAIL",e?.message);process.exitCode=1;}
finally{await browser?.close();await qa?.close();}
