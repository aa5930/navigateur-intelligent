import { getAuthenticatedRequestUser } from "@/lib/supabase/request-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type InputStop = { kind?: string; place: string };

const DEPOT = "87 Rue du Vieux Mesnil, 59330 Boussières-sur-Sambre, France";

const geocodeCacheGlobal = new Map<string, [number, number]>();
const geofenceRadiusCache = new Map<string, number>();
type GeofenceGeoJSON = { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] };
const geofenceGeometryCache = new Map<string, GeofenceGeoJSON>();
let nominatimQueue: Promise<void> = Promise.resolve();
let lastNominatimRequestAt = 0;

const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function searchNominatim(query: string, communeBoundary = false) {
  const cacheKey = query.toLowerCase() + (communeBoundary ? "|commune" : "|place");
  const cached = geocodeCacheGlobal.get(cacheKey);
  if (cached) return { lon: String(cached[0]), lat: String(cached[1]), geofenceRadiusMeters: geofenceRadiusCache.get(cacheKey) ?? 50, geofenceGeoJSON: geofenceGeometryCache.get(cacheKey) };

  const task = nominatimQueue.then(async (): Promise<{ lon: string; lat: string; geofenceRadiusMeters?: number; geofenceGeoJSON?: GeofenceGeoJSON } | null> => {
    const wait = Math.max(0, 1100 - (Date.now() - lastNominatimRequestAt));
    if (wait) await waitMs(wait);
    let response: Response | null = null;
    let lastNetworkError: unknown = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      lastNominatimRequestAt = Date.now();
      try {
        const params = new URLSearchParams({
          format: "jsonv2",
          polygon_geojson: "1",
          addressdetails: "1",
          limit: communeBoundary ? "10" : "1",
          q: query,
          ...(communeBoundary ? { countrycodes: "fr,be" } : {}),
        });
        response = await fetch(
          "https://nominatim.openstreetmap.org/search?" + params.toString(),
          {
            cache: "no-store",
            headers: {
              "User-Agent": "TrajetOpenRoutePreview/1.1",
              "Accept-Language": "fr",
            },
            signal: AbortSignal.timeout(15000),
          },
        );
      } catch (error) {
        lastNetworkError = error;
        if (attempt === 2) {
          throw new Error("La recherche d'adresses est momentanément inaccessible. Vérifie ta connexion et réessaie dans une minute.");
        }
        await waitMs(1500 * (attempt + 1));
        continue;
      }

      if (response.ok) break;
      if (response.status !== 429 && response.status < 500) {
        throw new Error("Le service de recherche de lieux a refusé la requête (" + response.status + ").");
      }
      if (attempt === 2) {
        throw new Error("Le service de recherche de lieux est temporairement saturé. Réessaie dans une minute.");
      }
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 10000)
        : 2000 * (attempt + 1);
      await waitMs(delay);
    }

    if (!response?.ok) {
      if (lastNetworkError) {
        throw new Error("La recherche d'adresses n'a pas répondu. Réessaie dans une minute.");
      }
      throw new Error("Le service de recherche de lieux est indisponible.");
    }
    const results = await response.json();
    if (Array.isArray(results) && results[0]) {
      const cleanName = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const wantedName = cleanName(query.split(",")[0].replace(/\s*\(\d{4,5}\)\s*$/, "").trim());
      const isPolygon = (item: any) => item?.geojson && (item.geojson.type === "Polygon" || item.geojson.type === "MultiPolygon");
      const inSupportedCountry = (item: any) => ["fr", "be"].includes(String(item?.address?.country_code || "").toLowerCase());
      const requestedPostcode = query.match(/\b\d{4,5}\b/)?.[0];
      const exactNameMatches = communeBoundary ? results.filter((item: any) =>
        inSupportedCountry(item) && cleanName(String(item.name || "")) === wantedName
      ) : [];
      const contextualMatches = requestedPostcode
        ? exactNameMatches.filter((item: any) =>
            cleanName(String(item?.address?.postcode || "")) === requestedPostcode
          )
        : exactNameMatches;
      const uniqueOsmResults = (items: any[]) => [...new Map(
        items.map((item: any) => [String(item.osm_type || "") + ":" + String(item.osm_id || ""), item])
      ).values()];
      const uniqueMatches = uniqueOsmResults(contextualMatches);
      const boundaryMatches = uniqueMatches.filter((item: any) =>
        item.category === "boundary" && item.type === "administrative" && isPolygon(item)
      );
      // Seul un contour administratif peut servir de géofence de commune.
      // Un autre polygone (parc, zone, propriété...) ne doit jamais être accepté.
      // En cas d'homonymes, ne jamais choisir arbitrairement une autre commune.
      const exactBoundary = boundaryMatches.length === 1 ? boundaryMatches[0] : undefined;
      const exactPlace = uniqueMatches.length === 1 ? uniqueMatches[0] : undefined;
      if (communeBoundary && !exactBoundary && !exactPlace) return null;
      const selected = exactBoundary || exactPlace || results[0];
      const coordinate: [number, number] = [Number(selected.lon), Number(selected.lat)];
      geocodeCacheGlobal.set(cacheKey, coordinate);
      const bounds = Array.isArray(selected.boundingbox) ? selected.boundingbox.map(Number) : null;
      let radiusMeters = 50;
      if (bounds?.length === 4 && bounds.every(Number.isFinite)) {
        const [south, north, west, east] = bounds;
        const toRad = (value: number) => value * Math.PI / 180;
        const latDistance = (north - south) * 110540;
        const lonDistance = (east - west) * 111320 * Math.cos(toRad((north + south) / 2));
        const halfDiagonal = Math.hypot(latDistance, lonDistance) / 2;
        radiusMeters = Math.max(50, Math.min(15000, Math.ceil(halfDiagonal + 100)));
      }
      geofenceRadiusCache.set(cacheKey, radiusMeters);
      const rawGeometry = communeBoundary && !exactBoundary ? undefined : selected.geojson;
      const geofenceGeoJSON = rawGeometry && (rawGeometry.type === "Polygon" || rawGeometry.type === "MultiPolygon")
        ? rawGeometry as GeofenceGeoJSON
        : undefined;
      if (geofenceGeoJSON) geofenceGeometryCache.set(cacheKey, geofenceGeoJSON);
      return { ...(selected as { lon: string; lat: string }), geofenceRadiusMeters: radiusMeters, geofenceGeoJSON };
    }
    return null;
  });
  nominatimQueue = task.then(() => undefined, () => undefined);
  return task;
}

