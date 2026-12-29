import Link from "next/link";
import { headers } from "next/headers";
import { notFound,redirect } from "next/navigation";
import { authorizedAdmin, readContent } from "@/lib/server";
import { stripePreviewEnabled,stripeManualPreviewEnabled } from "@/lib/stripe-preview";
import { BookingForm, Brand } from "../../spa-site";

export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false},title:"Stripe Sandbox · Sirley Gómez"};
export default async function BookingPreview({searchParams}:{searchParams:Promise<{lang?:string}>}) {
  if(!stripePreviewEnabled((await headers()).get("host")))notFound();
  if(!await authorizedAdmin())notFound();
  if(stripeManualPreviewEnabled((await headers()).get("host")))redirect("/admin/payments");
  const {content,revision}=await readContent();
  const lang=(await searchParams).lang==="en"?"en":"es";
  return <main className="wrap section-space">
    <Brand small/>
    <h1>{lang==="es"?"Reserva automática · entorno de prueba":"Automatic booking · test environment"}</h1>
    <p role="status">{lang==="es"?"Vista privada. No uses tarjetas ni datos reales.":"Private preview. Do not use real cards or personal details."}</p>
    <BookingForm content={content} initialService="" lang={lang} sandbox initialRevision={revision}/>
    <Link href="/admin">{lang==="es"?"Volver al panel":"Back to dashboard"}</Link>
  </main>;
}
