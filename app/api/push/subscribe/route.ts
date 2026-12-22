import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

async function getUserClient(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!token || !url || !key) return null;
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return null;
  return { client, user: data.user };
}

export async function POST(request: Request) {
  const auth = await getUserClient(request);
  if (!auth) return Response.json({ error: "Authentification requise." }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  const subscription = body?.subscription;
  if (!subscription || typeof subscription.endpoint !== "string" || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return Response.json({ error: "Abonnement de notification invalide." }, { status: 400 });
  }
  const { error } = await auth.client.from("push_subscriptions").upsert({
    user_id: auth.user.id,
    endpoint: subscription.endpoint,
    subscription,
    updated_at: new Date().toISOString(),
  }, { onConflict: "endpoint" });
  if (error) return Response.json({ error: "Enregistrement impossible : " + error.message }, { status: 500 });
  return Response.json({ saved: true });
}

export async function DELETE(request: Request) {
  const auth = await getUserClient(request);
  if (!auth) return Response.json({ error: "Authentification requise." }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  if (typeof body?.endpoint !== "string") return Response.json({ error: "Adresse d'abonnement manquante." }, { status: 400 });
  const { error } = await auth.client.from("push_subscriptions").delete().eq("user_id", auth.user.id).eq("endpoint", body.endpoint);
  if (error) return Response.json({ error: "Suppression impossible." }, { status: 500 });
  return Response.json({ deleted: true });
}