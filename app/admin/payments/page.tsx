import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { authorizedAdmin,readContent } from "@/lib/server";
import { stripeManualPreviewEnabled } from "@/lib/stripe-preview";
import PaymentAdmin from "./payment-admin";

export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false},referrer:"no-referrer" as const,title:"Pagos de prueba · Sirley Gómez"};
export default async function PaymentAdminPage(){
  if(!stripeManualPreviewEnabled((await headers()).get("host"))||!await authorizedAdmin())notFound();
  const {content,revision}=await readContent();
  return <main className="wrap section-space" style={{maxWidth:900,paddingTop:40}}>
    <Link className="text-link" href="/admin">← Volver al panel</Link>
    <p className="eyebrow" style={{marginTop:24}}>SIRLEY GÓMEZ · STRIPE SANDBOX</p>
    <h1 style={{fontSize:42}}>Solicitudes y pagos de prueba</h1>
    <PaymentAdmin content={content} revision={revision}/>
  </main>;
}
