// Loopback-only adapter for the real preview client components and SQL.
// Its temporary cookie is NOT deployed authentication.
import {randomUUID,randomBytes,timingSafeEqual} from "node:crypto";
import {createApprovalService} from "../../supabase/functions/spa-api/stripe-approval.ts";
import {createIntakeService,parseIntake} from "../../supabase/functions/spa-api/stripe-intake.ts";
import {manualPreviewRoute,intakePreviewRoute} from "../../lib/stripe-preview-config.ts";
export const labActor=randomUUID();
const rpcKeys={
  sg_test_approval_submit:["p_actor","p_id","p_payload"],sg_test_approval_list:["p_actor"],
  sg_test_approval_begin:["p_actor","p_id"],sg_test_approval_finish:["p_actor","p_id","p_success"],
  sg_test_approval_reject:["p_actor","p_id"],sg_test_approval_issue:["p_actor","p_id","p_hash"],sg_test_approval_resolve:["p_hash"],
  sg_test_intake_submit:["p_id","p_payload","p_hash"],sg_test_intake_read:["p_hash"],sg_test_intake_resolve:["p_hash"]
};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function createManualLinkLab({q,service,date,hash,report,notificationsRequired=false,intakeRequired=false}){
  const token=randomBytes(32).toString("hex"),cookie=randomBytes(32).toString("hex");
  const equal=(a,b)=>typeof a==="string"&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
  const admin=req=>(req.headers.cookie??"").split(";").map(x=>x.trim()).some(x=>equal(x,"sirley_qa_admin="+cookie));
  const rpc=async(name,args)=>{
    const keys=rpcKeys[name];if(!keys)throw Error("INVALID_RPC");
    const value=(await q("select public."+name+"("+keys.map((_,i)=>"$"+(i+1)).join(",")+") as value",keys.map(k=>args[k]))).value;
    return value instanceof Date?value.toISOString():value;
  };
  const manual=createApprovalService(rpc,service,intakeRequired),intake=intakeRequired?createIntakeService(rpc,service):null;
  async function route({path,req,d,reply,res}){
    if(path==="/api/qa/admin-signin"){
      if(!equal(d?.token,token)){reply(403,{error:"UNAUTHORIZED"});return;}
      res.setHeader("Set-Cookie","sirley_qa_admin="+cookie+"; HttpOnly; SameSite=Strict; Path=/");
      reply(200,{ok:true});return;
    }
    if(notificationsRequired&&path==="/api/qa/notifications"){
      if(!admin(req)){reply(403,{error:"UNAUTHORIZED"});return;}
      const notices=(await q("select public.sg_test_notification_list($1) as value",[labActor])).value;
      reply(200,{notices});return;
    }
    const clean=path.slice("/api/".length),kind=manualPreviewRoute(clean),intakeAction=intakePreviewRoute(clean);
    if(intake&&intakeAction==="request"){
      const parsed=parseIntake(d);
      if(!parsed||parsed.date!==date||parsed.revision!==1){reply(400,{error:"INVALID_REQUEST"});return;}
      reply(201,await intake.submit(parsed));report("CUSTOMER_INTAKE_REQUEST=PASS");return;
    }
    if(intake&&intakeAction==="status"){
      if(!d||Object.keys(d).length!==1||typeof d.token!=="string"){reply(404,{error:"NOT_FOUND"});return;}
      const result=await intake.status(d.token);reply(result?200:404,result??{error:"NOT_FOUND"});return;
    }
    if(!kind){reply(404,{error:"NOT_FOUND"});return;}
    if(kind==="capability"){
      if(typeof d?.token!=="string"){reply(404,{error:"NOT_FOUND"});return;}
      const result=await manual.access(d.token,clean.endsWith("/pay"));
      reply(result?200:404,result??{error:"NOT_FOUND"});return;
    }
    if(!admin(req)){reply(403,{error:"UNAUTHORIZED"});return;}
    const action=clean.slice("sandbox/manual/".length);
    if(action==="list"){reply(200,{requests:await manual.list(labActor)});return;}
    if(!d||!uuid.test(d.requestId??"")){reply(400,{error:"INVALID_REQUEST"});return;}
    const id=d.requestId;
    if(action==="request"){
      if(d.serviceId!=="qa-single"||d.date!==date||d.revision!==1||d.customer!=="Cliente prueba"||
        d.phone!=="0000000000"||d.email!=="qa@example.com"||d.company!==""||d.locale!=="es"||
        !/^\d{2}:\d{2}$/.test(d.time??"")){reply(400,{error:"INVALID_REQUEST"});return;}
      const [h,m]=d.time.split(":").map(Number),start=h*60+m;
      if(start<540||start+60>1140||m>=60||start%15!==0){reply(400,{error:"INVALID_REQUEST"});return;}
      reply(201,await manual.submit(labActor,{requestId:id,serviceId:"qa-single",date,start,customer:d.customer,phone:d.phone,email:d.email,locale:"es",requesterHash:hash,revision:1}));
      report("ADMIN_LINK_REQUEST=PASS");return;
    }
    if(action==="approve"){const result=await manual.approve(labActor,id);reply(200,result);report("ADMIN_LINK_APPROVAL_STATE="+result.state);return;}
    if(action==="reject"){reply(200,{state:await manual.reject(labActor,id)});return;}
    if(action==="link"){reply(200,await manual.issue(labActor,id));report("ADMIN_LINK_ISSUED=PASS");return;}
    reply(404,{error:"NOT_FOUND"});
  }
  return {token,admin,route};
}
