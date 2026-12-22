import { timingSafeEqual } from "node:crypto";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type CheckResult = {
  status: "ok" | "error" | "skipped";
  durationMs: number;
  statusCode?: number;
  message: string;
};

function isAuthorized(request: Request) {
  const expected = process.env.MAINTENANCE_AGENT_SECRET;
  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!expected || !supplied) return false;
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length && timingSafeEqual(expectedBuffer, suppliedBuffer);
}

async function checkService(
  name: string,
  operation: () => Promise<{ statusCode?: number; message: string }>,
): Promise<[string, CheckResult]> {
  const startedAt = Date.now();
  try {
    const result = await operation();
    return [name, {
      status: "ok",
      durationMs: Date.now() - startedAt,
      ...result,
    }];
  } catch (error) {
    return [name, {
      status: "error",
      durationMs: Date.now() - startedAt,
      message: error instanceof Error ? error.message : "Contrôle impossible.",
    }];
  }
}

async function fetchCheck(url: string, init?: RequestInit) {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) {
    throw new Error("Le service a répondu avec le statut " + response.status + ".");
  }
  return { statusCode: response.status, message: "Service joignable." };
}

export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return Response.json({ error: "Accès non autorisé." }, { status: 401 });
  }

  const checks: Record<string, CheckResult> = {};
  const tomtomKey = process.env.TOMTOM_API_KEY;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  const tasks: Promise<[string, CheckResult]>[] = [
    checkService("application", async () => ({ message: "API de surveillance opérationnelle." })),
    checkService("communes_fr", () =>
      fetchCheck("https://geo.api.gouv.fr/communes?codePostal=59330&fields=nom&format=json"),
    ),
  ];

  if (tomtomKey) {
    const params = new URLSearchParams({
      query: "Limont-Fontaine, France",
      countryCodesIso2: "FR",
      maxResults: "1",
    });
    tasks.push(checkService("tomtom_geocoding", () =>
      fetchCheck("https://api.tomtom.com/maps/orbis/places/geocode?" + params.toString(), {
        headers: {
          "TomTom-Api-Key": tomtomKey,
          "TomTom-Api-Version": "2",
          "Attributes": "results(title,position,address)",
          "Accept-Language": "fr-FR",
        },
      }),
    ));
  } else {
    checks.tomtom_geocoding = {
      status: "error",
      durationMs: 0,
      message: "La variable TOMTOM_API_KEY est absente.",
    };
  }

  if (supabaseUrl && supabaseKey) {
    tasks.push(checkService("supabase_auth", () =>
      fetchCheck(supabaseUrl.replace(/\/$/, "") + "/auth/v1/health", {
        headers: { apikey: supabaseKey },
      }),
    ));
  } else {
    checks.supabase_auth = {
      status: "error",
      durationMs: 0,
      message: "La configuration publique Supabase est incomplète.",
    };
  }

  const results = await Promise.all(tasks);
  for (const [name, result] of results) checks[name] = result;

  const failed = Object.entries(checks)
    .filter(([, result]) => result.status === "error")
    .map(([name]) => name);
  const overall = failed.length ? "degraded" : "ok";

  return Response.json({
    service: "Navigateur Intelligent",
    checkedAt: new Date().toISOString(),
    overall,
    failed,
    checks,
  }, {
    status: failed.length ? 503 : 200,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
