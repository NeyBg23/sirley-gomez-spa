"use client";
import { useEffect,useRef,useState,type FormEvent } from "react";
import { availableService,displayTime,money,type SiteContent } from "@/lib/content";

type Row={requestId:string;state:string;source?:"customer"|"operator";customer:string;serviceId:string;date:string;start:number;locale:"es"|"en";
  paymentState:string|null;amountCents:number|null;checkoutExpiresAt:string|null;linkExpiresAt:string|null};
const labels:Record<string,string>={requested:"Pendiente de aprobación",approving:"Preparando pago",approved:"Aprobada",rejected:"Rechazada",review:"Requiere revisión",paid:"Pagada",expired:"Expirada",pending:"Pendiente de pago",failed:"Pago pendiente",creating:"Preparando pago"};
const messages:Record<string,string>={CATALOG_CHANGED:"El catálogo cambió. Recarga y vuelve a registrar la solicitud.",SLOT_UNAVAILABLE:"El horario ya no está disponible.",APPROVAL_NOT_PENDING:"La solicitud ya fue procesada. Actualiza la lista.",LINK_UNAVAILABLE:"No hay un enlace de pago vigente.",BOOKING_UNAVAILABLE:"No se pudo verificar el estado. Actualiza antes de repetir.",UNAUTHORIZED:"Inicia sesión con una cuenta autorizada."};
async function api(action:string,payload:object={}){
  const r=await fetch("/api/sandbox/manual/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),cache:"no-store"});
  const d=await r.json();if(!r.ok)throw new Error(messages[d.error]??"No se pudo completar la operación. Consulta la solicitud antes de repetir.");
  return d;
}
export default function PaymentAdmin({content,revision}:{content:SiteContent;revision:number}){
  const services=content.services.filter(x=>availableService(x)&&x.sessions===1&&x.price>=0.5);
  const [serviceId,setService]=useState(services[0]?.id??""),[date,setDate]=useState(""),[slot,setSlot]=useState(""),[slots,setSlots]=useState<string[]>([]);
  const [rows,setRows]=useState<Row[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [link,setLink]=useState<{id:string;url:string;expiresAt:string}|null>(null);
  // Preserve the exact request ID on an ambiguous POST, until refresh/review.
  const pending=useRef<{id:string;serviceId:string;date:string;slot:string}|null>(null);
  async function load(){setRows((await api("list")).requests);}
  useEffect(()=>{void load().catch(e=>setError(e.message));},[]);
  useEffect(()=>{
    setSlot("");setSlots([]);if(!date||!serviceId)return;
    const c=new AbortController();
    fetch("/api/sandbox/booking/availability?serviceId="+encodeURIComponent(serviceId)+"&date="+encodeURIComponent(date),{signal:c.signal,cache:"no-store"})
      .then(async r=>{const d=await r.json();if(!r.ok||d.revision!==revision)throw new Error("No hay disponibilidad verificada o el catálogo cambió.");if(!c.signal.aborted){setSlots(d.slots);setSlot(d.slots[0]??"");}})
      .catch(e=>{if(e.name!=="AbortError")setError(e.message);});
    return()=>c.abort();
  },[date,serviceId,revision]);
  async function perform(fn:()=>Promise<void>){
    if(busy)return;setBusy(true);setError("");setNotice("");
    try{await fn();}catch(e){setError(e instanceof Error?e.message:"Error de prueba");}finally{setBusy(false);}
  }
  async function submit(e:FormEvent){
    e.preventDefault();if(!slot)return;
    await perform(async()=>{
      const request=pending.current??{id:crypto.randomUUID(),serviceId,date,slot};pending.current=request;
      if(request.serviceId!==serviceId||request.date!==date||request.slot!==slot)throw new Error("Hay una solicitud sin verificar. Actualiza el panel antes de cambiar sus datos.");
      await api("request",{requestId:request.id,serviceId,date,time:slot,customer:"Cliente prueba",phone:"0000000000",email:"qa@example.com",locale:"es",company:"",revision});
      pending.current=null;await load();setNotice("Solicitud registrada. Aún no existe un pago.");
    });
  }
  async function decision(row:Row,action:"approve"|"reject"){
    await perform(async()=>{
      const d=await api(action,{requestId:row.requestId});
      setLink(null);await load();setNotice(d.state==="review"?"La sesión requiere revisión; no repitas ni liberes el horario.":action==="approve"?"Disponibilidad aprobada. Ahora puedes generar el enlace.":"Solicitud rechazada.");
    });
  }
  async function issue(row:Row){
    await perform(async()=>{
      const d=await api("link",{requestId:row.requestId});
      if(typeof d.token!=="string"||!/^[a-f0-9]{64}$/.test(d.token))throw new Error("Enlace inválido.");
      setLink({id:row.requestId,url:location.origin+"/sandbox/payment#"+d.token,expiresAt:d.expiresAt});
      await load();setNotice("Enlace generado. Cópialo y abre una pestaña privada para simular al cliente.");
    });
  }
  return <>
    <p>Entorno aislado. Solo solicitudes ficticias de una sesión y tarjetas de prueba; el sitio público permanece sin cambios.</p>
    <section className="admin-settings-card">
      <h3>Registrar solicitud ficticia</h3>
      <form className="booking-form" onSubmit={submit}>
        <label>Tratamiento<select value={serviceId} onChange={e=>setService(e.target.value)} required>{services.map(s=><option key={s.id} value={s.id}>{s.title.es} · {money(s.price,"es")}</option>)}</select></label>
        <div className="form-grid"><label>Fecha<input type="date" value={date} onChange={e=>setDate(e.target.value)} required/></label><label>Hora (Sterling, VA)<select value={slot} onChange={e=>setSlot(e.target.value)} required>{slots.map(s=><option key={s}>{s}</option>)}</select></label></div>
        <button className="button" disabled={busy||!slot}>Registrar solicitud</button>
      </form>
    </section>
    <section className="admin-settings-card">
      <h3>Solicitudes de pago</h3>
      <button type="button" className="button button-small" disabled={busy} onClick={()=>void perform(load)}>Actualizar solicitudes</button>
      {error&&<p className="form-error" role="alert">{error}</p>}{notice&&<p className="admin-notice" role="status">{notice}</p>}
      {!rows.length&&<p>No hay solicitudes de prueba.</p>}
      {rows.map(row=><article key={row.requestId} className="admin-record" style={{display:"block"}}>
        {row.source==="customer"&&<p>Solicitud recibida del cliente</p>}
        <h3>{row.customer} · {services.find(s=>s.id===row.serviceId)?.title.es??row.serviceId}</h3>
        <p>{row.date} · {displayTime(row.start,"es")} · {labels[row.state]??row.state}{row.paymentState?" · "+(labels[row.paymentState]??row.paymentState):""}{row.amountCents!==null?" · "+money(row.amountCents/100,"es"):""}</p>
        <div className="record-actions">
          {row.state==="requested"&&<><button className="button" disabled={busy} onClick={()=>void decision(row,"approve")}>Aprobar disponibilidad</button><button className="admin-link-danger" disabled={busy} onClick={()=>void decision(row,"reject")}>Rechazar</button></>}
          {row.state==="approved"&&row.paymentState==="pending"&&row.checkoutExpiresAt&&Date.parse(row.checkoutExpiresAt)>Date.now()&&<button className="button" disabled={busy} onClick={()=>void issue(row)}>{row.linkExpiresAt?"Renovar enlace":"Generar enlace de pago"}</button>}
        </div>
        {link?.id===row.requestId&&<div className="booking-form" style={{marginTop:16}}>
          <label>Enlace privado de prueba<input value={link.url} readOnly onFocus={e=>e.target.select()}/></label>
          <small>Vence: {new Date(link.expiresAt).toLocaleString("es-US",{timeZone:"America/New_York"})} (Sterling, VA). Un enlace renovado invalida el acceso anterior.</small>
          <button type="button" className="button button-small" onClick={()=>void navigator.clipboard.writeText(link.url).then(()=>setNotice("Enlace copiado.")).catch(()=>setError("Copia el enlace manualmente."))}>Copiar enlace</button>
          <a className="text-link" href={link.url} target="_blank" rel="noopener noreferrer">Abrir como cliente (prueba) ↗</a>
        </div>}
      </article>)}
    </section>
  </>;
}
