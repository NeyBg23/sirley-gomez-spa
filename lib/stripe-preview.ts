import "server-only";
import { previewAllowed } from "./stripe-preview-config";

// Preview only, with separate admin authorization in pages and Edge API.
export function stripePreviewEnabled(host:string|null):boolean {
  return previewAllowed(host,key=>process.env[key]);
}
