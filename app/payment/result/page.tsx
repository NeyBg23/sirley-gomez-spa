import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { authorizedAdmin } from "@/lib/server";
import { stripePreviewEnabled,stripeManualPreviewEnabled } from "@/lib/stripe-preview";
import PaymentResult from "./result-client";
import CapabilityPayment from "../../sandbox/payment/capability-payment";

export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false},referrer:"no-referrer" as const,title:"Stripe Sandbox · estado de reserva"};
export default async function ResultPage({searchParams}:{searchParams:Promise<{lang?:string}>}) {
  if(!stripePreviewEnabled((await headers()).get("host")))notFound();
  const manual=stripeManualPreviewEnabled((await headers()).get("host"));
  if(!manual&&!await authorizedAdmin())notFound();
  const lang=(await searchParams).lang==="en"?"en":"es";
  // Deliberately ignore session_id and cancelled in the callback URL.
  return manual?<CapabilityPayment result lang={lang}/>:<PaymentResult lang={lang}/>;
}
