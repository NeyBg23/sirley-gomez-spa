// Native multi-connection PostgreSQL QA: never accepts a database URL or Stripe key.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import { runBookingContract } from "./booking-contract.mjs";
import { runBookingAdapterContract } from "./booking-adapter-contract.mjs";

const root = await mkdtemp(join(tmpdir(), "sirley-stripe-native-qa-"));
const dataDir = join(root, "pgdata");
const clients = [];
let cluster;
let started = false;
let complete = false;
let count = 0;
const recentLogs = [];

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return port;
}
const queryOne = async (client, sql, args = []) => (await client.query(sql, args)).rows[0];
const token = prefix => prefix + randomBytes(12).toString("hex");
const check = (name) => { count++; console.log(name + "=PASS"); };

try {
  const port = await freePort();
  cluster = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: "stripe_qa_admin",
    password: randomBytes(32).toString("hex"),
    authMethod: "scram-sha-256",
    persistent: true,
    createPostgresUser: false,
    autoRehydrateSymlinks: true,
    initdbFlags: ["--encoding=UTF8", "--no-sync"],
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "max_connections=10"],
    onLog: message => {
      recentLogs.push(String(message).trim());
      if (recentLogs.length > 12) recentLogs.shift();
    },
    onError: () => {},
  });
  await cluster.initialise();
  await cluster.start();
  started = true;

  const connect = async () => {
    const client = cluster.getPgClient("postgres", "127.0.0.1");
    clients.push(client);
    await client.connect();
    const info = await queryOne(client, `select pg_backend_pid() as pid,
      host(inet_server_addr()) as host, inet_server_port() as port,
      current_setting('data_directory') as directory, current_user as username,
      current_setting('server_version_num')::int as version`);
    assert.equal(await realpath(info.directory), await realpath(dataDir), "Unexpected database directory");
    assert.equal(info.host, "127.0.0.1");
    assert.equal(info.port, port);
    assert.equal(info.username, "stripe_qa_admin");
    assert.ok(info.version >= 170000 && info.version < 180000, "Expected PostgreSQL 17");
    await client.query("set statement_timeout='15s'; set lock_timeout='10s'; set default_transaction_isolation='read committed'");
    return { client, pid: info.pid, version: info.version };
  };

  const owner = await connect();
  const left = await connect();
  const right = await connect();
  const o = owner.client, a = left.client, b = right.client;
  assert.equal(new Set([owner.pid, left.pid, right.pid]).size, 3);
  console.log("NATIVE_POSTGRES_VERSION_NUM=" + owner.version);
  check("ISOLATED_LOOPBACK_CLUSTER");
  check("THREE_DISTINCT_BACKENDS");

  await o.query("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls");
  for (const sql of ["stripe_sandbox_ledger.sql", "stripe_sandbox_webhook.sql"]) {
    await o.query(await readFile(new URL("../../supabase/drafts/" + sql, import.meta.url), "utf8"));
  }
  for (const c of [a,b]) {
    await c.query("set role service_role");
    assert.equal((await queryOne(c, "select current_user as role")).role, "service_role");
  }
  check("DRAFTS_AND_SERVICE_ROLE");

  const claim = (client, order) => queryOne(client,
    "select id,status from public.sg_test_claim_checkout($1)", [order]);
  const newOrder = async () => {
    const id = randomUUID();
    await a.query("insert into public.stripe_test_orders(id,kind,title,amount_cents) values($1,'appointment','Synthetic native QA',100)", [id]);
    return id;
  };
  const fixture = async (bind = true) => {
    const order = await newOrder();
    const attempt = (await claim(a, order)).id;
    const f = { order, attempt, session: token("cs_test_"), pi: token("pi_"), event: token("evt_") };
    if (bind) await bindSession(a, f);
    return f;
  };
  const bindSession = (client, f) => client.query(
    "update public.stripe_test_attempts set status='pending',stripe_session_id=$1,session_expires_at=now()+interval '1 hour' where id=$2",
    [f.session, f.attempt]);
  const apply = async (client, f, overrides = {}) => {
    const x = { ...f, ...overrides };
    return (await queryOne(client,
      "select public.sg_test_apply_checkout_paid($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result",
      [x.event, new Date(), x.order, x.attempt, "appointment", x.session, x.pi, x.amount ?? 100, "usd", false])).result;
  };
  const readAttempt = f => queryOne(o, "select status,stripe_payment_intent_id from public.stripe_test_attempts where id=$1", [f.attempt]);
  const receipts = async f => (await o.query(
    "select event_id,outcome from public.stripe_test_events where order_id=$1 order by event_id", [f.order])).rows;
  const assertPaid = async f => {
    const row = await readAttempt(f);
    assert.equal(row.status, "paid");
    assert.equal(row.stripe_payment_intent_id, f.pi);
  };

  // Prove blocking against a real backend, not merely Promise.all or sleeps.
  async function waitForBlock() {
    for (let i=0; i<150; i++) {
      const row = await queryOne(o, "select $1::int = any(pg_blocking_pids($2::int)) as blocked", [left.pid, right.pid]);
      if (row.blocked) return;
      await delay(30);
    }
    throw new Error("Expected independent backend to wait on the other transaction");
  }
  async function race(first, second, finish = "commit") {
    await a.query("begin");
    let pending;
    try {
      const firstResult = await first();
      pending = second().then(value => ({ value }), error => ({ error }));
      await waitForBlock();
      await a.query(finish);
      const result = await pending;
      return { firstResult, ...result };
    } finally {
      await a.query("rollback").catch(() => {});
      if (pending) await pending;
    }
  }
  function outcome(result, expected) {
    assert.ifError(result.error);
    assert.equal(result.value, expected);
  }

  {
    const order = await newOrder();
    const r = await race(() => claim(a, order), () => claim(b, order));
    assert.ifError(r.error);
    assert.equal(r.firstResult.id, r.value.id);
    assert.equal(r.value.status, "creating");
    assert.equal((await queryOne(o, "select count(*)::int as n from public.stripe_test_attempts where order_id=$1",[order])).n,1);
    check("CONCURRENT_CLAIM_SINGLE_ATTEMPT");
  }
  {
    const f = await fixture();
    const r = await race(() => apply(a,f), () => apply(b,f));
    assert.equal(r.firstResult,"applied"); outcome(r,"duplicate");
    await assertPaid(f); assert.deepEqual(await receipts(f),[{event_id:f.event,outcome:"applied"}]);
    check("CONCURRENT_SAME_EVENT_SINGLE_PAYMENT");
  }
  {
    const f = await fixture(), event = token("evt_");
    const r = await race(() => apply(a,f), () => apply(b,f,{event}));
    assert.equal(r.firstResult,"applied"); outcome(r,"ignored");
    await assertPaid(f);
    assert.deepEqual((await receipts(f)).map(x=>x.outcome).sort(),["applied","ignored"]);
    check("CONCURRENT_DISTINCT_EVENTS_SAME_SESSION");
  }
  {
    const f = await fixture(), g = await fixture();
    const r = await race(() => apply(a,f), () => apply(b,g,{event:f.event}));
    assert.equal(r.firstResult,"applied"); outcome(r,"duplicate");
    await assertPaid(f);
    assert.equal((await readAttempt(g)).status,"pending");
    assert.equal((await receipts(g)).length,0);
    check("CONCURRENT_EVENT_ID_ACROSS_ORDERS");
  }
  {
    const f = await fixture(), g = await fixture();
    const r = await race(() => apply(a,f), () => apply(b,g,{pi:f.pi}));
    assert.equal(r.firstResult,"applied"); outcome(r,"review");
    await assertPaid(f);
    assert.equal((await readAttempt(g)).status,"pending");
    assert.deepEqual(await receipts(g),[{event_id:g.event,outcome:"review"}]);
    await assert.rejects(claim(b,g.order), e=>e.code==="P0001" && e.message==="TEST_PAYMENT_REVIEW_REQUIRED");
    check("CONCURRENT_REUSED_INTENT_REVIEW");
  }
  {
    const f = await fixture(false);
    await assert.rejects(apply(b,f),e=>e.code==="P0001" && e.message==="TEST_CHECKOUT_NOT_READY");
    assert.equal((await receipts(f)).length,0);
    const r = await race(() => bindSession(a,f), () => apply(b,f));
    outcome(r,"applied");
    await assertPaid(f);
    assert.deepEqual(await receipts(f),[{event_id:f.event,outcome:"applied"}]);
    check("BINDING_RACE_RETRY_AFTER_COMMIT");
  }
  {
    const f = await fixture();
    const r = await race(() => apply(a,f), () => apply(b,f), "rollback");
    assert.equal(r.firstResult,"applied"); outcome(r,"applied");
    await assertPaid(f);
    assert.deepEqual(await receipts(f),[{event_id:f.event,outcome:"applied"}]);
    check("UNCOMMITTED_RECEIPT_ROLLBACK_RETRY");
  }
  {
    const f = await fixture();
    const r = await race(() => apply(a,f,{amount:101}), () => claim(b,f.order));
    assert.equal(r.firstResult,"review");
    assert.equal(r.error?.code,"P0001");
    assert.equal(r.error?.message,"TEST_PAYMENT_REVIEW_REQUIRED");
    assert.equal((await readAttempt(f)).status,"pending");
    assert.deepEqual(await receipts(f),[{event_id:f.event,outcome:"review"}]);
    check("REVIEW_RACE_BLOCKS_NEW_CLAIM");
  }
  await runBookingContract({o,a,b,race,check});
  await runBookingAdapterContract({o,a,b,race,check});
  complete = true;
} catch (err) {
  console.error("NATIVE_CONCURRENCY_ERROR",err?.message ?? "Cluster failed to start");
  if (!started) console.error(recentLogs.join("\n"));
  process.exitCode = 1;
} finally {
  for (const client of clients.reverse()) {
    await client.end().catch(() => { process.exitCode = 1; });
  }
  let safeToRemove = true;
  if (started) {
    try { await cluster.stop(); }
    catch { console.error("CLUSTER_STOP=FAIL"); process.exitCode=1; safeToRemove=false; }
  }
  // Only remove our exact fresh temporary root after stopping the server.
  // Never delete an active database or touch a configured DB.
  if (safeToRemove) {
    try { await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100}); check("TEMP_CLUSTER_REMOVED"); }
    catch { console.error("TEMP_CLUSTER_REMOVED=FAIL"); process.exitCode=1; }
  } else console.error("TEMP_CLUSTER_RETAINED_FOR_DIAGNOSIS");
}
if (complete && !process.exitCode) {
  console.log("NATIVE_CONCURRENCY_CHECKS=" + count);
  console.log("NATIVE_CONCURRENCY_QA=PASS");
} else {
  console.error("NATIVE_CONCURRENCY_QA=FAIL");
  process.exitCode=1;
}
