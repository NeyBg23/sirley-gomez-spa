import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { startWebhookReplay } from "./webhook-replay.mjs";

const KEY = "sk_test_SYNTHETIC_ONLY";
const SECRET = "whsec_SYNTHETIC_ONLY";
const SID = "cs_test_synthetic_replay";
const EID = "evt_synthetic_replay";
const ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";
const now = Math.floor(Date.now()/1000);
const session = {
  object:"checkout.session",id:SID,livemode:false,mode:"payment",payment_method_types:["card"],
  status:"complete",payment_status:"paid",amount_total:100,currency:"usd",
  success_url:"https://example.com/payment/result?session_id={CHECKOUT_SESSION_ID}",
  cancel_url:"https://example.com/payment/result?cancelled=1",
  payment_intent:"pi_synthetic_replay",created:now-60,expires_at:now+3600,
  client_reference_id:"4cb1aadf-6a73-4078-b6ee-6aa1b87c76e2",
  metadata:{order_kind:"appointment",order_id:"4cb1aadf-6a73-4078-b6ee-6aa1b87c76e2",
    attempt_id:"874b17b4-d801-4948-af64-7e69d3490d74"},
};
const event = {object:"event",id:EID,livemode:false,type:"checkout.session.completed",
  api_version:"2026-11-18.endive",created:now-10,data:{object:session}};

function stripeFake(opts = {}) {
  const calls = [];
  const send = async (url,init) => {
    calls.push(url);
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer "+KEY);
    const path = new URL(url).pathname;
    if (path === "/v1/account") return Response.json({object:"account",id:opts.account ?? ACCOUNT});
    if (path === "/v1/balance") return Response.json({object:"balance",livemode:opts.live ?? false});
    if (path === "/v1/checkout/sessions/"+SID) return Response.json({...session,...opts.session});
    if (path === "/v1/events") {
      const q = new URL(url).searchParams;
      assert.equal(q.get("type"),"checkout.session.completed");
      assert.equal(q.get("created[gte]"),String(session.created));
      return Response.json({object:"list",data:opts.events ?? [event],has_more:opts.hasMore ?? false});
    }
    throw new Error("unexpected URL");
  };
  return {send,calls};
}
const config = (fake,extra = {}) => ({sessionId:SID,stripeKey:KEY,signingSecret:SECRET,send:fake.send,port:0,...extra});

test("real local HTTP server + isolated SQL: signature, payment, replay, duplicate",async () => {
  const fake = stripeFake();
  const reports = [];
  const run = await startWebhookReplay(config(fake,{report:line=>reports.push(line)}));
  try {
    assert.equal(run.eventId,EID);
    assert.match(run.url,/^http:\/\/127\.0\.0\.1:\d+\/webhook$/);
    assert.equal(fake.calls.length,4);
    const deliver = async (obj, secret=SECRET) => {
      const body = JSON.stringify(obj,null,2);
      const stamp = Math.floor(Date.now()/1000);
      const mac = createHmac("sha256",secret).update(stamp+"."+body).digest("hex");
      const response = await fetch(run.url,{method:"POST",headers:{"Stripe-Signature":"t="+stamp+",v1="+mac},body});
      return [response.status,await response.json()];
    };
    assert.equal((await fetch(run.url)).status,405);
    assert.equal((await fetch(new URL("/other",run.url))).status,404);
    assert.deepEqual(await deliver(event,"whsec_WRONG"),[400,{outcome:"invalid_signature"}]);
    assert.deepEqual(await deliver({...event,id:"evt_other"}),[200,{outcome:"ignored"}]);
    assert.ok(!reports.includes("WEBHOOK_APPLIED=PASS"));
    assert.deepEqual(await deliver(event),[200,{outcome:"applied"}]);
    assert.deepEqual(await deliver(event),[200,{outcome:"duplicate"}]);
    assert.ok(reports.includes("WEBHOOK_APPLIED=PASS"));
    assert.ok(reports.includes("WEBHOOK_DUPLICATE=PASS"));
    assert.equal(reports.filter(line=>line==="LEDGER_EVENT_COUNT=1").length,2);
    assert.equal(fake.calls.length,4); // no other Stripe calls, no POST
    assert.ok(reports.every(line=>!line.includes(KEY)&&!line.includes(SECRET)));
  } finally { await run.close(); }
});

for (const [name,opts,extra,code,count] of [
  ["live key",{}, {stripeKey:"sk_live_fake"},"TEST_KEY_MISSING_OR_INVALID",0],
  ["invalid signing secret",{}, {signingSecret:"sk_test_fake"},"SIGNING_SECRET_MISSING_OR_INVALID",0],
  ["live session ID",{}, {sessionId:"cs_live_fake"},"INVALID_TEST_SESSION_ID",0],
  ["wrong account",{account:"acct_other"},{},"UNEXPECTED_STRIPE_ACCOUNT",1],
  ["live mode",{live:true},{},"NOT_SANDBOX",2],
  ["unpaid",{session:{payment_status:"unpaid"}},{},"NOT_VERIFIED_SYNTHETIC_PAID_SESSION",3],
  ["not synthetic redirect",{session:{success_url:"https://production.invalid"}},{},"NOT_VERIFIED_SYNTHETIC_PAID_SESSION",3],
  ["wrong amount",{session:{amount_total:200}},{},"NOT_VERIFIED_SYNTHETIC_PAID_SESSION",3],
  ["no event",{events:[]},{},"EVENT_DISCOVERY_NOT_UNIQUE",4],
  ["ambiguous events",{events:[event,event]},{},"EVENT_DISCOVERY_NOT_UNIQUE",4],
  ["truncated event list",{hasMore:true},{},"EVENT_DISCOVERY_NOT_UNIQUE",4],
  ["different API version",{events:[{...event,api_version:"2026-12-16.endive"}]},{},"EVENT_SNAPSHOT_MISMATCH",4],
]) test("stop on "+name,async()=>{
  const fake = stripeFake(opts);
  await assert.rejects(startWebhookReplay(config(fake,extra)),{message:code});
  assert.equal(fake.calls.length,count);
});
