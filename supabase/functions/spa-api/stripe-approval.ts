// Sandbox manual approval orchestration. Privileged RPC and verified Stripe
// transport injected by the existing Edge API, never by the browser.
import type { BookingRequest,createBookingService } from "./stripe-booking.ts";
type Rpc=(name:string,args:Record<string,unknown>)=>Promise<unknown>;
type Booking=ReturnType<typeof createBookingService>;
const token=/^[a-f0-9]{64}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex=(bytes:Uint8Array)=>Array.from(bytes,n=>n.toString(16).padStart(2,"0")).join("");
export async function capabilityHash(value:string){
  if(!token.test(value))throw new Error("INVALID_CAPABILITY");
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))));
}
export async function intakeCapabilityHash(value:string){
  if(!token.test(value))throw new Error("INVALID_CAPABILITY");
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("stripe-intake:"+value))));
}
function request(value:unknown,id?:string):BookingRequest{
  const d=value as BookingRequest|null;
  if(!d||typeof d!=="object"||!uuid.test(d.requestId)||id!==undefined&&id!==d.requestId||
    typeof d.serviceId!=="string"||typeof d.date!=="string"||!Number.isInteger(d.start)||
    typeof d.customer!=="string"||typeof d.phone!=="string"||typeof d.email!=="string"||
    !["es","en"].includes(d.locale)||!token.test(d.requesterHash)||!Number.isInteger(d.revision))throw new Error("APPROVAL_LEDGER_INVALID");
  return d;
}
export function createApprovalService(rpc:Rpc,booking:Booking,intakeEnabled=false){
  const actor=(p_actor:string,p_id:string)=>({p_actor,p_id});
  return {
    submit:(who:string,req:BookingRequest)=>rpc("sg_test_approval_submit",{...actor(who,req.requestId),p_payload:req}),
    list:(who:string)=>rpc("sg_test_approval_list",{p_actor:who}),
    reject:(who:string,id:string)=>rpc("sg_test_approval_reject",actor(who,id)),
    async approve(who:string,id:string){
      await booking.verifyAccount();
      const args=actor(who,id);
      // If the DB rejects the slot or state, the transaction rolls back.
      // No external Checkout call has happened yet.
      const saved=await rpc("sg_test_approval_begin",args);
      let success=false;
      try{
        const result=await booking.start(request(saved,id));
        success=result.state==="waiting"&&typeof result.checkoutUrl==="string";
      }catch{/* ambiguous after the hold: preserve it for review */}
      // Do not retry an ambiguous finish or claim another session.
      const state=await rpc("sg_test_approval_finish",{...args,p_success:success});
      if(state!=="approved"&&state!=="review")throw new Error("APPROVAL_LEDGER_INVALID");
      return {state};
    },
    async issue(who:string,id:string){
      const secret=hex(crypto.getRandomValues(new Uint8Array(32)));
      const expiresAt=await rpc("sg_test_approval_issue",{...actor(who,id),p_hash:await capabilityHash(secret)});
      if(typeof expiresAt!=="string"||!Number.isFinite(Date.parse(expiresAt)))throw new Error("APPROVAL_LEDGER_INVALID");
      return {token:secret,expiresAt};
    },
    async access(secret:string,pay=false){
      if(!token.test(secret))return null;
      const args={p_hash:await capabilityHash(secret)};
      const saved=await rpc("sg_test_approval_resolve",args)??(intakeEnabled?await rpc("sg_test_intake_resolve",{p_hash:await intakeCapabilityHash(secret)}):null);
      if(!saved)return null;
      const req=request(saved);
      // Lookup only succeeds for an already approved, bound session.
      // Replaying start cannot create a second Checkout for that hold.
      const result=pay?await booking.start(req):await booking.getStatus(req.requestId);
      if(!result)return null;
      return {state:result.state,reference:result.reference,amountCents:result.amountCents,expiresAt:result.expiresAt,
        ...(pay&&"checkoutUrl" in result&&typeof result.checkoutUrl==="string"?{checkoutUrl:result.checkoutUrl}:{})};
    },
  };
}
