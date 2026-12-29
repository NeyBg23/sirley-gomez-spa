"use client";
import {useEffect,useRef,useState} from "react";
import {checkoutPreviewUrl} from "@/lib/stripe-preview-client";
const STORAGE="sirley-sandbox-payment-capability";
const pattern=/^[a-f0-9]{64}$/;
type Status={state:"waiting"|"confirmed"|"expired"|"review";reference:string;amountCents:number;expiresAt:number;checkoutUrl?:string};
export default function CapabilityPayment({result=false,lang="es"}:{result?:boolean;lang?:"es"|"en"}){
  const capability=useRef("");
  const [status,setStatus]=useState<Status|null>(null),[error,setError]=useState(false),[busy,setBusy]=useState(false);
  const t=(es:string,en:string)=>lang==="es"?es:en;
  async function get(pay=false,signal?:AbortSignal){
    if(!capability.current||!pattern.test(capability.current))throw Error("LINK_INVALID");
    const r=await fetch("/api/sandbox/manual/access/"+(pay?"pay":"status"),{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({token:capability.current}),cache:"no-store",signal});
    if(!r.ok)throw Error("LINK_INVALID");
    const d=await r.json() as Status;
    if(!["waiting","confirmed","expired","review"].includes(d.state)||!Number.isSafeInteger(d.amountCents)||!Number.isSafeInteger(d.expiresAt)||typeof d.reference!=="string")throw Error("LINK_INVALID");
    return d;
  }
  useEffect(()=>{
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      if(!result&&location.hash){
        const raw=location.hash.slice(1);history.replaceState(history.state,"",location.pathname+location.search);
        if(!pattern.test(raw)){sessionStorage.removeItem(STORAGE);throw Error("LINK_INVALID");}
        capability.current=raw;sessionStorage.setItem(STORAGE,raw);
      }else capability.current=sessionStorage.getItem(STORAGE)??"";
    }catch{setError(true);return;}
    async function poll(){
      try{const d=await get(false,controller.signal);if(controller.signal.aborted)return;setStatus(d);setError(false);
        if(d.state==="waiting")timer=setTimeout(poll,5000);}
      catch{if(!controller.signal.aborted){setStatus(null);setError(true);}}
    }
    void poll();return()=>{controller.abort();if(timer)clearTimeout(timer);};
  },[result]);
  async function pay(){
    if(busy||status?.state!=="waiting"||status.expiresAt<=Date.now()/1000)return;
    setBusy(true);try{const d=await get(true);setStatus(d);setError(false);if(d.state==="waiting"&&d.checkoutUrl){location.assign(checkoutPreviewUrl(d.checkoutUrl));return;}}
    catch{setError(true);}finally{setBusy(false);}
  }
  return <main className="wrap section-space" style={{maxWidth:800}}>
    <p className="eyebrow">{t("STRIPE SANDBOX · NO ES UN COBRO REAL","STRIPE SANDBOX · NO REAL CHARGE")}</p>
    <div className="success-state" aria-live="polite">
      <h1>{error?t("Enlace no disponible","Link unavailable"):status?.state==="confirmed"?t("Pago confirmado. Tu cita está reservada.","Payment confirmed. Your appointment is booked."):status?.state==="expired"?t("La reserva expiró sin pago.","The booking expired unpaid."):status?.state==="review"?t("El pago requiere revisión.","Payment needs review."):status?.state==="waiting"&&!result?t("Disponibilidad aprobada","Availability approved"):t("Verificando la reserva…","Checking your reservation…")}</h1>
      {error&&<p>{t("Abre el enlace privado original o solicita uno nuevo a Sirley. No hagas otro pago sin verificar el estado.","Open the original private link or ask Sirley for a new one. Check status before paying again.")}</p>}
      {status&&<p>{status.reference} · {new Intl.NumberFormat(lang==="es"?"es-US":"en-US",{style:"currency",currency:"USD"}).format(status.amountCents/100)}</p>}
      {status?.state==="waiting"&&!result&&!error&&<button className="button" disabled={busy||status.expiresAt<=Date.now()/1000} onClick={()=>void pay()}>{t("Pagar con Stripe (prueba)","Pay with Stripe (test)")}</button>}
      {status?.state==="waiting"&&result&&<p>{t("Esperando confirmación de Stripe. No realices otro pago.","Waiting for Stripe confirmation. Do not pay again.")}</p>}
    </div>
  </main>;
}
