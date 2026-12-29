// Isolated local end-to-end lab. No configured or external database is accepted.
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp,readFile,realpath,rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import EmbeddedPostgres from "embedded-postgres";
import { build } from "esbuild";
import { createBookingService } from "../../supabase/functions/spa-api/stripe-booking.ts";
import { fixture } from "./local-preview-fixture.ts";
import { approvalSchema,createApprovalGate } from "./approval-gate.mjs";
import { createManualLinkLab,labActor } from "./manual-link-lab.mjs";

export const ORIGIN="http://127.0.0.1:4242";
const HERE=fileURLToPath(new URL(".",import.meta.url));
const REPO=resolve(HERE,"../..");
const require=createRequire(import.meta.url);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sql=path=>readFile(new URL("../../"+path,import.meta.url),"utf8");
const one=async(c,q,args=[])=>(await c.query(q,args)).rows[0];
const safeJson=(res,status,data)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});res.end(JSON.stringify(data));};

async function freePort(){
  const s=createNetServer();
  await new Promise((ok,no)=>{s.once("error",no);s.listen(0,"127.0.0.1",ok);});
  const p=s.address().port;
  await new Promise((ok,no)=>s.close(err=>err?no(err):ok()));
  return p;
}
async function bundle(approvalRequired,manualLinkRequired,notificationsRequired,intakeRequired){
  const result=await build({entryPoints:[join(HERE,manualLinkRequired?"manual-link-entry.tsx":approvalRequired?"approval-preview-entry.tsx":"local-preview-entry.tsx")],absWorkingDir:REPO,
    bundle:true,platform:"browser",format:"iife",jsx:"automatic",write:false,minify:true,
    define:{"process.env.NODE_ENV":'"production"',QA_NOTIFICATIONS:JSON.stringify(notificationsRequired),QA_INTAKE:JSON.stringify(intakeRequired)},logLevel:"silent",
    plugins:[{name:"qa-local-resolve",setup(b){
      b.onResolve({filter:/^@\//},args=>b.resolve(resolve(REPO,args.path.slice(2)),{resolveDir:REPO,kind:args.kind}));
      b.onResolve({filter:/^next\/link$/},()=>({path:join(HERE,"local-link.tsx")}));
      b.onResolve({filter:/^(react|react-dom|lucide-react|zod)(\/.*)?$/},args=>({path:require.resolve(args.path)}));
    }}]});
  return result.outputFiles[0].text;
}
async function body(req){
  if(!String(req.headers["content-type"]??"").startsWith("application/json"))throw new Error("INVALID_REQUEST");
  const chunks=[];let count=0;
  for await(const chunk of req){count+=chunk.length;if(count>16384)throw new Error("INVALID_REQUEST");chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw new Error("INVALID_REQUEST");}
}
const html=`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>Sirley Gómez Spa – Local Sandbox</title><link rel="stylesheet" href="/qa.css"><script defer src="/qa.js"></script></head><body><div id="root"></div></body></html>`;
export async function startLocalPreview({secretKey,signingSecret,send=fetch,report=()=>{},approvalRequired=false,manualLinkRequired=false,notificationsRequired=false,intakeRequired=false}){
  assert.ok(!(approvalRequired&&manualLinkRequired));
  assert.ok(!notificationsRequired||manualLinkRequired);
  assert.ok(!intakeRequired||manualLinkRequired);
  assert.match(secretKey,/^sk_test_[A-Za-z0-9_]+$/);
  assert.match(signingSecret,/^whsec_[A-Za-z0-9_]+$/);
  const root=await mkdtemp(join(tmpdir(),"sirley-local-preview-")),dataDir=join(root,"pgdata");
  let cluster,server,started=false,shutting=false;
  const clients=new Set();
  const close=async()=>{
    if(shutting)return;shutting=true;
    if(server?.listening)await new Promise((ok,no)=>{server.close(e=>e?no(e):ok());server.closeAllConnections();});
    for(const c of clients)await c.end().catch(()=>{});
    if(started)await cluster.stop();
    await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});
    report("LOCAL_CLUSTER_REMOVED=PASS");
  };
  try{
    const port=await freePort();
    cluster=new EmbeddedPostgres({databaseDir:dataDir,port,user:"stripe_qa_admin",password:randomBytes(32).toString("hex"),
      authMethod:"scram-sha-256",persistent:true,createPostgresUser:false,autoRehydrateSymlinks:true,
      initdbFlags:["--encoding=UTF8","--no-sync"],postgresFlags:["-c","listen_addresses=127.0.0.1","-c","unix_socket_directories=","-c","max_connections=15"],
      onLog:()=>{},onError:()=>{}});
    await cluster.initialise();await cluster.start();started=true;
    const run=async(role,fn)=>{
      const c=cluster.getPgClient("postgres","127.0.0.1");clients.add(c);
      try{
        await c.connect();
        const g=await one(c,"select current_setting('data_directory') as dir, host(inet_server_addr()) as host, inet_server_port() as port");
        assert.equal(await realpath(g.dir),await realpath(dataDir));assert.equal(g.host,"127.0.0.1");assert.equal(g.port,port);
        await c.query("set statement_timeout='15s';set lock_timeout='10s';");
        if(role==="service")await c.query("set role service_role");
        return await fn(c);
      }finally{await c.end().catch(()=>{});clients.delete(c);}
    };
    await run("owner",async c=>{
      await c.query("create role anon nologin;create role authenticated nologin;create role service_role nologin bypassrls;create schema auth;create table auth.users(id uuid primary key);create schema extensions");
      await c.query("begin;\n"+await sql("supabase/migrations/20261024215716_spa_initial_schema.sql")+"\ncommit;");
      for(const f of ["stripe_sandbox_ledger.sql","stripe_sandbox_webhook.sql","stripe_sandbox_booking_holds.sql"])await c.query(await sql("supabase/drafts/"+f));
      await c.query("insert into public.site_content(key,payload) values('main',$1)",[fixture]);
      if(approvalRequired)await c.query(approvalSchema);
      if(manualLinkRequired){
        await c.query(await sql("supabase/drafts/stripe_sandbox_manual_approvals.sql"));
        if(notificationsRequired)await c.query(await sql("supabase/drafts/stripe_sandbox_notification_outbox.sql"));
        if(intakeRequired)await c.query(await sql("supabase/drafts/stripe_sandbox_public_intake.sql"));
        await c.query("insert into auth.users(id) values($1)",[labActor]);
        await c.query("insert into public.admins(user_id,email) values($1,'qa@example.com')",[labActor]);
      }
    });
    const q=(text,args=[])=>run("service",c=>one(c,text,args));
    const date=(await q("select ((now() at time zone 'America/New_York')::date+2)::text as d")).d;
    const ledger={
      async hold(r){await q("select * from public.sg_test_create_booking_hold($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [r.requestId,r.serviceId,r.date,r.start,r.customer,r.phone,r.email,r.locale,r.requesterHash,r.revision]);},
      async read(id){return (await q("select public.sg_test_read_booking_hold($1) as s",[id])).s;},
      async readOrder(order,attempt){return (await q("select public.sg_test_read_booking_order($1,$2) as s",[order,attempt])).s;},
      async bind(order,attempt,id,expiresAt){await q("select * from public.sg_test_bind_booking_checkout($1,$2,$3,$4)",[order,attempt,id,new Date(expiresAt*1000)]);},
      async paid(x){return (await q("select public.sg_test_apply_checkout_paid($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as r",
        [x.p_event_id,x.p_provider_created_at,x.p_order_id,x.p_attempt_id,x.p_order_kind,x.p_session_id,x.p_payment_intent_id,x.p_amount_cents,x.p_currency,x.p_livemode])).r;},
      async expired(x){return (await q("select public.sg_test_release_expired_booking($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as r",
        [x.p_event_id,x.p_provider_created_at,x.p_order_id,x.p_attempt_id,x.p_session_id,x.p_amount_cents,x.p_currency,x.p_status,x.p_payment_status,x.p_livemode])).r;}
    };
    const service=createBookingService(ledger,{secretKey,signingSecret,siteOrigin:ORIGIN,localQa:true},send);
    await service.verifyAccount();report("SANDBOX_ACCOUNT_AND_MODE=PASS");
    const js=await bundle(approvalRequired,manualLinkRequired,notificationsRequired,intakeRequired);
    const css=(await readFile(join(REPO,"app/globals.css"),"utf8")).replace(/^\s*@import[^\r\n]*$/gm,"");
    const hash=createHash("sha256").update("sirley-gomez-spa|0000000000").digest("hex");
    const manual=manualLinkRequired?createManualLinkLab({q,service,date,hash,report,notificationsRequired,intakeRequired}):null;
    const gate=approvalRequired?createApprovalGate({q,run,service,date,hash,report}):null;
    const counts=async()=>q(`select count(*) filter(where ap.status='confirmed')::int as confirmed,
      count(*) filter(where ap.status='cancelled')::int as expired,
      (select count(*)::int from public.stripe_test_events where outcome='applied' and event_type='checkout.session.completed') as paid_events
      from public.stripe_test_booking_holds h join public.appointments ap on ap.id=h.appointment_id`);
    server=createHttpServer({maxHeaderSize:16384},async(req,res)=>{
      try{
        if(req.headers.host!=="127.0.0.1:4242"){safeJson(res,403,{error:"FORBIDDEN"});return;}
        const url=new URL(req.url,ORIGIN),path=url.pathname;
        if(req.method==="POST"&&path==="/webhook"){
          const headers=new Headers();
          if(typeof req.headers["stripe-signature"]==="string")headers.set("stripe-signature",req.headers["stripe-signature"]);
          if(typeof req.headers["content-length"]==="string")headers.set("content-length",req.headers["content-length"]);
          const r=await service.webhook(new Request(ORIGIN+"/webhook",{method:"POST",headers,body:Readable.toWeb(req),duplex:"half"}));
          const data=await r.json();safeJson(res,r.status,data);
          report("WEBHOOK_HTTP_STATUS="+r.status);report("WEBHOOK_OUTCOME="+data.outcome);
          if(r.ok&&["applied","duplicate","review"].includes(data.outcome)){
            const state=await counts();report("BOOKING_CONFIRMED_COUNT="+state.confirmed);
            report("BOOKING_EXPIRED_COUNT="+state.expired);report("BOOKING_PAID_RECEIPTS="+state.paid_events);
            if(notificationsRequired)report("NOTIFICATION_CAPTURE_COUNT="+(await q("select count(*)::int as n from public.stripe_test_notification_outbox")).n);
          }
          return;
        }
        if(req.method==="GET"&&["/","/sandbox/booking","/payment/result",...(gate?["/sandbox/operator"]:[]),...(manual?["/admin/payments","/sandbox/payment"]:[]),...(intakeRequired?["/sandbox/request"]:[])].includes(path)){
          res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer",
            "Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"});
          res.end(html);return;
        }
        if(req.method==="GET"&&path==="/qa.js"){res.writeHead(200,{"Content-Type":"application/javascript","Cache-Control":"no-store"});res.end(js);return;}
        if(req.method==="GET"&&path==="/qa.css"){res.writeHead(200,{"Content-Type":"text/css","Cache-Control":"no-store"});res.end(css);return;}
        if(req.method==="GET"&&(path==="/api/sandbox/booking/availability"||(intakeRequired&&path==="/api/sandbox/intake/availability"))){
          if(path==="/api/sandbox/booking/availability"&&manual&&!manual.admin(req)){safeJson(res,403,{error:"UNAUTHORIZED"});return;}
          if(url.searchParams.get("serviceId")!=="qa-single"){safeJson(res,400,{error:"SERVICE_UNAVAILABLE"});return;}
          const slots=[];
          if(url.searchParams.get("date")===date){
            const busy=await run("service",async c=>(await c.query('select "start","end" from public.appointments where date=$1 and status<>\'cancelled\'',[date])).rows);
            for(let start=540;start+60<=1140;start+=15)if(!busy.some(b=>b.start<start+60&&b.end>start))
              slots.push(String(Math.floor(start/60)).padStart(2,"0")+":"+String(start%60).padStart(2,"0"));
          }
          safeJson(res,200,{slots,revision:1,timezone:"America/New_York"});return;
        }
        if(manual&&req.method==="POST"&&(path.startsWith("/api/sandbox/manual/")||path==="/api/qa/admin-signin"||(notificationsRequired&&path==="/api/qa/notifications")||(intakeRequired&&["/api/sandbox/intake/request","/api/sandbox/intake/status"].includes(path)))){
          if(req.headers.origin!==ORIGIN||req.headers["sec-fetch-site"]==="cross-site"){safeJson(res,403,{error:"FORBIDDEN"});return;}
          const d=await body(req);
          await manual.route({path,req,d,res,reply:(status,data)=>safeJson(res,status,data)});return;
        }
        if(gate&&req.method==="POST"&&path.startsWith("/api/qa/")){
          if(req.headers.origin!==ORIGIN||req.headers["sec-fetch-site"]==="cross-site"){safeJson(res,403,{error:"FORBIDDEN"});return;}
          const d=await body(req);
          await gate.route({path,req,d,reply:(status,data)=>safeJson(res,status,data)});return;
        }
        if(req.method==="POST"&&["/api/sandbox/booking/start","/api/sandbox/booking/status"].includes(path)){
          if(req.headers.origin!==ORIGIN||req.headers["sec-fetch-site"]==="cross-site"){safeJson(res,403,{error:"FORBIDDEN"});return;}
          const d=await body(req);
          if(!d||!uuid.test(d.requestId??"")){safeJson(res,400,{error:"INVALID_REQUEST"});return;}
          if(manual){safeJson(res,403,{error:"APPROVAL_REQUIRED"});return;}
          if(gate&&path.endsWith("start")){safeJson(res,403,{error:"APPROVAL_REQUIRED"});return;}
          if(path.endsWith("status")){
            if(gate&&(await gate.read(d.requestId))?.state!=="approved"){safeJson(res,403,{error:"APPROVAL_REQUIRED"});return;}
            const result=await service.getStatus(d.requestId);
            safeJson(res,result?200:404,result??{error:"NOT_FOUND"});return;
          }
          // Only known synthetic identity, catalog, day's slots, and 1 USD.
          if(d.serviceId!=="qa-single"||d.date!==date||d.revision!==1||d.customer!=="Cliente prueba"||
              d.phone!=="0000000000"||d.email!=="qa@example.com"||d.company!==""||
              !["es","en"].includes(d.locale)||!/^\d{2}:\d{2}$/.test(d.time??"")){
            safeJson(res,400,{error:"INVALID_REQUEST"});return;
          }
          const [hours,mins]=d.time.split(":").map(Number),start=hours*60+mins;
          if(start<540||start+60>1140||start%15!==0||mins>=60){safeJson(res,400,{error:"INVALID_REQUEST"});return;}
          const result=await service.start({requestId:d.requestId,serviceId:d.serviceId,date,start,customer:d.customer,
            phone:d.phone,email:d.email,locale:d.locale,requesterHash:hash,revision:1});
          safeJson(res,200,result);report("LOCAL_BOOKING_STATE="+result.state);return;
        }
        safeJson(res,404,{error:"NOT_FOUND"});
      }catch(e){
        const conflict=e?.code==="23P01";
        const mapped={TEST_APPROVAL_NOT_PENDING:"APPROVAL_NOT_PENDING",TEST_APPROVAL_LINK_UNAVAILABLE:"LINK_UNAVAILABLE",TEST_APPROVAL_UNAUTHORIZED:"UNAUTHORIZED",TEST_BOOKING_RATE_LIMIT:"RATE_LIMIT",TEST_BOOKING_REQUEST_CONFLICT:"BOOKING_REQUEST_CONFLICT",TEST_BOOKING_CATALOG_CHANGED:"CATALOG_CHANGED",TEST_BOOKING_SLOT_UNAVAILABLE:"SLOT_UNAVAILABLE",INVALID_TEST_BOOKING:"INVALID_REQUEST",INVALID_REQUEST:"INVALID_REQUEST"};
        const code=conflict?"SLOT_UNAVAILABLE":mapped[e?.message]??"BOOKING_UNAVAILABLE";
        if(!res.headersSent)safeJson(res,code==="BOOKING_UNAVAILABLE"?503:code==="RATE_LIMIT"?429:code==="INVALID_REQUEST"?400:409,{error:code});else res.end();
      }
    });
    server.requestTimeout=30000;server.headersTimeout=10000;
    await new Promise((ok,no)=>{server.once("error",no);server.listen(4242,"127.0.0.1",ok);});
    report("ISOLATED_POSTGRES=PASS");report("LOCAL_PREVIEW_READY="+ORIGIN+(manual?"/admin/payments":"/sandbox/booking?lang=es"));report("QA_DATE="+date);
    if(gate){report("APPROVAL_GATE=ON");report("OPERATOR_READY="+ORIGIN+"/sandbox/operator");}
    if(manual)report("ADMIN_LINK_GATE=ON");
    if(notificationsRequired)report("NOTIFICATIONS_SIMULATION=ON");
    if(intakeRequired){report("CUSTOMER_INTAKE_GATE=ON");report("CUSTOMER_READY="+ORIGIN+"/sandbox/request");}
    return {date,origin:ORIGIN,close,counts,operatorToken:manual?.token??gate?.token};
  }catch(e){await close().catch(()=>{});throw e;}
}
if(import.meta.main){
  if(process.argv.length!==3||!["--sandbox","--approval-sandbox","--admin-link-sandbox","--notifications-sandbox","--customer-intake-sandbox"].includes(process.argv[2])||process.stdin.isTTY){
    console.error("STOP: run with --sandbox and two private keys via stdin.");process.exitCode=1;
  }else{
    try{
      const keys=readFileSync(0,"utf8").trim().split(/\r?\n/);
      if(keys.length!==2)throw new Error("PRIVATE_INPUT_REQUIRED");
      const qa=await startLocalPreview({secretKey:keys[0].trim(),signingSecret:keys[1].trim(),approvalRequired:process.argv[2]==="--approval-sandbox",manualLinkRequired:["--admin-link-sandbox","--notifications-sandbox","--customer-intake-sandbox"].includes(process.argv[2]),notificationsRequired:process.argv[2]==="--notifications-sandbox",intakeRequired:process.argv[2]==="--customer-intake-sandbox",report:console.log});
      if(qa.operatorToken)console.log("PRIVATE_OPERATOR_TOKEN="+qa.operatorToken+" (local only; do not share)");
      console.log("Use only the synthetic form data and Stripe test card. Keep this terminal open.");
      let stopping=false;process.on("SIGINT",async()=>{if(stopping)return;stopping=true;try{await qa.close();}catch{console.error("LOCAL_CLEANUP=FAIL");process.exitCode=1;}});
    }catch{console.error("LOCAL_PREVIEW=FAIL: check Sandbox account, Node, dependencies and free port 4242. Do not retry payment blindly.");process.exitCode=1;}
  }
}
