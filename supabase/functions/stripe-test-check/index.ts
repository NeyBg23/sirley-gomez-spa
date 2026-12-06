// Read-only sandbox diagnostic; never creates Stripe or database records.
const reply = (body: Record<string, unknown>, status=200) => Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
Deno.serve(async (req) => {
  if (req.method !== "POST") return reply({error:"METHOD_NOT_ALLOWED"},405);
  // Modern Supabase server secret on apikey; fail closed, no legacy JWT dependency.
  let expected: unknown;
  try { expected = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default; }
  catch { return reply({error:"AUTH_CONFIGURATION_MISSING"},503); }
  const supplied = req.headers.get("apikey");
  if (typeof expected !== "string" || !expected.startsWith("sb_secret_"))
    return reply({error:"AUTH_CONFIGURATION_MISSING"},503);
  if (!supplied || !supplied.startsWith("sb_secret_") || supplied.length > 512)
    return reply({error:"FORBIDDEN"},403);
  const encoder = new TextEncoder();
  const [aHash,bHash] = await Promise.all([expected,supplied].map(async value => new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(value)))));
  let difference = 0;
  for (let i = 0; i < aHash.length; i++) difference |= aHash[i] ^ bHash[i];
  if (difference !== 0) return reply({error:"FORBIDDEN"},403);
  const secret = Deno.env.get("STRIPE_TEST_SECRET_KEY");
  if (!secret?.startsWith("sk_test_")) return reply({error:"TEST_KEY_MISSING_OR_INVALID"},503);
  try {
    const headers={Authorization:"Bearer "+secret};
    const account=await fetch("https://api.stripe.com/v1/account",{headers,signal:AbortSignal.timeout(10000)});
    if(!account.ok) return reply({error:"STRIPE_ACCOUNT_CHECK_FAILED",stripeStatus:account.status},502);
    const a=await account.json();
    if(a.id !== "acct_1UjkPlQ3GRVwfYIA") return reply({error:"UNEXPECTED_STRIPE_ACCOUNT"},409);
    const balance=await fetch("https://api.stripe.com/v1/balance",{headers,signal:AbortSignal.timeout(10000)});
    if(!balance.ok) return reply({error:"STRIPE_MODE_CHECK_FAILED",stripeStatus:balance.status},502);
    const b=await balance.json();
    if(b.livemode!==false) return reply({error:"NOT_SANDBOX"},409);
    return reply({status:"PASS",account_match:true,livemode:false,charges_created:0,database_modified:false});
  } catch {return reply({error:"STRIPE_CONNECTION_FAILED"},502);}
});