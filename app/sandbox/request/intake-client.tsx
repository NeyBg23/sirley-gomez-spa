"use client";
import {useEffect,useRef,useState,type FormEvent} from "react";
import {displayTime,money} from "@/lib/content";
const STORAGE="sirley-test-intake",KEY=/^[a-f0-9]{64}$/;
type Submission={requestId:string;token:string;serviceId:"qa-single";date:string;time:string;locale:"es"|"en";revision:number;company:""};
type Status={state:string;date:string;start:number;locale:string;amountCents?:number;reference?:string;expiresAt?:number};
const labels:Record<string,[string,string]>={requested:["Pendiente de aprobación","Awaiting approval"],approving:["Preparando pago","Preparing payment"],
  approved:["Disponibilidad aprobada","Availability approved"],rejected:["Solicitud rechazada","Request declined"],
  confirmed:["Pago confirmado. Tu cita está reservada.","Payment confirmed. Your appointment is booked."],
  expired:["La reserva expiró sin pago.","The booking expired unpaid."],review:["La solicitud requiere revisión","Your request needs review"]};
const randomKey=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,"0")).join("");
async function api(action:string,data:object,signal?:AbortSignal){
  const r=await fetch("/api/sandbox/intake/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data),cache:"no-store",signal});
  const d=await r.json();if(!r.ok)throw Error(d.error??"BOOKING_UNAVAILABLE");return d;
}
export default function IntakeClient({revision,lang="es"}:{revision:number;lang?:"es"|"en"}){
  const t=(es:string,en:string)=>lang==="es"?es:en;
  const [ready,setReady]=useState(false),[date,setDate]=useState(""),[slot,setSlot]=useState(""),[slots,setSlots]=useState<string[]>([]);
  const [token,setToken]=useState(""),[status,setStatus]=useState<Status|null>(null),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [saved,setSaved]=useState<Submission|null>(null),[submitted,setSubmitted]=useState(false),[copied,setCopied]=useState(false);
  const current=useRef<Submission|null>(null);const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    try{
      if(location.hash){
        const k=location.hash.slice(1);history.replaceState(history.state,"",location.pathname+location.search);
        if(!KEY.test(k)){setError("LINK_INVALID");setSubmitted(true);return;}
        sessionStorage.setItem(STORAGE,JSON.stringify({token:k,submitted:true}));setToken(k);setSubmitted(true);
      }else{
        const raw=sessionStorage.getItem(STORAGE);
        if(raw){const existing=JSON.parse(raw);if(KEY.test(existing.token??"")){
          setToken(existing.token);setSubmitted(existing.submitted===true);
          if(existing.payload?.token===existing.token){current.current=existing.payload;setSaved(existing.payload);setDate(existing.payload.date);setSlot(existing.payload.time);}
        }}
      }
    }catch{setError("STORAGE_UNAVAILABLE");}
    finally{setReady(true);}
  },[]);
  useEffect(()=>{
    if(!date||submitted||saved)return;
    const c=new AbortController();setSlots([]);setSlot("");
    fetch("/api/sandbox/intake/availability?serviceId=qa-single&date="+encodeURIComponent(date),{cache:"no-store",signal:c.signal})
      .then(async r=>{const d=await r.json();if(!r.ok||d.revision!==revision)throw Error("CATALOG_CHANGED");
        if(!c.signal.aborted){setSlots(d.slots);setSlot(d.slots[0]??"");setError("");}})
      .catch(()=>{if(!c.signal.aborted)setError("AVAILABILITY_UNAVAILABLE");});return()=>c.abort();
  },[date,revision,submitted,saved]);
  useEffect(()=>{
    if(!ready||!submitted||!KEY.test(token))return;
    const c=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    async function poll(){
      try{
        const d=await api("status",{token},c.signal) as Status;
        if(!labels[d.state]||typeof d.date!=="string"||!Number.isInteger(d.start))throw Error("LINK_INVALID");
        if(c.signal.aborted)return;setStatus(d);setError("");
        if(["requested","approving","approved"].includes(d.state))timer=setTimeout(poll,4000);
      }catch{if(!c.signal.aborted)setError("LINK_INVALID");}
    }void poll();return()=>{c.abort();if(timer)clearTimeout(timer);};
  },[ready,submitted,token,refresh]);
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(busy||(!slot&&!saved))return;setBusy(true);setError("");
    let attempted=false;
    try{
      const payload=current.current??{requestId:crypto.randomUUID(),token:randomKey(),serviceId:"qa-single",date,time:slot,locale:lang,revision,company:String(new FormData(e.currentTarget).get("company")??"") as ""};
      current.current=payload;setSaved(payload);setToken(payload.token);
      sessionStorage.setItem(STORAGE,JSON.stringify({token:payload.token,submitted:false,payload}));attempted=true;
      await api("request",payload);
      setSubmitted(true);sessionStorage.setItem(STORAGE,JSON.stringify({token:payload.token,submitted:true}));current.current=null;setSaved(null);
    }catch(e){
      const code=e instanceof Error?e.message:"BOOKING_UNAVAILABLE";
      if(attempted&&["INVALID_REQUEST","CATALOG_CHANGED","SLOT_UNAVAILABLE","RATE_LIMIT","SERVICE_UNAVAILABLE"].includes(code)){
        // A definite validation refusal cannot have created a request.
        current.current=null;setSaved(null);setToken("");try{sessionStorage.removeItem(STORAGE);}catch{}
      }
      setError(code);
    }finally{setBusy(false);}
  }
  const privateLink=KEY.test(token)&&ready?location.origin+"/sandbox/request#"+token:"";
  const err=error==="RATE_LIMIT"?t("Límite de solicitudes de prueba alcanzado. Intenta más tarde.","Test request limit reached. Try again later."):
    error==="SLOT_UNAVAILABLE"?t("Horario no disponible. Consulta otro horario.","Slot unavailable. Check another time."):
    error==="LINK_INVALID"?t("No se pudo consultar la solicitud. Conserva el enlace original y vuelve a intentar.","Could not retrieve the request. Keep the original link and retry."):
    t("No se pudo completar la operación. Si hay una solicitud en curso, reintenta sin cambiar sus datos.","Could not complete the operation. If a request is in progress, retry without changing its details.");
  return <main className="wrap section-space" style={{maxWidth:800,paddingTop:40}}>
    <p className="eyebrow">SIRLEY GÓMEZ · STRIPE SANDBOX</p>
    <h1>{t("Solicita tu cita de prueba","Request a test appointment")}</h1>
    <p>{t("Sirley debe aprobar el horario antes de habilitar el pago. No se realizan cobros reales.","Sirley must approve the time before payment is enabled. No real charges.")}</p>
    {ready&&!submitted&&<form className="booking-form" onSubmit={submit}>
      <label>{t("Tratamiento","Service")}<input readOnly value={t("Sesión ficticia de bienestar · USD 1","Synthetic wellness session · USD 1")}/></label>
      <label>{t("Fecha","Date")}<input type="date" value={date} disabled={!!saved||busy} onChange={e=>setDate(e.target.value)} required/></label>
      <label>{t("Hora (Sterling, VA)","Time (Sterling, VA)")}<select value={saved?.time??slot} disabled={!!saved||busy} onChange={e=>setSlot(e.target.value)} required>
        {saved?<option>{saved.time}</option>:slots.map(s=><option key={s}>{s}</option>)}</select></label>
      <p>{t("Datos ficticios: Cliente prueba · 0000000000 · qa@example.com","Synthetic contact: Cliente prueba · 0000000000 · qa@example.com")}</p>
      <label className="honeypot" aria-hidden="true">Company<input name="company" tabIndex={-1} autoComplete="off"/></label>
      <button className="button" disabled={busy||(!slot&&!saved)}>{saved?t("Reintentar misma solicitud","Retry same request"):t("Solicitar cita","Request appointment")}</button>
    </form>}
    {error&&<p role="alert" className="form-error">{err}</p>}
    {submitted&&<section className="booking-form" aria-live="polite">
      <h2>{status?labels[status.state][lang==="es"?0:1]:t("Consultando solicitud…","Checking request…")}</h2>
      {status&&<p>{status.date} · {displayTime(status.start,lang)}{status.amountCents!==undefined?" · "+money(status.amountCents/100,lang):""}</p>}
      {status?.state==="requested"&&<p>{t("Tu solicitud está pendiente. Todavía no puedes pagar.","Your request is pending. You cannot pay yet.")}</p>}
      {status?.reference&&status.state==="confirmed"&&<p>{status.reference}</p>}
      {status?.state==="approved"&&!error&&<a className="button" href={"/sandbox/payment#"+token}>{t("Abrir pago de prueba","Open test payment")}</a>}
      <button className="button button-small" type="button" onClick={()=>setRefresh(n=>n+1)}>{t("Consultar estado","Check status")}</button>
    </section>}
    {privateLink&&<section className="booking-form" style={{marginTop:20}}>
      <label>{t("Conserva tu enlace privado de seguimiento","Keep your private tracking link")}<input readOnly value={privateLink} onFocus={e=>e.target.select()}/></label>
      <button className="button button-small" type="button" onClick={()=>void navigator.clipboard.writeText(privateLink).then(()=>setCopied(true)).catch(()=>setCopied(false))}>{copied?t("Copiado","Copied"):t("Copiar enlace","Copy link")}</button>
      <small>{t("No compartas este enlace con terceros. Funciona durante siete días en esta prueba; el pago tiene un plazo independiente.","Do not share this link with others. It works for seven days in this test; payment has a separate deadline.")}</small>
    </section>}
  </main>;
}
