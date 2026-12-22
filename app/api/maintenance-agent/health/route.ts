import { timingSafeEqual } from "node:crypto";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type CheckResult = {
  status: "ok" | "error" | "skipped";
  durationMs: number;
  statusCode?: number;
  message: string;
};

type Coordinate = [number, number];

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
    return [name, { status: "ok", durationMs: Date.now() - startedAt, ...result }];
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
  if (!response.ok) throw new Error("Le service a répondu avec le statut " + response.status + ".");
  return { statusCode: response.status, message: "Service joignable." };
}

async function geocodeProbe(query: string, apiKey: string): Promise<Coordinate> {
  const params = new URLSearchParams({ query, countryCodesIso2: "FR", maxResults: "1" });
  const response = await fetch("https://api.tomtom.com/maps/orbis/places/geocode?" + params.toString(), {
    headers: {
      "TomTom-Api-Key": apiKey,
      "TomTom-Api-Version": "2",
      "Attributes": "results(title,position,address)",
      "Accept-Language": "fr-FR",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("Géocodage de contrôle refusé (" + response.status + ").");
  const data = await response.json();
  const coordinates = data?.results?.[0]?.position?.coordinates;
  if (!Array.isArray(coordinates) || !Number.isFinite(Number(coordinates[0])) || !Number.isFinite(Number(coordinates[1]))) {
    throw new Error("Le géocodeur n'a retourné aucune coordonnée exploitable.");
  }
  return [Number(coordinates[0]), Number(coordinates[1])];
}

async function runRouteProbe(apiKey: string): Promise<Coordinate[]> {
  const [depot, quarry] = await Promise.all([
    geocodeProbe("87 Rue du Vieux Mesnil, 59330 Boussières-sur-Sambre, France", apiKey),
    geocodeProbe("Limont-Fontaine, Nord, France", apiKey),
  ]);
  const url = "https://router.project-osrm.org/route/v1/driving/" +
    depot.join(",") + ";" + quarry.join(",") +
    "?overview=full&geometries=geojson&steps=false";
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(18000),
  });
  if (!response.ok) throw new Error("Le moteur OSRM a répondu avec le statut " + response.status + ".");
  const data = await response.json();
  const route = data?.routes?.[0];
  const coordinates = route?.geometry?.coordinates;
  if (data?.code !== "Ok" || !Array.isArray(coordinates) || coordinates.length < 2) {
    throw new Error("Le moteur OSRM n'a pas retourné de tracé routier exploitable.");
  }
  return coordinates as Coordinate[];
}

async function runTrafficProbe(route: Coordinate[], apiKey: string) {
  const lons = route.map((point) => point[0]);
  const lats = route.map((point) => point[1]);
  const padding = 0.02;
  const bbox = [
    Math.min(...lons) - padding,
    Math.min(...lats) - padding,
    Math.max(...lons) + padding,
    Math.max(...lats) + padding,
  ].join(",");
  const params = new URLSearchParams({ apiVersion: "2", bbox, timeValidity: "present" });
  const response = await fetch("https://api.tomtom.com/maps/orbis/traffic/incidents/details?" + params.toString(), {
    headers: {
      "TomTom-Api-Key": apiKey,
      "TomTom-Api-Version": "2",
      "Accept": "application/json",
      "Accept-Language": "fr-FR",
      "Attributes": "incidents(type,geometry(type,coordinates),properties(id,iconCategory,magnitudeOfDelay,events(description),from,to,lengthInMeters,delayInSeconds,roadNumbers,lastReportTime))",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("L'analyse des incidents TomTom a répondu avec le statut " + response.status + ".");
  const data = await response.json();
  if (!Array.isArray(data?.incidents)) throw new Error("La réponse TomTom ne contient pas la liste des incidents attendue.");
  return data.incidents.length;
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
    tasks.push(checkService("tomtom_geocoding", () =>
      fetchCheck("https://api.tomtom.com/maps/orbis/places/geocode?" + new URLSearchParams({
        query: "Limont-Fontaine, France",
        countryCodesIso2: "FR",
        maxResults: "1",
      }).toString(), {
        headers: {
          "TomTom-Api-Key": tomtomKey,
          "TomTom-Api-Version": "2",
          "Attributes": "results(title,position,address)",
          "Accept-Language": "fr-FR",
        },
      }),
    ));

    const routeProbe = runRouteProbe(tomtomKey);
    tasks.push(checkService("route_calculation_osrm", async () => {
      const route = await routeProbe;
      return { message: "Géocodage du dépôt et de CBS puis calcul OSRM réussis (" + route.length + " points)." };
    }));
    tasks.push(checkService("traffic_incidents_tomtom", async () => {
      const route = await routeProbe;
      const incidentCount = await runTrafficProbe(route, tomtomKey);
      return { message: "Analyse des incidents TomTom réussie. " + incidentCount + " incident(s) brut(s) dans la zone de contrôle." };
    }));
  } else {
    checks.tomtom_geocoding = { status: "error", durationMs: 0, message: "La variable TOMTOM_API_KEY est absente." };
    checks.route_calculation_osrm = { status: "error", durationMs: 0, message: "Test impossible : clé TomTom absente." };
    checks.traffic_incidents_tomtom = { status: "error", durationMs: 0, message: "Test impossible : clé TomTom absente." };
  }

  if (supabaseUrl && supabaseKey) {
    tasks.push(checkService("supabase_auth", () =>
      fetchCheck(supabaseUrl.replace(/\/$/, "") + "/auth/v1/health", {
        headers: { apikey: supabaseKey },
      }),
    ));
  } else {
    checks.supabase_auth = { status: "error", durationMs: 0, message: "La configuration publique Supabase est incomplète." };
  }

  const vapidPublic = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const vapidPrivate = process.env.VAPID_PRIVATE_KEY;
  tasks.push(checkService("push_configuration", async () => {
    if (!vapidPublic || !vapidPrivate || !supabaseUrl || !supabaseKey) {
      throw new Error("Configuration Web Push ou Supabase incomplète.");
    }
    return { message: "Clés Web Push et configuration Supabase présentes. Aucun message de test n'a été envoyé." };
  }));

  const results = await Promise.all(tasks);
  for (const [name, result] of results) checks[name] = result;

  const failed = Object.entries(checks)
    .filter(([, result]) => result.status === "error")
    .map(([name]) => name);
  return Response.json({
    service: "Navigateur Intelligent",
    checkedAt: new Date().toISOString(),
    overall: failed.length ? "degraded" : "ok",
    failed,
    checks,
    notes: {
      push: "La surveillance vérifie la configuration, sans envoyer de notification réelle.",
      route: "Le contrôle calcule un itinéraire synthétique entre le dépôt et CBS ; il ne modifie aucune tournée utilisateur.",
    },
  }, {
    status: failed.length ? 503 : 200,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
