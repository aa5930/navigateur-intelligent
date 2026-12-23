import { NextResponse } from "next/server";
import { getAdminDeviceContext, readAdminDeviceToken } from "@/lib/admin-device-server";

export const dynamic = "force-dynamic";

async function authorized(request: Request) {
  const context = await getAdminDeviceContext(request);
  const token = readAdminDeviceToken(request);
  if (!context || !token) return null;
  const { data, error } = await context.supabase.rpc("admin_device_check", { p_token: token });
  return !error && data === true ? { ...context, token } : null;
}

export async function GET(request: Request) {
  const context = await authorized(request);
  if (!context) return NextResponse.json({ error: "Appareil administrateur non autorisé." }, { status: 403 });
  const { data, error } = await context.supabase.rpc("admin_device_list_map_points", { p_token: context.token });
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ points: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const context = await authorized(request);
  if (!context) return NextResponse.json({ error: "Appareil administrateur non autorisé." }, { status: 403 });
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Requête invalide." }, { status: 400 }); }
  const { data, error } = await context.supabase.rpc("admin_device_upsert_map_point", {
    p_token: context.token, p_id: body.id ?? null, p_name: body.name, p_kind: body.kind,
    p_latitude: body.latitude, p_longitude: body.longitude, p_radius_m: body.radius_m,
  });
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ point: data });
}

export async function DELETE(request: Request) {
  const context = await authorized(request);
  if (!context) return NextResponse.json({ error: "Appareil administrateur non autorisé." }, { status: 403 });
  let body: { id?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Requête invalide." }, { status: 400 }); }
  const { data, error } = await context.supabase.rpc("admin_device_delete_map_point", { p_token: context.token, p_id: body.id });
  if (error || data !== true) return NextResponse.json({ error: error?.message ?? "Point introuvable." }, { status: 400 });
  return NextResponse.json({ ok: true });
}
