import { NextResponse } from "next/server";
import { getAdminDeviceContext, readAdminDeviceToken } from "@/lib/admin-device-server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const context = await getAdminDeviceContext(request);
  const token = readAdminDeviceToken(request);
  if (!context || !token) return NextResponse.json({ authorized: false }, { status: 200 });
  const { data, error } = await context.supabase.rpc("admin_device_check", { p_token: token });
  return NextResponse.json({ authorized: !error && data === true }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: Request) {
  const response = NextResponse.json({ ok: true });
  response.cookies.set("trajet_admin_device", "", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/api/admin-device", maxAge: 0 });
  return response;
}
