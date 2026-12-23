import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { getAdminDeviceContext } from "@/lib/admin-device-server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const context = await getAdminDeviceContext(request);
  if (!context) {
    return NextResponse.json({ error: "Connecte-toi d'abord à Trajet avec ton compte habituel." }, { status: 401 });
  }

  let body: { currentCode?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Requête invalide." }, { status: 400 });
  }

  const currentCode = String(body.currentCode ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(currentCode)) {
    return NextResponse.json({ error: "La clé initiale doit contenir 64 caractères hexadécimaux." }, { status: 400 });
  }

  const newCode = randomBytes(32).toString("hex");
  const newCodeHash = createHash("sha256").update(newCode).digest("hex");
  const { data, error } = await context.supabase.rpc("admin_rotate_activation_key", {
    p_current_code: currentCode,
    p_new_code_hash: newCodeHash,
  });

  if (error || data !== true) {
    return NextResponse.json(
      { error: "Clé initiale invalide ou déjà utilisée. Aucune nouvelle clé n'a été créée." },
      { status: 403 },
    );
  }

  return NextResponse.json({
    ok: true,
    activationCode: newCode,
    message: "Nouvelle clé créée. Copie-la et utilise-la pour enregistrer cet appareil.",
  });
}
