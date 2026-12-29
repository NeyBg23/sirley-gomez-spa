import "server-only";
import { previewAllowed,manualPreviewAllowed } from "./stripe-preview-config";

// Preview only, with separate admin authorization in pages and Edge API.
export function stripePreviewEnabled(host:string|null):boolean {
  return previewAllowed(host,key=>process.env[key]);
}

export function stripeManualPreviewEnabled(host:string|null):boolean {
  return manualPreviewAllowed(host,key=>process.env[key]);
}
