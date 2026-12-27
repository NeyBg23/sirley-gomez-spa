import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { handleSandboxWebhook } from "../../supabase/functions/spa-api/stripe-webhook.ts";

const SECRET = "whsec_SYNTHETIC_TEST_ONLY";
const NOW = 1798400000;
const ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";
const ORDER = "4cb1aadf-6a73-4078-b6ee-6aa1b87c76e2";
const ATTEMPT = "874b17b4-d801-4948-af64-7e69d3490d74";

function fixture(event = {}, session = {}, metadata = {}) {
  return {
    object: "event", id: "evt_synthetic1", api_version: "2026-11-18.endive",
    livemode: false, type: "checkout.session.completed", created: NOW - 2,
    data: { object: {
      object: "checkout.session", id: "cs_test_synthetic1", livemode: false,
      mode: "payment", status: "complete", payment_status: "paid", payment_method_types: ["card"],
      amount_total: 100, currency: "usd", client_reference_id: ORDER,
      payment_intent: "pi_synthetic1", metadata: {
        order_id: ORDER, attempt_id: ATTEMPT, order_kind: "appointment", ...metadata,
      },
      customer_details: { email: "synthetic@example.invalid" },
      ...session,
    }},
    ...event,
  };
}
const signature = (raw, timestamp = NOW, secret = SECRET) =>
  createHmac("sha256", secret).update(String(timestamp) + ".").update(raw).digest("hex");

function request(body, options = {}) {
  const raw = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
  const timestamp = options.timestamp ?? NOW;
  const header = options.header === undefined
    ? "t=" + timestamp + ",v1=" + signature(raw, timestamp, options.secret ?? SECRET)
    : options.header;
  const headers = new Headers();
  if (header !== null) headers.set("Stripe-Signature", header);
  return new Request("https://example.invalid/webhook", {
    method: options.method ?? "POST",
    headers,
    ...(options.method === "GET" ? {} : { body: raw }),
  });
}

async function check(body, expectedStatus, expectedOutcome, options = {}, expectedCalls = 0) {
  const calls = [];
  const response = await handleSandboxWebhook(request(body, options), options.configSecret ?? SECRET,
    async (input) => { calls.push(input); if (options.dbError) throw new Error("private DB detail"); return options.outcome ?? "applied"; }, NOW);
  assert.equal(response.status, expectedStatus);
  assert.deepEqual(await response.json(), { outcome: expectedOutcome });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(calls.length, expectedCalls);
  return calls;
}

test("signed, paid Checkout: only minimal ledger fields are sent", async () => {
  const calls = await check(fixture(), 200, "applied", {}, 1);
  assert.deepEqual(calls[0], {
    p_event_id: "evt_synthetic1", p_provider_created_at: new Date((NOW-2)*1000).toISOString(),
    p_order_id: ORDER, p_attempt_id: ATTEMPT, p_order_kind: "appointment",
    p_session_id: "cs_test_synthetic1", p_payment_intent_id: "pi_synthetic1",
    p_amount_cents: 100, p_currency: "usd", p_livemode: false,
  });
});
test("gift event with direct account context", async () => {
  await check(fixture({ account: ACCOUNT, context: ACCOUNT }, {}, { order_kind: "gift" }), 200, "applied", {}, 1);
});
test("Unicode bytes and exact JSON whitespace are accepted when signed", async () => {
  const raw = JSON.stringify(fixture({}, { customer_details: { name: "Prueba á 🌿" } }), null, 2);
  await check(raw, 200, "applied", {}, 1);
});
test("the raw signature rejects even whitespace-only changes", async () => {
  const raw = JSON.stringify(fixture());
  await check(raw + " ", 400, "invalid_signature", { header: "t=" + NOW + ",v1=" + signature(raw) });
});
test("multiple v1 signatures accept the valid one, ignore v0/debug fields", async () => {
  const raw = JSON.stringify(fixture());
  await check(raw, 200, "applied", { header: "t=" + NOW + ",v0=fake,v1=" + "0".repeat(64) +
    ",destination=ed_fake,v1=" + signature(raw) }, 1);
});
for (const [name, options, status, outcome] of [
  ["missing header", { header: null }, 400, "invalid_signature"],
  ["wrong secret", { secret: "whsec_OTHER" }, 400, "invalid_signature"],
  ["old signature", { timestamp: NOW-301 }, 400, "invalid_signature"],
  ["future signature", { timestamp: NOW+301 }, 400, "invalid_signature"],
  ["v0 only", { header: "t=" + NOW + ",v0=" + "0".repeat(64) }, 400, "invalid_signature"],
  ["duplicate timestamp", { header: "t=" + NOW + ",t=" + NOW + ",v1=" + "0".repeat(64) }, 400, "invalid_signature"],
  ["wrong scheme", { header: "t=" + NOW + ",v2=" + "0".repeat(64) }, 400, "invalid_signature"],
  ["malformed hex", { header: "t=" + NOW + ",v1=nothex" }, 400, "invalid_signature"],
  ["oversized header", { header: "t=" + NOW + ",v1=" + "0".repeat(9000) }, 400, "invalid_signature"],
  ["test secret missing", { configSecret: "" }, 503, "configuration_missing"],
  ["API key used instead of signing secret", { configSecret: "sk_test_fake" }, 503, "configuration_missing"],
  ["wrong method", { method: "GET" }, 405, "method_not_allowed"],
]) test(name, async () => check(fixture(), status, outcome, options));
test("five-minute timestamp boundary accepted", async () => check(fixture(), 200, "applied", { timestamp: NOW-300 }, 1));
test("oversized raw body", async () => check("x".repeat(1024*1024+1), 413, "body_too_large"));
test("signed invalid JSON", async () => check("{broken", 400, "invalid_event"));
test("signed invalid UTF-8", async () => check(new Uint8Array([0xc3,0x28]), 400, "invalid_event"));

