import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { authorizedAdmin } from "@/lib/server";
import { stripePreviewEnabled } from "@/lib/stripe-preview";
import PaymentResult from "./result-client";

export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false},title:"Stripe Sandbox · estado de reserva"};
export default async function ResultPage({searchParams}:{searchParams:Promise<{lang?:string}>}) {
  if(!stripePreviewEnabled((await headers()).get("host")))notFound();
  if(!await authorizedAdmin())notFound();
  const lang=(await searchParams).lang==="en"?"en":"es";
  // Deliberately ignore session_id and cancelled in the callback URL.
  return <PaymentResult lang={lang}/>;
}
