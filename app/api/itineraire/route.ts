export const dynamic = "force-dynamic";
export const revalidate = 0;

type InputStop = { kind?: string; place: string };

const DEPOT = "87 Rue de Vieux-Mesnil, 59330 Boussières-sur-Sambre, France";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const stops = body?.stops as InputStop[];
    if (!Array.isArray(stops) || stops.length < 1 || stops.length > 20) {
      return Response.json({ error: "Ajoute entre 1 et 20 étapes pour calculer le parcours." }, { status: 400 });
    }
    const names = [DEPOT, ...stops.map((stop) => String(stop.place || "").trim())];
    if (names.some((name) => !name)) {
      return Response.json({ error: "Une étape ne contient pas de lieu." }, { status: 400 });
    }

    const coordinates: [number, number][] = [];
    for (const name of names) {
      const normalized = name.toLowerCase();
      const placeAliases: Record<string, string> = {
        "saint-amand": "Saint-Amand-les-Eaux, Nord, France",
        "carrière de limont-fontaine": "Limont-Fontaine, Nord, France",
        "carriere de limont-fontaine": "Limont-Fontaine, Nord, France",
        "feignies": "Feignies, Nord, France",
      };
      const query = name === DEPOT ? name : (placeAliases[normalized] || name + ", Nord, France");
      const url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" + encodeURIComponent(query);
      const response = await fetch(url, {
        cache: "no-store",
        headers: { "User-Agent": "TrajetOpenRoutePreview/1.0 (route planning; contact via website)" },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("Le service de recherche de lieux est temporairement indisponible.");
      const results = await response.json();
      if (!Array.isArray(results) || !results[0]) {
        throw new Error("Lieu introuvable : " + name + ". Vérifie son orthographe ou précise la commune.");
      }
      coordinates.push([Number(results[0].lon), Number(results[0].lat)]);
    }

    const coordString = coordinates.map(([lon, lat]) => lon + "," + lat).join(";");
    const routeUrl = "https://router.project-osrm.org/route/v1/driving/" + coordString + "?overview=full&geometries=geojson&steps=false";
    const routeResponse = await fetch(routeUrl, { cache: "no-store", signal: AbortSignal.timeout(20000) });
    if (!routeResponse.ok) throw new Error("Le calcul du parcours est indisponible pour le moment.");
    const routeData = await routeResponse.json();
    const route = routeData?.routes?.[0];
    if (!route || !route.geometry?.coordinates) {
      throw new Error("Aucun itinéraire routier trouvé entre ces étapes.");
    }

    return Response.json({
      depot: { name: DEPOT, coordinate: coordinates[0] },
      stops: stops.map((stop, index) => ({
        kind: stop.kind || "Étape",
        place: stop.place,
        coordinate: coordinates[index + 1],
      })),
      geometry: route.geometry.coordinates,
      distanceKm: Math.round(route.distance / 100) / 10,
      durationMinutes: Math.round(route.duration / 60),
      source: "OpenStreetMap / OSRM",
      note: "Aperçu routier indicatif, sans données de trafic en temps réel.",
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Impossible de calculer le parcours." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } },
    );
  }
}
