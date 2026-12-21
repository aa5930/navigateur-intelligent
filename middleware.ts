import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// L'accès à l'application est ouvert à la demande du propriétaire.
// La logique métier et les protections d'authentification restent inchangées.
// Déclenche une nouvelle publication Netlify depuis la branche main.
export function middleware(_request: NextRequest) {
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
