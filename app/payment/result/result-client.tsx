"use client";
import Link from "next/link";
import { useEffect,useState } from "react";
import { BOOKING_PREVIEW_KEY,readBookingPreviewKey } from "@/lib/stripe-preview-client";
type State={state:"waiting"|"confirmed"|"expired"|"review";reference:string;amountCents:number;expiresAt:number};
export default function PaymentResult({lang}:{lang:"es"|"en"}) {
  const [result,setResult]=useState<State|null>(null),[unavailable,setUnavailable]=useState(false);
  const [attempt,setAttempt]=useState(0);
  const t=(es:string,en:string)=>lang==="es"?es:en;
  useEffect(()=>{
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    async function poll(){
      try{
        const requestId=readBookingPreviewKey();
        if(!requestId)throw new Error();
        const r=await fetch("/api/sandbox/booking/status",{method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({requestId}),cache:"no-store",signal:controller.signal});
        if(!r.ok)throw new Error();
        const d=await r.json() as State;
        if(!["waiting","confirmed","expired","review"].includes(d.state)||typeof d.reference!=="string"||
          !Number.isSafeInteger(d.amountCents)||!Number.isSafeInteger(d.expiresAt))throw new Error();
        if(controller.signal.aborted)return;
        setResult(d);setUnavailable(false);
        if(d.state==="waiting")timer=setTimeout(poll,5000);
      }catch{if(!controller.signal.aborted){setUnavailable(true);setResult(null);}}
    }
    void poll();
    return()=>{controller.abort();if(timer)clearTimeout(timer);};
  },[attempt]);
  return <main className="wrap section-space">
    <p className="eyebrow">{t("ENTORNO DE PRUEBA","TEST ENVIRONMENT")}</p>
    <div className="success-state" aria-live="polite">
      <h1>{unavailable?t("No pudimos consultar la reserva","We could not check the booking"):
        result?.state==="confirmed"?t("Pago confirmado. Tu cita está reservada.","Payment confirmed. Your appointment is booked."):
        result?.state==="expired"?t("La reserva de prueba expiró sin pago.","The test booking expired unpaid."):
        result?.state==="review"?t("El pago requiere revisión.","Payment needs review."):
        t("Verificando el pago…","Verifying payment…")}</h1>
      {result&&<p>{result.reference} · {new Intl.NumberFormat(lang==="es"?"es-US":"en-US",{style:"currency",currency:"USD"}).format(result.amountCents/100)}</p>}
      {result?.state==="waiting"&&<p>{t("La reserva continúa pendiente. No realices otro pago.","The booking is still pending. Do not make another payment.")}</p>}
      {unavailable&&<button className="button" onClick={()=>setAttempt(x=>x+1)}>{t("Consultar de nuevo","Check again")}</button>}
      {(result?.state==="confirmed"||result?.state==="expired")&&<button className="button" onClick={()=>{
        try{sessionStorage.removeItem(BOOKING_PREVIEW_KEY);window.location.assign("/sandbox/booking?lang="+lang);}catch{setUnavailable(true);}
      }}>{t("Nueva reserva de prueba","New test booking")}</button>}
      <Link href={"/sandbox/booking?lang="+lang}>{t("Volver al formulario de prueba","Back to test form")}</Link>
    </div>
  </main>;
}
