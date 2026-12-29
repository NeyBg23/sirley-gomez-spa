import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import PaymentAdmin from "../../app/admin/payments/payment-admin";
import CapabilityPayment from "../../app/sandbox/payment/capability-payment";
import type {SiteContent} from "../../lib/content";
import NotificationInbox from "./notification-inbox";
import IntakeClient from "../../app/sandbox/request/intake-client";
declare const QA_NOTIFICATIONS:boolean;
declare const QA_INTAKE:boolean;
import {fixture} from "./local-preview-fixture";
function Operator(){
  const [token,setToken]=useState(""),[ok,setOk]=useState(false),[error,setError]=useState(false);
  async function signin(e:React.FormEvent){
    e.preventDefault();setError(false);
    try{const r=await fetch("/api/qa/admin-signin",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token})});
      if(!r.ok)throw Error();setToken("");setOk(true);}catch{setError(true);}
  }
  return <main className="wrap" style={{maxWidth:900,paddingTop:40,paddingBottom:40}}>
    <p className="eyebrow">SIRLEY GÓMEZ · LABORATORIO LOCAL</p>
    <h1 style={{fontSize:42}}>Panel de pagos de prueba</h1>
    {ok?<>{QA_INTAKE&&<p><a className="text-link" href="/sandbox/request" target="_blank" rel="noopener noreferrer">Abrir formulario de cliente (prueba) ↗</a></p>}<PaymentAdmin content={fixture as unknown as SiteContent} revision={1}/>{QA_NOTIFICATIONS&&<NotificationInbox/>}</>:<form className="booking-form" onSubmit={signin}>
      <p>Autenticación temporal local de operador; no es la cuenta real de Supabase.</p>
      <label>Token privado<input type="password" value={token} onChange={e=>setToken(e.target.value)} autoComplete="off" required/></label>
      <button className="button" disabled={!token}>Entrar al panel de prueba</button>
      {error&&<p role="alert" className="form-error">No autorizado.</p>}
    </form>}
  </main>;
}
const root=document.getElementById("root");if(!root)throw new Error("MISSING_ROOT");
createRoot(root).render(QA_INTAKE&&location.pathname==="/sandbox/request"?<IntakeClient revision={1}/>:location.pathname==="/sandbox/payment"||location.pathname==="/payment/result"?
  <CapabilityPayment result={location.pathname==="/payment/result"}/>:<Operator/>);
