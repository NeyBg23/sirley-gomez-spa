// Loopback-only notification preview; never imported by the hosted app.
import {useEffect,useState} from "react";
type Notice={id:string;kind:string;audience:"operator"|"customer";createdAt:string;date:string;start:number;locale:"es"|"en";amountCents:number|null};
const templates={
  request_received:{es:["Nueva solicitud","Tienes una nueva solicitud de cita. Revisa la disponibilidad antes de aprobar."],en:["New request","Review availability before approving the appointment."]},
  payment_link_ready:{es:["Enlace de pago disponible","Tu disponibilidad fue aprobada. Usa el enlace privado vigente para pagar antes de su vencimiento."],en:["Payment link ready","Your availability was approved. Use the current private payment link before it expires."]},
  payment_confirmed:{es:["Pago confirmado","El pago de prueba fue confirmado y la cita está reservada."],en:["Payment confirmed","Your test payment was confirmed and the appointment is booked."]},
  payment_expired:{es:["Pago expirado","La sesión de pago expiró sin pago. La cita pendiente fue liberada."],en:["Payment expired","The payment session expired unpaid. The pending appointment was released."]},
  request_rejected:{es:["Solicitud rechazada","No podemos confirmar el horario solicitado. Puedes consultar otra disponibilidad."],en:["Request declined","We cannot confirm the requested time. Please check another slot."]},
  approval_review:{es:["Revisión requerida","La aprobación requiere revisión. No repitas el cobro ni liberes el horario sin verificar."],en:["Review required","Reconcile the approval before retrying or releasing the slot."]}
} as const;
export default function NotificationInbox(){
  const [rows,setRows]=useState<Notice[]>([]),[error,setError]=useState(false),[busy,setBusy]=useState(false);
  async function load(signal?:AbortSignal){
    try{
      const r=await fetch("/api/qa/notifications",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}",cache:"no-store",signal});
      if(!r.ok)throw Error();const d=await r.json();if(!Array.isArray(d.notices))throw Error();
      if(!signal?.aborted){setRows(d.notices);setError(false);}
    }catch{if(!signal?.aborted)setError(true);}
  }
  useEffect(()=>{
    const c=new AbortController();
    // Poll only after the previous fetch settles, not overlapping requests.
    let timer:ReturnType<typeof setTimeout>;
    async function poll(){await load(c.signal);if(!c.signal.aborted)timer=setTimeout(poll,3000);}
    void poll();return()=>{c.abort();clearTimeout(timer);};
  },[]);
  return <section className="admin-settings-card" aria-label="Notificaciones simuladas">
    <h3>Notificaciones simuladas</h3>
    <p>No se envía WhatsApp, correo ni SMS. Esta bandeja registra intenciones de aviso; el enlace real se copia desde la solicitud.</p>
    <button className="button button-small" disabled={busy} onClick={async()=>{setBusy(true);try{await load();}finally{setBusy(false);}}}>Actualizar notificaciones</button>
    {error&&<p role="alert" className="form-error">No se pudieron consultar los avisos de prueba.</p>}
    <p aria-live="polite">{rows.length} aviso(s) registrado(s) · últimos 100</p>
    {rows.map(row=>{
      const t=templates[row.kind as keyof typeof templates];if(!t)return null;
      const [title,message]=t[row.locale==="en"?"en":"es"];
      const slot=String(Math.floor(row.start/60)).padStart(2,"0")+":"+String(row.start%60).padStart(2,"0");
      return <article key={row.id} className="admin-record" style={{display:"block"}}>
        <p>{row.audience==="operator"?"Para Sirley":"Para el cliente"} · Simulado</p>
        <h4>{title}</h4><p>{message}</p>
        <p>{row.date} · {slot} (Sterling, VA){row.amountCents===null?"":" · USD "+(row.amountCents/100).toFixed(2)}</p>
      </article>;
    })}
  </section>;
}
