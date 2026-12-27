// Manual local QA: replay an already-paid, synthetic Stripe Sandbox event.
// No Stripe objects are created by this program. The only database is in memory.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { handleSandboxWebhook } from "../../supabase/functions/spa-api/stripe-webhook.ts";

const ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";
const VERSION = "2026-11-18.endive";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = (id, pattern) => typeof id === "string" && id.length <= 255 && pattern.test(id);
const isCard = (s) => Array.isArray(s?.payment_method_types) &&
  s.payment_method_types.length === 1 && s.payment_method_types[0] === "card";
const sql = name => readFileSync(new URL("../../supabase/drafts/" + name, import.meta.url), "utf8");
const applySql = "select public.sg_test_apply_checkout_paid($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as outcome";

async function getStripe(path, key, send, code) {
  try {
    const response = await send("https://api.stripe.com/v1/" + path, {
      method: "GET",
      headers: { Authorization: "Bearer " + key, "Stripe-Version": VERSION },
      redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
    return result;
  } catch {
    throw new Error(code);
  }
}

export async function startWebhookReplay({
  sessionId, stripeKey, signingSecret, send = fetch, report = () => {}, port = 4242,
}) {
  if (typeof stripeKey !== "string" || stripeKey.length > 512 || !/^sk_test_[A-Za-z0-9_]+$/.test(stripeKey))
    throw new Error("TEST_KEY_MISSING_OR_INVALID");
  if (typeof signingSecret !== "string" || signingSecret.length > 512 || !/^whsec_[A-Za-z0-9_]+$/.test(signingSecret))
    throw new Error("SIGNING_SECRET_MISSING_OR_INVALID");
  if (!isId(sessionId, /^cs_test_[A-Za-z0-9_]+$/)) throw new Error("INVALID_TEST_SESSION_ID");

  const a = await getStripe("account", stripeKey, send, "ACCOUNT_CHECK_FAILED");
  if (a.object !== "account" || a.id !== ACCOUNT) throw new Error("UNEXPECTED_STRIPE_ACCOUNT");
  report("ACCOUNT_MATCH=PASS");
  const b = await getStripe("balance", stripeKey, send, "MODE_CHECK_FAILED");
  if (b.object !== "balance" || b.livemode !== false) throw new Error("NOT_SANDBOX");
  report("SANDBOX_MODE=PASS");

  // Trust only the read-back of the exact prior smoke Checkout, not user-supplied
  // metadata. Refuse general/customer Sessions, even in the test account.
  const session = await getStripe("checkout/sessions/" + encodeURIComponent(sessionId), stripeKey, send, "SESSION_READBACK_FAILED");
  const meta = session.metadata;
  if (session.object !== "checkout.session" || session.id !== sessionId ||
      session.livemode !== false || session.mode !== "payment" || !isCard(session) ||
      session.status !== "complete" || session.payment_status !== "paid" ||
      session.amount_total !== 100 || session.currency !== "usd" ||
      session.success_url !== "https://example.com/payment/result?session_id={CHECKOUT_SESSION_ID}" ||
      session.cancel_url !== "https://example.com/payment/result?cancelled=1" ||
      !isId(session.payment_intent, /^pi_[A-Za-z0-9_]+$/) ||
      !Number.isSafeInteger(session.created) || session.created <= 0 ||
      !Number.isSafeInteger(session.expires_at) || session.expires_at <= session.created ||
      meta?.order_kind !== "appointment" || !isId(meta.order_id, UUID) ||
      !isId(meta.attempt_id, UUID) || session.client_reference_id !== meta.order_id)
    throw new Error("NOT_VERIFIED_SYNTHETIC_PAID_SESSION");
  report("PAID_SYNTHETIC_SESSION=PASS");

  // Discover the existing event only; never POST to Stripe or create a charge.
  const query = new URLSearchParams({
    type: "checkout.session.completed", "created[gte]": String(session.created), limit: "100",
  });
  const events = await getStripe("events?" + query, stripeKey, send, "EVENT_DISCOVERY_FAILED");
  if (events.object !== "list" || !Array.isArray(events.data)) throw new Error("EVENT_DISCOVERY_FAILED");
  const matches = events.data.filter(e => e?.object === "event" &&
    e.livemode === false && e.type === "checkout.session.completed" &&
    e.data?.object?.id === sessionId);
  if (matches.length !== 1 || events.has_more !== false) throw new Error("EVENT_DISCOVERY_NOT_UNIQUE");
  const event = matches[0];
  const snapshot = event.data.object;
  if (event.api_version !== VERSION || !isId(event.id, /^evt_[A-Za-z0-9_]+$/) ||
      snapshot.livemode !== false || snapshot.status !== "complete" ||
      snapshot.payment_status !== "paid" || snapshot.amount_total !== 100 ||
      snapshot.currency !== "usd" || snapshot.payment_intent !== session.payment_intent ||
      snapshot.client_reference_id !== meta.order_id || snapshot.metadata?.order_id !== meta.order_id ||
      snapshot.metadata?.attempt_id !== meta.attempt_id || snapshot.metadata?.order_kind !== meta.order_kind)
    throw new Error("EVENT_SNAPSHOT_MISMATCH");
  report("EXISTING_EVENT_FOUND=PASS");

  const db = new PGlite();
  let server;
  try {
    await db.exec(`create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;`);
    await db.exec(sql("stripe_sandbox_ledger.sql"));
    await db.exec(sql("stripe_sandbox_webhook.sql"));
    await db.exec("set role service_role");
    // A fresh isolated copy is seeded pending to prove the webhook transition.
    await db.query("insert into public.stripe_test_orders(id,kind,title,amount_cents) values($1,'appointment','Synthetic replay QA',100)", [meta.order_id]);
    await db.query(`insert into public.stripe_test_attempts(id,order_id,amount_cents,status,stripe_session_id,session_expires_at)
      values($1,$2,100,'pending',$3,to_timestamp($4))`, [meta.attempt_id,meta.order_id,sessionId,session.expires_at]);
    report("ISOLATED_LEDGER_PENDING=PASS");

    const apply = async input => {
      // Ignore other signed Stripe CLI deliveries; only this known fixture is tested.
      if (input.p_event_id !== event.id) return "ignored";
      if (input.p_order_id !== meta.order_id || input.p_attempt_id !== meta.attempt_id ||
          input.p_session_id !== sessionId || input.p_payment_intent_id !== session.payment_intent ||
          input.p_amount_cents !== 100 || input.p_currency !== "usd") throw new Error("READBACK_MISMATCH");
      const { rows: [r] } = await db.query(applySql, [
        input.p_event_id,input.p_provider_created_at,input.p_order_id,input.p_attempt_id,
        input.p_order_kind,input.p_session_id,input.p_payment_intent_id,input.p_amount_cents,input.p_currency,input.p_livemode,
      ]);
      if (r.outcome === "applied" || r.outcome === "duplicate") {
        const { rows: [state] } = await db.query(`select a.status, a.stripe_payment_intent_id,
          (select count(*)::int from public.stripe_test_events where event_id=$2 and outcome='applied') as event_count
          from public.stripe_test_attempts a where a.id=$1`, [meta.attempt_id,event.id]);
        if (state?.status !== "paid" || state.stripe_payment_intent_id !== session.payment_intent ||
            state.event_count !== 1) throw new Error("LEDGER_READBACK_MISMATCH");
        report(r.outcome === "applied" ? "WEBHOOK_APPLIED=PASS" : "WEBHOOK_DUPLICATE=PASS");
        report("LEDGER_STATUS=paid");
        report("LEDGER_EVENT_COUNT=1");
        report("WEBHOOK_REPLAY_QA=PASS");
      } else report("LEDGER_OUTCOME=" + r.outcome);
      return r.outcome;
    };

    server = createServer({ maxHeaderSize: 16384 }, async (req, res) => {
      try {
        if (req.url !== "/webhook") {
          res.writeHead(404); res.end(); return;
        }
        if (req.method !== "POST") {
          res.writeHead(405); res.end(); return;
        }
        const headers = new Headers();
        if (typeof req.headers["stripe-signature"] === "string")
          headers.set("stripe-signature",req.headers["stripe-signature"]);
        if (typeof req.headers["content-length"] === "string")
          headers.set("content-length",req.headers["content-length"]);
        // Streaming conversion preserves exact bytes and allows the handler's size limit.
        const request = new Request("http://127.0.0.1/webhook", {
          method: "POST", headers, body: Readable.toWeb(req), duplex: "half",
        });
        const response = await handleSandboxWebhook(request, signingSecret, apply);
        res.writeHead(response.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(await response.text());
        report("WEBHOOK_HTTP_STATUS=" + response.status);
      } catch {
        if (!res.headersSent) res.writeHead(503);
        res.end();
        report("WEBHOOK_HTTP_STATUS=503");
      }
    });
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    await new Promise((resolve,reject) => {
      server.once("error",reject);
      server.listen(port,"127.0.0.1",resolve);
    });
    const url = "http://127.0.0.1:" + server.address().port + "/webhook";
    report("LOCAL_LISTENER_READY=" + url);
    report("EVENT_ID=" + event.id);
    return {
      url, eventId:event.id,
      close: async () => {
        await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
        await db.close();
      },
    };
  } catch (error) {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await db.close();
    throw error;
  }
}

if (import.meta.main) {
  if (process.argv.length !== 4 || process.argv[2] !== "--replay" || process.stdin.isTTY) {
    console.error("STOP: use the documented private stdin input and --replay SESSION_ID.");
    process.exitCode = 1;
  } else {
    try {
      const lines = readFileSync(0,"utf8").trim().split(/\r?\n/);
      if (lines.length !== 2) throw new Error("EXPECTED_TWO_PRIVATE_KEYS");
      const qa = await startWebhookReplay({
        sessionId:process.argv[3], stripeKey:lines[0].trim(), signingSecret:lines[1].trim(),
        report:line => console.log(line),
      });
      console.log("In a third PowerShell, use the Stripe CLI to resend EVENT_ID. Keep this window open.");
      console.log("Run the same resend once more to check idempotency. Ctrl+C to discard the ledger.");
      let closing = false;
      process.on("SIGINT", async () => {
        if (closing) return;
        closing = true;
        await qa.close();
        console.log("ISOLATED_LEDGER_DISCARDED");
      });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LOCAL_REPLAY_UNAVAILABLE";
      console.error("WEBHOOK_REPLAY_QA=FAIL:" + code);
      process.exitCode = 1;
    }
  }
}
