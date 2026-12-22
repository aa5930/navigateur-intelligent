import { createClient } from "@supabase/supabase-js";
import webpush from "web-push";

export const dynamic = "force-dynamic";

const allowedEvents = new Set(["tour_completed", "traffic_alert", "route_update", "test"]);

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || "mailto:notifications@example.com";
  if (!token || !url || !key) return Response.json({ error: "Authentification requise." }, { status: 401 });
  if (!publicKey || !privateKey) return Response.json({ error: "Service push non configuré." }, { status: 503 });

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData.user) return Response.json({ error: "Session invalide." }, { status: 401 });

  const body = await request.json().catch(() => ({}));
  const eventType = String(body?.eventType || "");
  if (!allowedEvents.has(eventType)) return Response.json({ error: "Type d'alerte non autorisé." }, { status: 400 });
  const title = typeof body?.title === "string" ? body.title.slice(0, 100) : "Trajet";
  const message = typeof body?.body === "string" ? body.body.slice(0, 220) : "Une information concernant ta tournée est disponible.";
  const { data: subscriptions, error } = await supabase.from("push_subscriptions").select("id,subscription").eq("user_id", userData.user.id);
  if (error) return Response.json({ error: "Impossible de charger les appareils inscrits." }, { status: 500 });
  if (!subscriptions?.length) return Response.json({ sent: 0, reason: "no_subscriptions" });

  webpush.setVapidDetails(subject, publicKey, privateKey);
  let sent = 0;
  const expired: string[] = [];
  let failed = 0;
  let lastFailureCode: number | null = null;
  await Promise.all(subscriptions.map(async (row) => {
    try {
      await webpush.sendNotification(row.subscription, JSON.stringify({
        title,
        body: message,
        tag: eventType + "-" + Date.now(),
        url: "/",
      }));
      sent += 1;
    } catch (pushError) {
      failed += 1;
      const statusCode = (pushError as { statusCode?: number }).statusCode;
      if (typeof statusCode === "number") lastFailureCode = statusCode;
      if (statusCode === 404 || statusCode === 410) expired.push(row.id);
    }
  }));
  if (expired.length) await supabase.from("push_subscriptions").delete().in("id", expired);
  return Response.json({
    sent,
    expired: expired.length,
    failed,
    ...(failed > 0 ? { reason: "push_delivery_failed", statusCode: lastFailureCode } : {}),
  });
}