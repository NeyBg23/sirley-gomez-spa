import React from "react";
import { createRoot } from "react-dom/client";
import { BookingForm } from "../../app/spa-site";
import PaymentResult from "../../app/payment/result/result-client";
import type { SiteContent } from "../../lib/content";

import { fixture } from "./local-preview-fixture";

const lang=new URLSearchParams(location.search).get("lang")==="en"?"en":"es";
const root=document.getElementById("root");
if(!root)throw new Error("LOCAL_PREVIEW_ROOT_MISSING");
document.documentElement.lang=lang;
if(location.pathname==="/payment/result"){
  createRoot(root).render(<PaymentResult lang={lang}/>);
}else{
  createRoot(root).render(<main className="wrap section-space" style={{maxWidth:680,paddingTop:40,paddingBottom:40}}>
    <p className="eyebrow">{lang==="es"?"SIRLEY GÓMEZ SPA · LABORATORIO LOCAL":"SIRLEY GÓMEZ SPA · LOCAL LAB"}</p>
    <h1 style={{fontSize:42,marginBottom:12}}>{lang==="es"?"Reserva automática de prueba":"Automatic test booking"}</h1>
    <p>{lang==="es"?"Usa Cliente prueba, 0000000000 y qa@example.com. El único importe es USD 1 de prueba.":"Use Cliente prueba, 0000000000 and qa@example.com. The only amount is a USD 1 test amount."}</p>
    <BookingForm content={fixture as unknown as SiteContent} initialService="qa-single" lang={lang} sandbox initialRevision={1}/>
  </main>);
}
