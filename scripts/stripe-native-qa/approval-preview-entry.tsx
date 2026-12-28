// Private QA UI, not a deployed customer/admin interface.
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {BOOKING_PREVIEW_KEY,checkoutPreviewUrl} from "../../lib/stripe-preview-client";
import PaymentResult from "../../app/payment/result/result-client";
const KEY="sirley-qa-approval-request";
type Approval={state:"requested"|"approving"|"approved"|"rejected"|"review";date:string;start:number;booking?:{state:string}};
type OperatorRow={requestId:string;state:string;date:string;start:number};
const labels:Record<string,string>={requested:"Pendiente de aprobación",approving:"Preparando la reserva",approved:"Disponibilidad aprobada",rejected:"Solicitud rechazada",review:"Requiere revisión"};
const time=(n:number)=>String(Math.floor(n/60)).padStart(2,"0")+":"+String(n%60).padStart(2,"0");
async function post(path:string,data:object={},token?:string){
  const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{})},body:JSON.stringify(data),cache:"no-store"});
  const x=await r.json();
  if(!r.ok)throw new Error(x.error??"REQUEST_FAILED");
  return x;
}
function Customer(){
  const [id,setId]=useState(()=>sessionStorage.getItem(KEY)||"");
  const [date,setDate]=useState(""),[slot,setSlot]=useState(""),[slots,setSlots]=useState<string[]>([]);
  const [state,setState]=useState<Approval|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
  useEffect(()=>{let active=true;(async()=>{
    try{const c=await post("/api/qa/config");const r=await fetch("/api/sandbox/booking/availability?serviceId=qa-single&date="+encodeURIComponent(c.date));
      if(!r.ok)throw new Error("AVAILABILITY_FAILED");const a=await r.json();
      if(active){setDate(c.date);setSlots(a.slots);setSlot(a.slots[0]||"");}}
    catch{if(active)setError("No pudimos consultar los horarios.");}
  })();return()=>{active=false;};},[]);
  async function refresh(key=id){
    if(!key)return;
    try{setState(await post("/api/qa/status",{requestId:key}));setError("");}
    catch(e){setError(e instanceof Error&&e.message==="NOT_FOUND"?"La solicitud no se encuentra en este laboratorio.":"No pudimos consultar el estado. No realices otro pago.");}
  }
  useEffect(()=>{if(id)void refresh(id);},[id]);
  async function submit(e:React.FormEvent){
    e.preventDefault();if(busy||id||!slot)return;setBusy(true);setError("");
    const key=crypto.randomUUID();sessionStorage.setItem(KEY,key);
    try{
      setState(await post("/api/qa/request",{requestId:key,serviceId:"qa-single",date,time:slot,customer:"Cliente prueba",
        phone:"0000000000",email:"qa@example.com",company:"",locale:"es",revision:1}));setId(key);setError("");
    }catch(e){setId(key);setError(e instanceof Error?e.message:"No pudimos guardar la solicitud.");}
    finally{setBusy(false);}
  }
  async function pay(){
    if(busy||!id||state?.state!=="approved"||state.booking?.state!=="waiting")return;
    setBusy(true);setError("");
    try{
      const x=await post("/api/qa/pay",{requestId:id});
      sessionStorage.setItem(BOOKING_PREVIEW_KEY,id);
      if(x.state==="waiting"&&x.checkoutUrl){location.assign(checkoutPreviewUrl(x.checkoutUrl));return;}
      location.assign("/payment/result?lang=es");
    }catch{setError("No pudimos verificar el pago. Consulta el estado antes de intentar nuevamente.");}
    finally{setBusy(false);}
  }
  const final=state?.state==="rejected"||["confirmed","expired"].includes(state?.booking?.state??"");
  return <main className="wrap" style={{maxWidth:740,paddingTop:40,paddingBottom:40}}>
    <p className="eyebrow">SIRLEY GÓMEZ SPA · LABORATORIO LOCAL</p>
    <h1 style={{fontSize:42,lineHeight:1.15}}>Solicita tu cita de prueba</h1>
    <p>Sirley debe aprobar el horario antes de habilitar el pago. No se realizan cobros reales.</p>
    {!id?<form className="booking-form" onSubmit={submit}>
      <label>Tratamiento<input value="Sesión ficticia de bienestar · USD 1" readOnly/></label>
      <label>Fecha de prueba<input value={date} readOnly/></label>
      <label>Horario (Sterling, VA)<select value={slot} onChange={e=>setSlot(e.target.value)} required>{slots.map(x=><option key={x}>{x}</option>)}</select></label>
      <label>Nombre<input value="Cliente prueba" readOnly/></label>
      <label>Teléfono<input value="0000000000" readOnly/></label>
      <label>Correo<input value="qa@example.com" readOnly/></label>
      <button className="button" disabled={busy||!slot}>Solicitar cita</button>
    </form>:<section className="booking-form" aria-live="polite">
      <h2 style={{fontSize:30,letterSpacing:0}}>{state?labels[state.state]:"Consultando solicitud…"}</h2>
      {state&&<p>{state.date} · {time(state.start)} · USD 1 de prueba</p>}
      {state?.state==="requested"&&<p>Tu solicitud está pendiente. Todavía no puedes pagar.</p>}
      {state?.state==="approved"&&state.booking?.state==="waiting"&&<button className="button" disabled={busy} onClick={pay}>Pagar USD 1 (prueba)</button>}
      {state?.booking&&state.booking.state!=="waiting"&&<button className="button" onClick={()=>{sessionStorage.setItem(BOOKING_PREVIEW_KEY,id);location.assign("/payment/result?lang=es");}}>Ver resultado del pago</button>}
      <button type="button" onClick={()=>void refresh()}>Consultar estado</button>
      {final&&<button type="button" onClick={()=>{sessionStorage.removeItem(KEY);sessionStorage.removeItem(BOOKING_PREVIEW_KEY);location.reload();}}>Nueva solicitud</button>}
    </section>}
    {error&&<p className="form-error" role="alert">{error}</p>}
  </main>;
}
function Operator(){
  const [token,setToken]=useState(""),[rows,setRows]=useState<OperatorRow[]>([]),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  async function load(){
    setBusy(true);setError("");try{setRows((await post("/api/qa/operator/list",{},token)).requests);}
    catch{setRows([]);setError("No autorizado o no pudimos consultar las solicitudes.");}finally{setBusy(false);}
  }
  async function decide(id:string,action:"approve"|"reject"){
    setBusy(true);setError("");
    try{await post("/api/qa/operator/"+action,{requestId:id},token);await load();}
    catch(e){setRows([]);setError(e instanceof Error?e.message:"No pudimos completar la acción.");}
    finally{setBusy(false);}
  }
  return <main className="wrap" style={{maxWidth:800,paddingTop:40,paddingBottom:40}}>
    <p className="eyebrow">LABORATORIO LOCAL · OPERADOR</p><h1 style={{fontSize:42}}>Aprobar disponibilidad</h1>
    <p>Simula el panel de Sirley. Usa únicamente el token privado mostrado en tu terminal.</p>
    <form className="booking-form" onSubmit={e=>{e.preventDefault();void load();}}>
      <label>Token privado<input type="password" autoComplete="off" value={token} onChange={e=>{setToken(e.target.value);setRows([]);}} required/></label>
      <button className="button" disabled={busy||!token}>Consultar solicitudes</button>
    </form>
    {rows.map(r=><section className="booking-form" style={{marginTop:16}} key={r.requestId}>
      <h2 style={{fontSize:26,letterSpacing:0}}>{r.date} · {time(r.start)}</h2><p>Cliente prueba · {labels[r.state]}</p>
      {r.state==="requested"&&<div style={{display:"flex",gap:12,flexWrap:"wrap"}}>
        <button className="button" disabled={busy} onClick={()=>void decide(r.requestId,"approve")}>Aprobar disponibilidad</button>
        <button type="button" disabled={busy} onClick={()=>void decide(r.requestId,"reject")}>Rechazar solicitud</button></div>}
    </section>)}
    {error&&<p className="form-error" role="alert">{error}</p>}
  </main>;
}
const root=document.getElementById("root");
if(!root)throw new Error("MISSING_ROOT");
createRoot(root).render(location.pathname==="/payment/result"?<PaymentResult lang="es"/>:
  location.pathname==="/sandbox/operator"?<Operator/>:<Customer/>);
