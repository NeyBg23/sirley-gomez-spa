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
