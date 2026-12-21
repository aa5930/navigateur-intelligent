import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

const allowedEvents = new Set(["login", "tour_created", "tour_completed"]);

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!accessToken) return Response.json({ error: "Authentification requise." }, { status: 401 });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !publishableKey) {
    return Response.json({ sent: false, reason: "supabase_not_configured" }, { status: 503 });
  }

  const supabase = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.auth.getUser(accessToken);
  if (error || !data.user) return Response.json({ error: "Session invalide." }, { status: 401 });

  const body = await request.json().catch(() => ({}));
  const eventType = String(body?.eventType ?? "");
  if (!allowedEvents.has(eventType)) return Response.json({ error: "Événement non autorisé." }, { status: 400 });

  const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
  const resendApiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.NOTIFICATION_FROM_EMAIL;
  if (!adminEmail || !resendApiKey || !fromEmail) {
    return Response.json({ sent: false, reason: "notification_not_configured" });
  }

  const title = typeof body?.title === "string" ? body.title.slice(0, 120) : "";
  const label = eventType === "login" ? "Connexion à Trajet" : eventType === "tour_completed" ? "Tournée terminée" : "Nouvelle tournée créée";
  const userEmail = data.user.email ?? "Adresse non communiquée";
  const html = `<h2>${label}</h2><p>Un utilisateur vient d'utiliser Trajet.</p><p><strong>Compte :</strong> ${escapeHtml(userEmail)}</p>${title ? `<p><strong>Tournée :</strong> ${escapeHtml(title)}</p>` : ""}<p>Date : ${new Date().toLocaleString("fr-FR", { timeZone: "Europe/Paris" })}</p>`;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [adminEmail],
      subject: `Trajet — ${label}`,
      html,
    }),
  });

  if (!response.ok) {
    const details = await response.text().catch(() => "");
    return Response.json({ sent: false, error: details.slice(0, 300) }, { status: 502 });
  }

  return Response.json({ sent: true });
}

function escapeHtml(value: string) {
  const replacements: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (character) => replacements[character] ?? character);
}