type SpeedLimitItem = { road: string; value: string };

function pointToSegmentMeters(point: [number, number], a: [number, number], b: [number, number]) {
  const lat = (point[1] * Math.PI) / 180;
  const scaleX = 111320 * Math.cos(lat);
  const scaleY = 110540;
  const px = point[0] * scaleX, py = point[1] * scaleY;
  const ax = a[0] * scaleX, ay = a[1] * scaleY;
  const bx = b[0] * scaleX, by = b[1] * scaleY;
  const dx = bx - ax, dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

async function readRouteSpeedLimits(routeCoordinates: [number, number][]): Promise<{ items: SpeedLimitItem[]; note: string }> {
  try {
    const sampleCount = Math.min(45, routeCoordinates.length);
    const samples = Array.from({ length: sampleCount }, (_, index) =>
      routeCoordinates[Math.round(index * (routeCoordinates.length - 1) / Math.max(1, sampleCount - 1))]
    );
    const clauses = samples.map(([lon, lat]) =>
      `way(around:25,${lat},${lon})["highway"]["maxspeed"];`
    ).join("\n");
    const query = `[out:json][timeout:8];(\n${clauses}\n);out tags geom;`;
    const response = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: query,
      cache: "no-store",
      signal: AbortSignal.timeout(9000),
    });
    if (!response.ok) throw new Error("OpenStreetMap indisponible");
    const data = await response.json();
    const found = new Map<string, SpeedLimitItem>();
    for (const way of (data.elements || [])) {
      const raw = String(way.tags?.maxspeed || "").trim();
      if (!raw || !/^\d+(?:[.,]\d+)?(?:\s*(?:km\/h|mph))?(?:\s*;\s*\d+(?:[.,]\d+)?(?:\s*(?:km\/h|mph))?)*$/i.test(raw)) continue;
      const geometry = (way.geometry || []).map((p: { lon: number; lat: number }) => [p.lon, p.lat] as [number, number]);
      if (geometry.length < 2) continue;
      let nearest = Infinity;
      for (const sample of samples) {
        for (let i = 0; i < geometry.length - 1; i++) {
          nearest = Math.min(nearest, pointToSegmentMeters(sample, geometry[i], geometry[i + 1]));
          if (nearest <= 25) break;
        }
        if (nearest <= 25) break;
      }
      if (nearest > 25) continue;
      const road = String(way.tags?.name || way.tags?.ref || "Route sans nom").slice(0, 80);
      const value = raw.split(";").map((part: string) => {
        const cleaned = part.trim().replace(",", ".");
        return /mph$/i.test(cleaned) ? cleaned : cleaned.replace(/\s*km\/h$/i, "") + " km/h";
      }).join(" / ");
      found.set(raw + "|" + road, { road, value });
    }
    const items = [...found.values()].slice(0, 12);
    return {
      items,
      note: items.length
        ? "Valeurs cartographiques OpenStreetMap repérées à proximité du tracé. Elles peuvent être incomplètes ou obsolètes."
        : "Aucune limitation exploitable n’a été trouvée dans les données cartographiques pour ce parcours.",
    };
  } catch {
    return {
      items: [],
      note: "Données de limitations momentanément indisponibles. Aucune valeur n’a été estimée.",
    };
  }
}


