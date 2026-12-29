import {headers} from "next/headers";
import {notFound} from "next/navigation";
import {stripeIntakePreviewEnabled} from "@/lib/stripe-preview";
import {readContent} from "@/lib/server";
import IntakeClient from "./intake-client";
export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false},referrer:"no-referrer" as const,title:"Solicitar cita · Stripe Sandbox"};
export default async function RequestPage({searchParams}:{searchParams:Promise<{lang?:string}>}){
  if(!stripeIntakePreviewEnabled((await headers()).get("host")))notFound();
  const {content,revision}=await readContent();
  if(!content.services.some(s=>s.id==="qa-single"&&s.active&&s.price===1&&s.sessions===1))notFound();
  return <IntakeClient revision={revision} lang={(await searchParams).lang==="en"?"en":"es"}/>;
}
