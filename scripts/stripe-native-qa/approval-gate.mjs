// Local QA only. The operator authorizes a synthetic request before Stripe
// Checkout exists. Do not deploy these routes or operator-token auth.
import { randomBytes,timingSafeEqual } from "node:crypto";
export const approvalSchema = `
  create table public.stripe_qa_approval_requests (
    request_id uuid primary key,
    payload jsonb not null,
    state text not null default 'requested' check (state in ('requested','approving','approved','rejected','review')),
    created_at timestamptz not null default now()
  );
  alter table public.stripe_qa_approval_requests enable row level security;
  revoke all on public.stripe_qa_approval_requests from public,anon,authenticated,service_role;
  grant select,insert,update(state) on public.stripe_qa_approval_requests to service_role;
`;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function createApprovalGate({q,run,service,date,hash,report}){
  const token=randomBytes(32).toString("hex");
  const equal=(a,b)=>typeof a==="string"&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
  const allowed=(req)=>equal(req.headers.authorization,"Bearer "+token);
  const read=id=>q("select request_id,state,payload from public.stripe_qa_approval_requests where request_id=$1",[id]);
  const enter=(id,from,to)=>q("update public.stripe_qa_approval_requests set state=$3 where request_id=$1 and state=$2 returning request_id,payload,state",[id,from,to]);
  const synthetic=(d)=>{
    if(d.serviceId!=="qa-single"||d.date!==date||d.revision!==1||d.customer!=="Cliente prueba"||
       d.phone!=="0000000000"||d.email!=="qa@example.com"||d.company!==""||!["es","en"].includes(d.locale)||
       typeof d.time!=="string"||!/^\d{2}:\d{2}$/.test(d.time))return null;
    const [hours,mins]=d.time.split(":").map(Number),start=hours*60+mins;
    if(start<540||start+60>1140||start%15!==0||mins>=60)return null;
    return {requestId:d.requestId,serviceId:"qa-single",date,start,customer:"Cliente prueba",
      phone:"0000000000",email:"qa@example.com",locale:d.locale,requesterHash:hash,revision:1};
  };
  async function state(row){
    if(!row)return null;
    return {state:row.state,date:row.payload.date,start:row.payload.start,
      ...(row.state==="approved"?{booking:await service.getStatus(row.request_id)}:{})};
  }
  async function route({path,req,d,reply}){
    const admin=path.startsWith("/api/qa/operator/");
    if(admin&&!allowed(req)){reply(403,{error:"OPERATOR_REQUIRED"});return;}
    if(path==="/api/qa/config"){reply(200,{date});return;}
    if(path==="/api/qa/operator/list"){
      const rows=await run("service",async c=>(await c.query("select request_id,state,payload from public.stripe_qa_approval_requests order by created_at desc limit 30")).rows);
      reply(200,{requests:rows.map(x=>({requestId:x.request_id,state:x.state,date:x.payload.date,start:x.payload.start}))});return;
    }
    if(!d||!uuid.test(d.requestId??"")){reply(400,{error:"INVALID_REQUEST_ID"});return;}
    const id=d.requestId;
    if(path==="/api/qa/request"){
      const payload=synthetic(d);
      if(!payload){reply(400,{error:"INVALID_SYNTHETIC_FORM"});return;}
      // Same capability cannot be silently changed after submission.
      await q("insert into public.stripe_qa_approval_requests(request_id,payload) values($1,$2) on conflict do nothing returning request_id",[id,payload]);
      const row=await q("select request_id,state,payload from public.stripe_qa_approval_requests where request_id=$1 and payload=$2::jsonb",[id,payload]);
      if(!row){reply(409,{error:"REQUEST_CONFLICT"});return;}
      reply(200,await state(row));report("APPROVAL_REQUEST_RECEIVED=PASS");return;
    }
    if(path==="/api/qa/status"){
      const row=await read(id);reply(row?200:404,row?await state(row):{error:"NOT_FOUND"});return;
    }
    if(path==="/api/qa/operator/reject"){
      const updated=await enter(id,"requested","rejected");
      reply(updated?200:409,updated?{state:"rejected"}:{error:"REQUEST_NOT_PENDING"});return;
    }
    if(path==="/api/qa/operator/approve"){
      // Atomic compare-and-set; concurrent/replayed approvals cannot create another attempt.
      const row=await enter(id,"requested","approving");
      if(!row){reply(409,{error:"REQUEST_NOT_PENDING"});return;}
      try{
        // This claims the actual PostgreSQL slot and binds one verified test
        // Checkout. It does not charge a card. Never hand the URL to the operator.
        const result=await service.start(row.payload);
        if(result.state!=="waiting"||!result.checkoutUrl)throw new Error("CHECKOUT_NOT_READY");
        const updated=await enter(id,"approving","approved");
        if(!updated)throw new Error("APPROVAL_STATE_INVALID");
        reply(200,{state:"approved"});report("OPERATOR_APPROVAL=PASS");return;
      }catch{
        // Any uncertain creation remains blocked for review; no blind retry.
        await enter(id,"approving","review");
        reply(409,{error:"APPROVAL_REQUIRES_REVIEW"});report("APPROVAL_REQUIRES_REVIEW");return;
      }
    }
    if(path==="/api/qa/pay"){
      const row=await read(id);
      if(row?.state!=="approved"){reply(403,{error:"APPROVAL_REQUIRED"});return;}
      const result=await service.start(row.payload);
      reply(200,result);report("APPROVED_CHECKOUT_READBACK=PASS");return;
    }
    reply(404,{error:"NOT_FOUND"});
  }
  return {token,route,read};
}
