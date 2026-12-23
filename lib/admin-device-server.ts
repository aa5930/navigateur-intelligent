import { createClient } from "@supabase/supabase-js";
import { getAuthenticatedRequestUser } from "@/lib/supabase/request-auth";

export const ADMIN_DEVICE_COOKIE = "trajet_admin_device";

export function readAdminDeviceToken(request: Request) {
  const cookie = request.headers.get("cookie") ?? "";
  const entry = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(ADMIN_DEVICE_COOKIE + "="));
  return entry ? decodeURIComponent(entry.slice(ADMIN_DEVICE_COOKIE.length + 1)) : "";
}

export async function getAdminDeviceContext(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!bearer) return null;
  const user = await getAuthenticatedRequestUser(request);
  if (!user) return null;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return null;
  const supabase = createClient(url, key, {
    global: { headers: { Authorization: "Bearer " + bearer } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return { supabase, user };
}
