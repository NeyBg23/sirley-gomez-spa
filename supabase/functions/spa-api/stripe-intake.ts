// Synthetic-only request intake. Shared by the loopback QA and gated Edge.
// Browser generates a high-entropy key before POST for safe response replay.
import {intakeCapabilityHash} from "./stripe-approval.ts";
import type {BookingRequest,createBookingService} from "./stripe-booking.ts";
type Rpc=(name:string,args:Record<string,unknown>)=>Promise<unknown>;
type Booking=ReturnType<typeof createBookingService>;
const key=/^[a-f0-9]{64}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keys=["requestId","token","serviceId","date","time","locale","revision","company"];
export type IntakeInput={requestId:string;token:string;serviceId:"qa-single";date:string;time:string;locale:"es"|"en";revision:number;company:""};
export function parseIntake(value:unknown):IntakeInput|null{
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==keys.length||!keys.every(k=>Object.hasOwn(value,k)))return null;
  const x=value as IntakeInput;
  if(typeof x.requestId!=="string"||!uuid.test(x.requestId)||typeof x.token!=="string"||!key.test(x.token)||
    x.serviceId!=="qa-single"||typeof x.date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(x.date)||
    typeof x.time!=="string"||!/^([01]\d|2[0-3]):[0-5]\d$/.test(x.time)||
    !["es","en"].includes(x.locale)||!Number.isSafeInteger(x.revision)||x.revision<=0||x.company!=="")return null;
  const d=new Date(x.date+"T12:00:00Z");if(!Number.isFinite(d.valueOf())||d.toISOString().slice(0,10)!==x.date)return null;
  return x;
}
export function createIntakeService(rpc:Rpc,booking:Booking){
  return {
    async submit(input:IntakeInput){
      const x=parseIntake(input);if(!x)throw Error("INVALID_REQUEST");
      const [h,m]=x.time.split(":").map(Number);
      const requesterHash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("sirley-gomez-spa|0000000000"))),n=>n.toString(16).padStart(2,"0")).join("");
      const payload:BookingRequest={requestId:x.requestId,serviceId:x.serviceId,date:x.date,start:h*60+m,
        locale:x.locale,revision:x.revision,requesterHash,customer:"Cliente prueba",phone:"0000000000",email:"qa@example.com"};
      return rpc("sg_test_intake_submit",{p_id:x.requestId,p_payload:payload,p_hash:await intakeCapabilityHash(x.token)});
    },
    async status(token:string){
      if(!key.test(token))return null;
      const r=await rpc("sg_test_intake_read",{p_hash:await intakeCapabilityHash(token)}) as {requestId:string;state:string;date:string;start:number;locale:string}|null;
      if(!r||!uuid.test(r.requestId)||!["requested","approving","approved","rejected","review"].includes(r.state))return null;
      const base={state:r.state,date:r.date,start:r.start,locale:r.locale};
      if(r.state!=="approved")return base;
      const s=await booking.getStatus(r.requestId);
      if(!s)return {...base,state:"review"};
      return {...base,state:s.state==="waiting"?(s.expiresAt>Date.now()/1000?"approved":"review"):s.state,
        amountCents:s.amountCents,reference:s.reference,expiresAt:s.expiresAt};
    }
  };
}
