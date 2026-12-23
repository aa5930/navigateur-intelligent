import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { ADMIN_DEVICE_COOKIE, getAdminDeviceContext } from "@/lib/admin-device-server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const context = await getAdminDeviceContext(request);
  if (!context) return NextResponse.json({ error: "Connecte-toi d'abord à Trajet." }, { status: 401 });
  let body: { activationCode?: string; deviceName?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Requête invalide." }, { status: 400 }); }
  const activationCode = String(body.activationCode ?? "").trim();
  const deviceName = String(body.deviceName ?? "iPhone administrateur").trim().slice(0, 80);
  if (!/^[a-f0-9]{64}$/i.test(activationCode)) return NextResponse.json({ error: "Clé d'activation invalide." }, { status: 400 });

  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const { data, error } = await context.supabase.rpc("admin_enroll_device", {
    p_activation_code: activationCode,
    p_token_hash: tokenHash,
    p_device_name: deviceName || "iPhone administrateur",
  });
  if (error || data !== true) return NextResponse.json({ error: "Clé déjà utilisée ou invalide. Aucun appareil n'a été enregistré." }, { status: 403 });

  const response = NextResponse.json({ ok: true, message: "Cet appareil est maintenant autorisé comme administrateur." });
  response.cookies.set(ADMIN_DEVICE_COOKIE, token, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict",
    path: "/api/admin-device", maxAge: 60 * 60 * 24 * 365,
  });
  return response;
}
