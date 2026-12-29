import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { stripeManualPreviewEnabled } from "@/lib/stripe-preview";
import CapabilityPayment from "./capability-payment";
export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false},referrer:"no-referrer" as const,title:"Stripe Sandbox · pago de cita"};
export default async function PaymentLinkPage(){
  if(!stripeManualPreviewEnabled((await headers()).get("host")))notFound();
  return <CapabilityPayment/>;
}
