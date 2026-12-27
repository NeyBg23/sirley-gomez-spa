import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runSandboxSmoke } from "./sandbox-smoke.mjs";

const KEY = "sk_test_SYNTHETIC_ONLY";
const ACCOUNT = "acct_1UjkPlQ3GRVwfYIA";

function provider(options = {}) {
  const calls = [];
  let session;
  let posts = 0;
  const send = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + KEY);
    if (url.endsWith("/account")) return Response.json({
      object: "account", id: options.account ?? ACCOUNT,
    }, { status: options.accountStatus ?? 200 });
    if (url.endsWith("/balance")) return Response.json({
      object: "balance", livemode: options.livemode ?? false,
    });
    if (init.method === "POST") {
      posts++;
      if (options.postError) throw new Error("fake network failure");
      const body = new URLSearchParams(init.body);
      // Mimic Endive's rejection of the removed parameter.
      assert.equal(body.has("payment_method_types[0]"), false);
      assert.equal(body.get("allowed_payment_method_types[0]"), "card");
      if (!session || options.duplicate) {
        session = {
          object: "checkout.session", id: "cs_test_mock" + posts,
          url: "https://checkout.stripe.com/c/pay/cs_test_mock" + posts,
          expires_at: Math.floor(Date.now()/1000) + 3600,
          amount_total: Number(body.get("line_items[0][price_data][unit_amount]")),
          currency: body.get("line_items[0][price_data][currency]"),
          mode: body.get("mode"), livemode: false, status: "open", payment_status: "unpaid",
          payment_method_types: ["card"],
          client_reference_id: body.get("client_reference_id"),
          metadata: {
            order_kind: body.get("metadata[order_kind]"),
            order_id: body.get("metadata[order_id]"),
            attempt_id: body.get("metadata[attempt_id]"),
          },
        };
      }
      return Response.json(session);
    }
    assert.equal(url, "https://api.stripe.com/v1/checkout/sessions/" + session.id);
    return Response.json({ ...session, ...options.readback }, { status: options.readbackStatus ?? 200 });
  };
  return { send, calls };
}

test("successful account and mode checks, exact replay and readback", async () => {
  const fake = provider();
  const logs = [];
  const result = await runSandboxSmoke(KEY, fake.send, (line) => logs.push(line));
  assert.equal(result.id, "cs_test_mock1");
  assert.deepEqual(fake.calls.map(c => c.init.method), ["GET", "GET", "POST", "POST", "GET"]);
  const [first, second] = fake.calls.slice(2, 4);
  assert.equal(new Headers(first.init.headers).get("idempotency-key"),
    new Headers(second.init.headers).get("idempotency-key"));
  assert.equal(String(first.init.body), String(second.init.body));
  const body = new URLSearchParams(first.init.body);
  assert.equal(body.get("line_items[0][price_data][unit_amount]"), "100");
  assert.equal(new URL(body.get("success_url")).origin, "https://example.com");
  assert.ok(logs.includes("SANDBOX_CHECKOUT_SMOKE=PASS"));
  assert.ok(logs.includes("PAYMENT_STATUS=unpaid"));
  assert.ok(logs.every(line => !line.includes(KEY) && !line.includes("https://")));
});

for (const key of ["sk_live_fake", "pk_test_fake", "sk_test_", undefined]) test("reject invalid key before any requests: " + String(key), async () => {
  const fake = provider();
  await assert.rejects(runSandboxSmoke(key, fake.send), { message: "TEST_KEY_MISSING_OR_INVALID" });
  assert.equal(fake.calls.length, 0);
});

for (const [name, options, code, count] of [
  ["wrong account", { account: "acct_other" }, "UNEXPECTED_STRIPE_ACCOUNT", 1],
  ["bad account response", { accountStatus: 401 }, "ACCOUNT_CHECK_FAILED", 1],
  ["live balance", { livemode: true }, "NOT_SANDBOX", 2],
  ["ambiguous POST", { postError: true }, "STRIPE_CHECKOUT_UNAVAILABLE", 3],
  ["duplicate session", { duplicate: true }, "IDEMPOTENCY_MISMATCH", 4],
  ["altered amount on readback", { readback: { amount_total: 200 } }, "SESSION_VERIFICATION_FAILED", 5],
  ["paid on readback", { readback: { payment_status: "paid" } }, "SESSION_VERIFICATION_FAILED", 5],
  ["missing card on readback", { readback: { payment_method_types: [] } }, "SESSION_VERIFICATION_FAILED", 5],
  ["wrong metadata", { readback: { metadata: {} } }, "SESSION_VERIFICATION_FAILED", 5],
  ["live readback", { readback: { livemode: true } }, "SESSION_VERIFICATION_FAILED", 5],
  ["failed readback", { readbackStatus: 500 }, "SESSION_RETRIEVAL_FAILED", 5],
]) test("stop on " + name, async () => {
  const fake = provider(options);
  const logs = [];
  await assert.rejects(runSandboxSmoke(KEY, fake.send, line => logs.push(line)), { message: code });
  assert.equal(fake.calls.length, count);
  assert.ok(!logs.includes("SANDBOX_CHECKOUT_SMOKE=PASS"));
});

test("CLI without explicit flag stops without reading input", () => {
  const script = fileURLToPath(new URL("./sandbox-smoke.mjs", import.meta.url));
  const proc = spawnSync(process.execPath, [script], { input: "", encoding: "utf8" });
  assert.equal(proc.status, 1);
  assert.match(proc.stderr, /STOP: use the documented/);
});
test("CLI private stdin rejects live key before networking and does not print it", () => {
  const script = fileURLToPath(new URL("./sandbox-smoke.mjs", import.meta.url));
  const fakeLive = "sk_live_NOT_A_REAL_KEY";
  const proc = spawnSync(process.execPath, [script, "--create"], {
    input: fakeLive + "\n", encoding: "utf8",
  });
  assert.equal(proc.status, 1);
  assert.match(proc.stderr, /SANDBOX_CHECKOUT_SMOKE=FAIL:TEST_KEY_MISSING_OR_INVALID/);
  assert.ok(!(proc.stdout + proc.stderr).includes(fakeLive));
});