for (const [name, changes] of Object.entries({
  "live event": { livemode: true },
  "missing live mode": { livemode: undefined },
  "wrong account": { account: "acct_other" },
  "wrong context": { context: "acct_other" },
  "wrong version": { api_version: "2026-12-16.endive" },
  "wrong event object": { object: "checkout.session" },
  "malformed event ID": { id: "bad" },
  "invalid event date": { created: 9999999999999999 },
})) test("reject " + name, async () => check(fixture(changes), 400, "invalid_event"));

for (const [name, changes] of Object.entries({
  "live session": { livemode: true },
  "live session ID": { id: "cs_live_fake" },
  "subscription": { mode: "subscription" },
  "open status": { status: "open" },
  "incorrect object": { object: "payment_intent" },
  "invalid payment status": { payment_status: "other" },
  "missing method list": { payment_method_types: undefined },
  "other method list": { payment_method_types: ["card","us_bank_account"] },
  "wrong currency": { currency: "eur" },
  "amount not integer": { amount_total: 100.5 },
  "amount below minimum": { amount_total: 49 },
  "amount above maximum": { amount_total: 1000001 },
  "wrong reference": { client_reference_id: "different" },
  "missing PaymentIntent": { payment_intent: null },
  "invalid PaymentIntent": { payment_intent: "cs_test_wrong" },
  "missing metadata": { metadata: null },
  "partial correlation": { metadata: { order_id: ORDER } },
})) test("reject " + name, async () => check(fixture({}, changes), 400, "invalid_checkout"));
for (const [name, changes] of Object.entries({
  "bad UUID": { attempt_id: "nope" },
  "wrong order kind": { order_kind: "subscription" },
})) test("reject " + name, async () => check(fixture({}, {}, changes), 400, "invalid_checkout"));
test("unpaid session is never fulfilled", async () => check(fixture({}, { payment_status: "unpaid" }), 200, "ignored"));
test("no-payment-required session is never fulfilled", async () => check(fixture({}, { payment_status: "no_payment_required" }), 200, "ignored"));
test("unrelated signed Checkout ignored", async () => check(fixture({}, { metadata: {} }), 200, "ignored"));
test("PaymentIntent event ignored", async () => check(fixture({ type: "payment_intent.succeeded" }), 200, "ignored"));
test("delayed/refund events not handled by this contract", async () => {
  await check(fixture({ type: "checkout.session.async_payment_succeeded" }), 200, "ignored");
  await check(fixture({ type: "charge.refunded" }), 200, "ignored");
});
for (const outcome of ["duplicate","review","ignored"]) test("durably acknowledged ledger outcome " + outcome, async () =>
  check(fixture(), 200, outcome, { outcome }, 1));
test("database failure is retryable and not acknowledged", async () => check(fixture(), 503, "ledger_unavailable", { dbError: true }, 1));
test("invalid ledger response is retryable", async () => check(fixture(), 503, "ledger_unavailable", { outcome: "unexpected" }, 1));

