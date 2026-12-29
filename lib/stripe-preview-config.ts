// Pure gate used by the server wrapper and offline QA. It never reads keys.
type PreviewEnv = (key: string)=>string|undefined;
export function previewAllowed(host:string|null,env:PreviewEnv):boolean {
  if (env("STRIPE_SANDBOX_PREVIEW_ENABLED")!=="true" || !host ||
      !env("STRIPE_SANDBOX_PREVIEW_DB_URL") ||
      env("NEXT_PUBLIC_SUPABASE_URL")!==env("STRIPE_SANDBOX_PREVIEW_DB_URL")) return false;
  try {
    const origin=new URL(env("NEXT_PUBLIC_SITE_URL")??"");
    return origin.protocol==="https:" && !origin.username && !origin.password &&
      origin.pathname==="/" && !origin.search && !origin.hash &&
      origin.hostname!=="sirley-gomez-spa.netlify.app" &&
      origin.host.toLowerCase()===host.toLowerCase();
  } catch {return false;}
}

// Separate opt-in. Existing Sandbox gates still apply on both layers.
export function manualPreviewAllowed(host:string|null,env:PreviewEnv):boolean {
  return env("STRIPE_SANDBOX_MANUAL_ENABLED")==="true" && previewAllowed(host,env);
}
export function manualPreviewRoute(route:string):"admin"|"capability"|null {
  if(/^sandbox\/manual\/(request|list|approve|reject|link)$/.test(route))return "admin";
  if(/^sandbox\/manual\/access\/(status|pay)$/.test(route))return "capability";
  return null;
}

export function intakePreviewAllowed(host:string|null,env:PreviewEnv):boolean {
  return env("STRIPE_SANDBOX_INTAKE_ENABLED")==="true" && manualPreviewAllowed(host,env);
}
export function intakePreviewRoute(route:string):"availability"|"request"|"status"|null {
  if(route==="sandbox/intake/availability")return "availability";
  if(route==="sandbox/intake/request")return "request";
  if(route==="sandbox/intake/status")return "status";
  return null;
}