export async function POST(request: Request) {
  const user = await getAuthenticatedRequestUser(request);
  if (!user) return Response.json({ error: "Authentification requise pour calculer un itinéraire." }, { status: 401 });

  try {
    const body = await request.json();
    const stops = body?.stops as InputStop[];
    if (!Array.isArray(stops) || stops.length < 1 || stops.length > 20) {
      return Response.json({ error: "Ajoute entre 1 et 20 étapes pour calculer le parcours." }, { status: 400 });
    }
    const names = [DEPOT, ...stops.map((stop) => String(stop.place || "").trim())];
    const mapPoints = Array.isArray(body?.mapPoints) ? body.mapPoints.filter((point: any) =>
      point && ["Dépôt", "Chargement", "Livraison"].includes(point.kind) &&
      typeof point.name === "string" &&
      Number.isFinite(Number(point.latitude)) && Number(point.latitude) >= -90 && Number(point.latitude) <= 90 &&
      Number.isFinite(Number(point.longitude)) && Number(point.longitude) >= -180 && Number(point.longitude) <= 180 &&
      Number.isFinite(Number(point.radius_m)) && Number(point.radius_m) >= 10 && Number(point.radius_m) <= 20000
    ) : [];
    const normalizePointName = (value: string) => {
      const normalized = value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
      // « Dompierre » est le nom court utilisé sur les feuilles et dans les messages
      // pour désigner la carrière située au 77 chemin de Dompierre.
      // Variantes réellement saisies dans l'éditeur : « carrière Dompierre »,
      // « carrière de Dompierre », « carrières de Limont-Fontaine », ACBS, etc.
      if (normalized.includes("dompierre")) return "carrierededompierre";
      if (normalized.includes("limontfontaine") || normalized === "acbs" || normalized === "cbs" || normalized === "carrieresdubassindelasambre") return "carrieredelimontfontaine";
      return normalized.replace(/^carrieres(?=de)/, "carriere");
    };
    if (names.some((name) => !name)) {
      return Response.json({ error: "Une étape ne contient pas de lieu." }, { status: 400 });
    }

    const coordinates: [number, number][] = [];
    const geofenceRadii: number[] = [];
    const geofenceGeometries: (GeofenceGeoJSON | null)[] = [];
    const geocodeCache = new Map<string, [number, number]>();
    for (let nameIndex = 0; nameIndex < names.length; nameIndex++) {
      const name = names[nameIndex];
      const normalized = name.toLowerCase();
      const isDepot = nameIndex === 0;
      const isDelivery = stops[nameIndex - 1]?.kind === "Livraison";
      const pointKind = isDepot ? "Dépôt" : String(stops[nameIndex - 1]?.kind || "Étape");
      const pointOverride = mapPoints.find((point: any) =>
        point.kind === pointKind && (
          pointKind === "Dépôt" ||
          normalizePointName(point.name) === normalizePointName(name)
        )
      );
      // Un point de dépôt ou de chargement déjà corrigé par l'administrateur
      // est une source fiable : ne pas relancer Nominatim pour ce lieu.
      // Les livraisons continuent toutefois à récupérer le polygone réel de la commune.
      if (pointOverride && !isDelivery) {
        const coordinate: [number, number] = [Number(pointOverride.longitude), Number(pointOverride.latitude)];
        coordinates.push(coordinate);
        geofenceRadii.push(Number(pointOverride.radius_m));
        geofenceGeometries.push(null);
        geocodeCache.set(normalized + "|place", coordinate);
        continue;
      }
      const cacheKey = normalized + (isDelivery ? "|commune" : "|place");
      const cachedCoordinate = geocodeCache.get(cacheKey);
      if (cachedCoordinate) {
        coordinates.push(cachedCoordinate);
        geofenceRadii.push(geofenceRadiusCache.get(cacheKey) ?? 50);
        geofenceGeometries.push(geofenceGeometryCache.get(cacheKey) ?? null);
        continue;
      }
      const placeAliases: Record<string, string> = {
        "saint-amand": "Saint-Amand-les-Eaux, Nord, France",
        "carrière de limont-fontaine": "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
        "carriere de limont-fontaine": "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
        "acbs": "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
        "cbs": "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
        "carrière cbs": "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
        "carrieres du bassin de la sambre": "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
        "dompierre": "77 Chemin de Dompierre, 59440 Dompierre-sur-Helpe, France",
        "carrière de dompierre": "77 Chemin de Dompierre, 59440 Dompierre-sur-Helpe, France",
        "carriere de dompierre": "77 Chemin de Dompierre, 59440 Dompierre-sur-Helpe, France",
        "bocahut — haut-lieu (59440)": "Carrières Bocahut, 22 Route de Cartignies, 59440 Haut-Lieu, France",
        "bocahut — glageon (59132)": "Carrière du Caillot, 29 Rue du Calvaire, 59132 Glageon, France",
        "secab — bellignies (59570)": "SECAB, CD 224, 59570 Bellignies, France",
        "carrières d’houdain — houdain-lez-bavay (59570)": "Carrières d’Houdain, 18 Chemin de la Carrière, 59570 Houdain-lez-Bavay, France",
        "ccm — wallers-en-fagne (59132)": "CCM, 11 Route de Chimay, 59132 Wallers-en-Fagne, France",
        "sablières des hauts-de-france — flines-lez-raches (59148)": "Les Sablières des Hauts-de-France, Le Bois de Flines, 59148 Flines-lez-Raches, France",
        "carrière pluchart — wallers (59135)": "Carrière Pluchart, Le Bois Montois, Rue Desandrouins, 59135 Wallers, France",
        "stb matériaux — crèvecœur-sur-l’escaut (59258)": "STB Matériaux, Chemin des Angles (RD 76), 59258 Crèvecœur-sur-l’Escaut, France",
        "carrière du boulonnais — ferques (62250)": "Carrière du Boulonnais, 2 Rue Louis Le Sénéchal, 62250 Ferques, France",
        "carrière de la vallée heureuse — rinxent (62720)": "Carrière de la Vallée Heureuse, Rue Henri Barbusse, 62720 Rinxent, France",
        "schistes calibrés de l’artois — loos-en-gohelle (62750)": "Schistes Calibrés de l’Artois, Rue des Ragonieux, 62750 Loos-en-Gohelle, France",
        "stb matériaux — évin-malmaison (62141)": "STB Matériaux, Rue Arthur Lamendin, 62141 Évin-Malmaison, France",
        "matériaux enrobés du nord — annay (62880)": "Matériaux Enrobés du Nord, Gare d’Eau, 62880 Annay, France",
        "les enrobés de marquise — marquise (62250)": "Les Enrobés de Marquise, Marquise, Pas-de-Calais, France",
        "carrière du hourdel — cayeux-sur-mer (80410)": "Carrière du Hourdel, Cayeux-sur-Mer, Somme, France",
        "eurarco — le crotoy (80550)": "Eurarco, Le Crotoy, Somme, France",
        "carrière de lihons — lihons (80320)": "Carrière de Lihons, Lihons, Somme, France",
        "picardie enrobés — puzeaux (80240)": "Picardie Enrobés, Puzeaux, Somme, France",
        "eqiom — presles-et-boves (02370)": "EQIOM Granulats, Bois Morin, RD 14, 02370 Presles-et-Boves, France",
        "eqiom — soupir (02160)": "EQIOM Granulats, RD 925, 02160 Soupir, France",
        "sibelco — montgru-saint-hilaire (02210)": "Sibelco, Montgru-Saint-Hilaire, Aisne, France",
        "samin — rozet-saint-albin (02210)": "SAMIN, Rozet-Saint-Albin, Aisne, France",
        "aisne enrobés — tergnier (02700)": "Aisne Enrobés, Tergnier, Aisne, France",
        "carrière du soissonnais — bernoy-le-château (02200)": "Carrière du Soissonnais, Bernoy-le-Château, Aisne, France",
        "carrière du tillet — cires-lès-mello (60660)": "Carrière du Tillet, lieu-dit Villeneuve, 60660 Cires-lès-Mello, France",
        "g.e.d.o. — longueil-sainte-marie (60126)": "G.E.D.O., Longueil-Sainte-Marie, Oise, France",
        "samin — villers-saint-frambourg-ognon (60810)": "SAMIN, Villers-Saint-Frambourg-Ognon, Oise, France",
        "stb matériaux — lille port fluvial (59000)": "STB Matériaux, Lille Port Fluvial, Nord, France",
        "bdn matériaux — lille port fluvial (59000)": "BdN Matériaux, Port Fluvial, 9ème Rue, 59000 Lille, France",
        "baudelet matériaux — haubourdin (59320)": "Plateforme Baudelet Matériaux, 1ère Avenue du Port Fluvial, 59320 Haubourdin, France",
        "recynor — emmerin (59320)": "RECYNOR, M341, 59320 Emmerin, France",
        "recyclage de matériaux du nord — fretin (59273)": "Recyclage de Matériaux du Nord, 53 Rue Gabriel Péri, 59273 Fretin, France",
        "mvs — corbehem (62112)": "MVS Matériaux du Val de Scarpe, Rue Courchelettes, 62112 Corbehem, France",
        "flandres enrobés — loos (59120)": "Flandres Enrobés, Port Fluvial, 4ème Avenue, 59120 Loos, France",
        "slme — santes (59211)": "SLME, 1ère Rue du Port Fluvial, 59211 Santes, France",
        "asphaltex nord — dunkerque (59140)": "Asphaltex Nord, Dunkerque, Nord, France",
        "eqiom — port de dunkerque (59140)": "EQIOM, Port de Dunkerque, Nord, France",
        "feignies": "Feignies, Nord, France",
        "oscar savreux — le crotoy (80550)": "Le Crotoy, Somme, France",
        "carrière saison — wailly-beaucamp (62170)": "Wailly-Beaucamp, Pas-de-Calais, France",
        "carrières blanc — leulinghen-bernes (62250)": "Leulinghen-Bernes, Pas-de-Calais, France",
        "carrière du griset — ferques (62250)": "Ferques, Pas-de-Calais, France",
        "stinkal — ferques (62250)": "Carrière Stinkal, Rue des Carrières, 62250 Ferques, France",
        "opale carrières — beuvry (62660)": "Opale Carrières, 926 Route Nationale 1, 62850 Tingry, France",
        "hf valorisation — helfaut (62570)": "Helfaut, Pas-de-Calais, France",
        "mrbm — courcelles-lès-lens (62950)": "Courcelles-lès-Lens, Pas-de-Calais, France",
        "dc resources — harnes (62440)": "Harnes, Pas-de-Calais, France",
        "samin — usine de moru, pontpoint (60700)": "SAMIN, 351 Rue des Cerisiers-Roussel, Moru, 60700 Pontpoint, France",
        "sibelco — secteur lévignen (oise)": "Lévignen, Oise, France",
        "fulchiron industrielle — saint-rémy-blanzy (02220)": "Fulchiron, RD 83, Route de Soissons, 02210 Saint-Rémy-Blanzy, France",
        "eqiom — plateforme de maizy (02160)": "Maizy, Aisne, France",
        "les enrobés de la somme — amiens (80000)": "Amiens, Somme, France",
        "bdn matériaux — carrière de templeuve-en-pévèle (59242)": "BdN Matériaux, 3 Rue Haute, 59242 Templeuve-en-Pévèle, France",
        "dhainaut carrières — flines-lez-raches (59148)": "Dhainaut Carrières, CD 938, Le Bois de Flines, 59148 Flines-lez-Raches, France",
        "carrière des rietz — secteur molinghem (pas-de-calais)": "Molinghem, Isbergues, Pas-de-Calais, France",
        "nexstone — carrière de lihons (80320)": "Lihons, Somme, France",
        "nexstone — carrière du tillet (60660)": "Cires-lès-Mello, Oise, France",
      };
      const query = isDepot ? DEPOT : (placeAliases[normalized] || (isDelivery ? name : name + ", Nord, France"));
      const fallbackQueries = isDepot
        ? [
            "DISPO TRANS, 87 Rue du Vieux Mesnil, 59330 Boussières-sur-Sambre, France",
            "DISPO TRANS, 85 Rue de Vieux Mesnil, 59330 Boussières-sur-Sambre, France",
            "85 Rue de Vieux Mesnil, 59330 Boussières-sur-Sambre, France",
            "Rue de Vieux Mesnil, 59330 Boussières-sur-Sambre, France",
          ]
        : normalized === "carrière de limont-fontaine" || normalized === "carriere de limont-fontaine" || normalized === "acbs" || normalized === "cbs"
          ? [
              "Carrières du Bassin de la Sambre, Chemin des Paquiers, 59330 Limont-Fontaine, France",
              "Chemin des Paquiers, 59330 Limont-Fontaine, France",
              "Route de St Remy du Nord, 59330 Limont-Fontaine, France",
              "Carrières du Bassin de la Sambre, Route de St Remy du Nord, 59330 Limont-Fontaine, France",
            ]
          : [];
      const candidates = [query, ...fallbackQueries].filter((value, index, all) => Boolean(value) && all.indexOf(value) === index);
      let found: { lon: string; lat: string; geofenceRadiusMeters?: number; geofenceGeoJSON?: GeofenceGeoJSON } | null = null;
      for (const candidate of candidates) {
        const result = await searchNominatim(candidate, isDelivery);
        if (result) {
          found = result;
          break;
        }
      }
      if (!found) throw new Error("Lieu introuvable : " + name + ". Vérifie son orthographe ou précise la commune.");
      const coordinate: [number, number] = pointOverride
        ? [Number(pointOverride.longitude), Number(pointOverride.latitude)]
        : [Number(found.lon), Number(found.lat)];
      const geofenceRadius = pointOverride
        ? Number(pointOverride.radius_m)
        : found.geofenceRadiusMeters ?? geofenceRadiusCache.get(candidates[0].toLowerCase()) ?? 50;
      coordinates.push(coordinate);
      geofenceRadii.push(geofenceRadius);
      geofenceGeometries.push(found.geofenceGeoJSON ?? null);
      geocodeCache.set(cacheKey, coordinate);
      geocodeCacheGlobal.set(cacheKey, coordinate);
      geofenceRadiusCache.set(cacheKey, geofenceRadius);
      if (found.geofenceGeoJSON) geofenceGeometryCache.set(cacheKey, found.geofenceGeoJSON);
    }

    const coordString = coordinates.map(([lon, lat]) => lon + "," + lat).join(";");
    const routeUrl = "https://router.project-osrm.org/route/v1/driving/" + coordString + "?overview=full&geometries=geojson&steps=false";
    let routeResponse: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        routeResponse = await fetch(routeUrl, {
          cache: "no-store",
          signal: AbortSignal.timeout(25000),
        });
        if (routeResponse.ok) break;
        if (routeResponse.status < 500 && routeResponse.status !== 429) {
          throw new Error("Le calcul du parcours a été refusé (" + routeResponse.status + ").");
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("a été refusé")) throw error;
        if (attempt === 1) {
          throw new Error("Le moteur de calcul d'itinéraire ne répond pas actuellement. Les adresses ont été trouvées ; réessaie dans une minute.");
        }
      }
      if (attempt === 0) await waitMs(1800);
    }
    if (!routeResponse?.ok) {
      throw new Error("Le moteur de calcul d'itinéraire est temporairement indisponible. Réessaie dans une minute.");
    }
    const routeData = await routeResponse.json();
    const route = routeData?.routes?.[0];
    if (!route || !route.geometry?.coordinates) {
      throw new Error("Aucun itinéraire routier trouvé entre ces étapes.");
    }

    const speedLimitInfo = await readRouteSpeedLimits(route.geometry.coordinates as [number, number][]);

    return Response.json({
      depot: {
        name: DEPOT,
        coordinate: coordinates[0],
        geofenceRadiusMeters: mapPoints.find((point: any) => point.kind === "Dépôt")?.radius_m ?? 500,
      },
      stops: stops.map((stop, index) => ({
        kind: stop.kind || "Étape",
        place: stop.place,
        coordinate: coordinates[index + 1],
        geofenceRadiusMeters: geofenceRadii[index + 1] ?? 50,
        geofenceGeoJSON: geofenceGeometries[index + 1] ?? null,
      })),
      geometry: route.geometry.coordinates,
      distanceKm: Math.round(route.distance / 100) / 10,
      // Estimation adaptée à un camion : la vitesse de référence ne dépasse jamais 90 km/h.
      // On conserve la durée OSRM lorsqu'elle est plus longue (routes lentes / traversées urbaines).
      durationMinutes: Math.round(Math.max(
        route.duration,
        route.distance / (90 / 3.6),
      ) / 60),
      source: "OpenStreetMap / OSRM",
      note: "Aperçu routier indicatif, sans données de trafic en temps réel. Pour certains sites sans adresse précise référencée, le repère correspond à la commune et doit être vérifié avant le départ.",
      speedLimits: speedLimitInfo.items,
      speedLimitNote: speedLimitInfo.note,
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Impossible de calculer le parcours." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } },
    );
  }
}