const sql = name => readFileSync(new URL("../../supabase/drafts/" + name, import.meta.url), "utf8");
const applySql = "select public.sg_test_apply_checkout_paid($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as outcome";
const values = input => [input.p_event_id,input.p_provider_created_at,input.p_order_id,input.p_attempt_id,
  input.p_order_kind,input.p_session_id,input.p_payment_intent_id,input.p_amount_cents,input.p_currency,input.p_livemode];

test("signed webhooks against actual isolated PostgreSQL ledger", async t => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
    await db.exec(sql("stripe_sandbox_ledger.sql"));
    await db.exec(sql("stripe_sandbox_webhook.sql"));
    await db.exec("set role service_role");
    const apply = async input => (await db.query(applySql, values(input))).rows[0].outcome;
    const getAttempt = async id => (await db.query("select * from public.stripe_test_attempts where id=$1",[id])).rows[0];
    const getEvent = async id => (await db.query("select * from public.stripe_test_events where event_id=$1",[id])).rows[0];
    const freshId = prefix => prefix + randomUUID().replaceAll("-","");
    const seed = async (status = "pending", kind = "appointment") => {
      const order = (await db.query("insert into public.stripe_test_orders(kind,title,amount_cents) values($1,'Synthetic only',100) returning id",[kind])).rows[0];
      const attempt = (await db.query("select id from public.sg_test_claim_checkout($1)",[order.id])).rows[0];
      const sessionId = freshId("cs_test_");
      const pi = freshId("pi_");
      if (status !== "creating") await db.query("update public.stripe_test_attempts set status=$1,stripe_session_id=$2 where id=$3",[status,sessionId,attempt.id]);
      return { orderId:order.id, attemptId:attempt.id, sessionId, pi, kind };
    };
    const eventFor = (f, eventId=freshId("evt_"), changes={}, metaChanges={}) =>
      fixture({ id:eventId }, { id:f.sessionId, payment_intent:f.pi, client_reference_id:f.orderId, ...changes },
        { order_id:f.orderId, attempt_id:f.attemptId, order_kind:f.kind, ...metaChanges });
    const deliver = async (event, outcome, status=200) => {
      const res = await handleSandboxWebhook(request(event), SECRET, apply, NOW);
      assert.equal(res.status,status);
      assert.deepEqual(await res.json(),{outcome});
    };

    let paid;
    await t.test("valid signature marks exactly one attempt paid and records event", async () => {
      paid = await seed();
      const event = eventFor(paid);
      await deliver(event,"applied");
      const row = await getAttempt(paid.attemptId);
      assert.equal(row.status,"paid");
      assert.equal(row.stripe_payment_intent_id,paid.pi);
      assert.equal(row.paid_at.toISOString(),new Date((NOW-2)*1000).toISOString());
      assert.equal((await getEvent(event.id)).outcome,"applied");
      assert.equal((await db.query("select id from public.sg_test_claim_checkout($1)",[paid.orderId])).rows[0].id,paid.attemptId);
      await deliver(event,"duplicate");
      assert.equal((await db.query("select count(*)::int n from public.stripe_test_events where event_id=$1",[event.id])).rows[0].n,1);
      const replay = eventFor(paid);
      await deliver(replay,"ignored");
      assert.equal((await getEvent(replay.id)).outcome,"ignored");
      assert.equal((await getAttempt(paid.attemptId)).paid_at.toISOString(),row.paid_at.toISOString());
    });
    await t.test("valid gift payment succeeds", async () => {
      const f = await seed("pending","gift");
      await deliver(eventFor(f),"applied");
      assert.equal((await getAttempt(f.attemptId)).status,"paid");
    });
    await t.test("failed card can later complete same bound session", async () => {
      const f = await seed("failed");
      await deliver(eventFor(f),"applied");
      assert.equal((await getAttempt(f.attemptId)).status,"paid");
    });
    await t.test("session binding race: retry without recording receipt, then apply", async () => {
      const f = await seed("creating");
      const event = eventFor(f);
      await deliver(event,"ledger_unavailable",503);
      assert.equal(await getEvent(event.id),undefined);
      assert.equal((await getAttempt(f.attemptId)).status,"creating");
      await db.query("update public.stripe_test_attempts set status='pending',stripe_session_id=$1 where id=$2",[f.sessionId,f.attemptId]);
      await deliver(event,"applied");
      assert.equal((await getAttempt(f.attemptId)).status,"paid");
    });
    for (const [name, changes, meta] of [
      ["altered amount",{amount_total:200},{}],
      ["unbound session",{id:"cs_test_different"},{}],
      ["wrong order kind",{}, {order_kind:"gift"}],
      ["wrong attempt",{}, {attempt_id:randomUUID()}],
    ]) await t.test(name + " recorded for review without payment", async () => {
      const f = await seed();
      const e = eventFor(f,freshId("evt_"),changes,meta);
      await deliver(e,"review");
      assert.equal((await getAttempt(f.attemptId)).status,"pending");
      assert.equal((await getEvent(e.id)).outcome,"review");
      assert.equal((await getEvent(e.id)).order_id,f.orderId);
      if (name === "wrong attempt") assert.equal((await getEvent(e.id)).attempt_id,null);
      await assert.rejects(db.query("select id from public.sg_test_claim_checkout($1)",[f.orderId]), /TEST_PAYMENT_REVIEW_REQUIRED/);
    });
    await t.test("unknown order is durable review with no fixture mutation", async () => {
      const f = await seed();
      const e = eventFor({...f,orderId:randomUUID()});
      await deliver(e,"review");
      assert.equal((await getEvent(e.id)).attempt_id,null);
      assert.equal((await getEvent(e.id)).order_id,null);
      assert.equal((await getAttempt(f.attemptId)).status,"pending");
    });
    await t.test("wrong PaymentIntent on already-paid order is review", async () => {
      const e = eventFor({...paid,pi:freshId("pi_")});
      await deliver(e,"review");
      assert.equal((await getAttempt(paid.attemptId)).stripe_payment_intent_id,paid.pi);
    });
    await t.test("reused PaymentIntent on another order is review, atomic rollback", async () => {
      const f = await seed();
      const e = eventFor({...f,pi:paid.pi});
      await deliver(e,"review");
      assert.equal((await getAttempt(f.attemptId)).stripe_payment_intent_id,null);
      assert.equal((await getAttempt(f.attemptId)).status,"pending");
      assert.equal((await getEvent(e.id)).outcome,"review");
    });
    await t.test("late paid event on expired or cancelled attempts is review", async () => {
      for (const status of ["expired","cancelled"]) {
        const f = await seed(status);
        await deliver(eventFor(f),"review");
        assert.equal((await getAttempt(f.attemptId)).status,status);
        await assert.rejects(db.query("select id from public.sg_test_claim_checkout($1)",[f.orderId]), /TEST_PAYMENT_REVIEW_REQUIRED/);
        assert.equal((await db.query("select count(*)::int n from public.stripe_test_attempts where order_id=$1",[f.orderId])).rows[0].n,1);
      }
    });
    await t.test("replay does not undo a refund", async () => {
      for (const [status, amount] of [["partially_refunded",30],["refunded",100]]) {
        await db.query("update public.stripe_test_attempts set status=$1,refunded_cents=$2 where id=$3",[status,amount,paid.attemptId]);
        await deliver(eventFor(paid),"ignored");
        const row = await getAttempt(paid.attemptId);
        assert.equal(row.status,status);
        assert.equal(row.refunded_cents,amount);
      }
    });
    await t.test("same event ID must not pay a different order", async () => {
      const first = await seed();
      const other = await seed();
      const e = eventFor(first);
      await deliver(e,"applied");
      await deliver(eventFor(other,e.id),"duplicate");
      assert.equal((await getAttempt(other.attemptId)).status,"pending");
    });
    await t.test("invalid signature never writes to ledger", async () => {
      const f = await seed();
      const e = eventFor(f);
      const res = await handleSandboxWebhook(request(e,{secret:"whsec_WRONG"}),SECRET,apply,NOW);
      assert.equal(res.status,400);
      assert.equal(await getEvent(e.id),undefined);
      assert.equal((await getAttempt(f.attemptId)).status,"pending");
    });
    await t.test("direct RPC rejects live and invalid currency, public roles cannot execute", async () => {
      const f = await seed();
      const args = [freshId("evt_"),new Date(NOW*1000).toISOString(),f.orderId,f.attemptId,
        f.kind,f.sessionId,f.pi,100,"usd",false];
      await assert.rejects(db.query(applySql,[...args.slice(0,9),true]), /INVALID_TEST_WEBHOOK/);
      await assert.rejects(db.query(applySql,[...args.slice(0,8),"eur",false]), /INVALID_TEST_WEBHOOK/);
      for (const role of ["anon","authenticated"]) {
        await db.exec("reset role; set role " + role);
        await assert.rejects(db.query(applySql,args), /permission denied/);
      }
      await db.exec("reset role; set role service_role");
      assert.equal((await getAttempt(f.attemptId)).status,"pending");
    });
  } finally {
    await db.close();
  }
});
