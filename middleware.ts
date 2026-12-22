import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Fermeture temporaire volontaire pendant les vérifications et modifications.
// Ce verrou sera retiré uniquement après les tests et la validation de production.
const MAINTENANCE_MODE = process.env.SITE_MAINTENANCE_MODE !== "false";

export function middleware(_request: NextRequest) {
  if (!MAINTENANCE_MODE) return NextResponse.next();

  return new NextResponse(
    `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trajet — Maintenance</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#101827;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif}
main{max-width:520px;text-align:center;padding:36px 28px;border:1px solid #334155;border-radius:20px;background:#182438}
.mark{font-size:42px}h1{font-size:27px;margin:14px 0}p{color:#cbd5e1;line-height:1.6;margin:10px 0}
small{display:block;color:#94a3b8;margin-top:24px}
</style>
</head>
<body><main><div class="mark">🛠️</div><h1>Site temporairement fermé</h1><p>Trajet est momentanément indisponible pendant une opération de vérification et de maintenance.</p><p>Merci de réessayer ultérieurement.</p><small>Trajet — Maintenance temporaire</small></main></body>
</html>`,
    { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store, max-age=0" } }
  );
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/maintenance-agent/health).*)"],
};
