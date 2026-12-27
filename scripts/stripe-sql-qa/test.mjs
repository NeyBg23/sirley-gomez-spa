// Runs only ephemeral PostgreSQL in memory; no network or Supabase credentials.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const db = new PGlite();
const sql = name => readFileSync(new URL('../../supabase/drafts/' + name, import.meta.url), 'utf8');
try {
  console.log((await db.query('select version()')).rows[0].version);
  await db.exec(`create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
  await db.exec(sql('stripe_sandbox_ledger.sql'));
  const { rows: tables } = await db.query(`select relname, relrowsecurity from pg_class
    where relnamespace = 'public'::regnamespace and relname in
    ('stripe_test_orders','stripe_test_attempts','stripe_test_events') order by relname`);
  assert.equal(tables.length, 3);
  assert.ok(tables.every(t => t.relrowsecurity));
  console.log('SCHEMA_AND_RLS=PASS');
  await db.exec(sql('stripe_sandbox_ledger.test.sql'), { onNotice: n => console.log(n.message) });
  console.log('SQL_CONTRACT=PASS');
  await db.exec('begin; set local role service_role;');
  const { rows: [f] } = await db.query("insert into public.stripe_test_orders(kind,title,amount_cents) values ('gift','Synthetic gift',2500) returning id");
  const a = (await db.query('select id from public.sg_test_claim_checkout($1)', [f.id])).rows[0];
  const b = (await db.query('select id from public.sg_test_claim_checkout($1)', [f.id])).rows[0];
  assert.equal(a.id,b.id);
  await db.exec('rollback');
  console.log('SERVICE_ROLE_CLAIM=PASS');
  const { rows: [counts] } = await db.query(`select
    (select count(*)::integer from public.stripe_test_orders) as orders,
    (select count(*)::integer from public.stripe_test_attempts) as attempts,
    (select count(*)::integer from public.stripe_test_events) as events`);
  assert.deepEqual(counts, {orders:0,attempts:0,events:0});
  console.log('ROLLBACK=PASS');
  console.log('ISOLATED_SQL_CONTRACT=PASS');
} catch (error) {
  console.error(error.message, error.code ?? '', error.detail ?? '', error.where ?? '');
  process.exitCode = 1;
} finally {
  await db.close();
}
