import { getAuthenticatedRequestUser } from "@/lib/supabase/request-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type Coordinate = [number, number];
type Incident = {
  id: string;
  category: string;
  severity: string;
  road: string;
  from: string;
  to: string;
  delayMinutes: number | null;
  lengthMeters: number;
  description: string;
  lastReportTime: string | null;
  coordinates: Coordinate[];
};

function flattenCoordinates(value: unknown, result: Coordinate[] = []): Coordinate[] {
  if (!Array.isArray(value)) return result;
  if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number") {
    const [lon, lat] = value;
    if (Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90) {
      result.push([lon, lat]);
    }
    return result;
  }
  for (const child of value) flattenCoordinates(child, result);
  return result;
}

/**
 * Le tracé fourni par OSRM peut dépasser la limite de points autorisée
 * pour l'analyse trafic. On le réduit ici côté serveur, indépendamment
 * de la version JavaScript chargée par le navigateur.
 */
function simplifyTrafficRoute(points: Coordinate[], maxPoints = 18000): Coordinate[] {
  if (points.length <= maxPoints) return points;

  const distanceMeters = (a: Coordinate, b: Coordinate) => {
    const latitude = ((a[1] + b[1]) / 2) * Math.PI / 180;
    const dx = (b[0] - a[0]) * 111320 * Math.cos(latitude);
    const dy = (b[1] - a[1]) * 110540;
    return Math.hypot(dx, dy);
  };

  // Premier passage très léger pour retirer les points OSRM quasi confondus.
  const radial: Coordinate[] = [points[0]];
  let previous = points[0];
  for (let index = 1; index < points.length - 1; index++) {
    if (distanceMeters(previous, points[index]) >= 3) {
      radial.push(points[index]);
      previous = points[index];
    }
  }
  radial.push(points[points.length - 1]);
  if (radial.length <= maxPoints) return radial;

  // Douglas-Peucker : conserve les changements de direction importants.
  const simplify = (source: Coordinate[], toleranceMeters: number): Coordinate[] => {
    const keep = new Uint8Array(source.length);
    keep[0] = 1;
    keep[source.length - 1] = 1;
    const stack: [number, number][] = [[0, source.length - 1]];

    while (stack.length) {
      const [startIndex, endIndex] = stack.pop()!;
      const start = source[startIndex];
      const end = source[endIndex];
      const latitude = ((start[1] + end[1]) / 2) * Math.PI / 180;
      const scaleX = 111320 * Math.cos(latitude);
      const scaleY = 110540;
      const ax = start[0] * scaleX;
      const ay = start[1] * scaleY;
      const bx = end[0] * scaleX;
      const by = end[1] * scaleY;
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSquared = dx * dx + dy * dy;
      let farthestDistance = toleranceMeters;
      let farthestIndex = -1;

      for (let index = startIndex + 1; index < endIndex; index++) {
        const point = source[index];
        const px = point[0] * scaleX;
        const py = point[1] * scaleY;
        const t = lengthSquared
          ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared))
          : 0;
        const distance = Math.hypot(px - ax - t * dx, py - ay - t * dy);
        if (distance > farthestDistance) {
          farthestDistance = distance;
          farthestIndex = index;
        }
      }

      if (farthestIndex !== -1) {
        keep[farthestIndex] = 1;
        stack.push([startIndex, farthestIndex], [farthestIndex, endIndex]);
      }
    }

    return source.filter((_, index) => keep[index] === 1);
  };

  for (const tolerance of [5, 10, 20, 35, 50]) {
    const reduced = simplify(radial, tolerance);
    if (reduced.length <= maxPoints) return reduced;
  }

  // Ultime filet pour les itinéraires exceptionnellement détaillés.
  return Array.from({ length: maxPoints }, (_, index) =>
    radial[Math.round(index * (radial.length - 1) / (maxPoints - 1))]
  );
}

function distanceToSegmentMeters(point: Coordinate, a: Coordinate, b: Coordinate) {
  const latitude = (point[1] + a[1] + b[1]) / 3;
  const scaleX = 111320 * Math.cos(latitude * Math.PI / 180);
  const scaleY = 110540;
  const px = point[0] * scaleX, py = point[1] * scaleY;
  const ax = a[0] * scaleX, ay = a[1] * scaleY;
  const bx = b[0] * scaleX, by = b[1] * scaleY;
  const dx = bx - ax, dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function distanceFromRoute(point: Coordinate, route: Coordinate[]) {
  let nearest = Infinity;
  for (let i = 0; i < route.length - 1; i++) {
    nearest = Math.min(nearest, distanceToSegmentMeters(point, route[i], route[i + 1]));
    if (nearest <= 15) break;
  }
  return nearest;
}

// Exige une proximité très courte et des segments globalement parallèles au tracé.
// Une route qui croise le parcours à un carrefour ne suffit donc pas à déclencher une alerte.
function matchesRouteGeometry(incident: Coordinate[], route: Coordinate[]) {
  if (!incident.length || route.length < 2) return false;
  if (incident.length === 1) return distanceFromRoute(incident[0], route) <= 15;

  const parallelThreshold = Math.cos(25 * Math.PI / 180);
  let alignedSegments = 0;
  let validSegments = 0;
  let nearestAlignedDistance = Infinity;

  for (let i = 0; i < incident.length - 1; i++) {
    const a = incident[i], b = incident[i + 1];
    const latitude = ((a[1] + b[1]) / 2) * Math.PI / 180;
    const scaleX = 111320 * Math.cos(latitude);
    const ix = (b[0] - a[0]) * scaleX;
    const iy = (b[1] - a[1]) * 110540;
    const incidentLength = Math.hypot(ix, iy);
    if (incidentLength < 1) continue;
    validSegments++;

    const midpoint: Coordinate = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    let bestAlignedDistance = Infinity;
    for (let j = 0; j < route.length - 1; j++) {
      const c = route[j], d = route[j + 1];
      const rx = (d[0] - c[0]) * scaleX;
      const ry = (d[1] - c[1]) * 110540;
      const routeLength = Math.hypot(rx, ry);
      if (routeLength < 1) continue;
      const alignment = Math.abs((ix * rx + iy * ry) / (incidentLength * routeLength));
      if (alignment < parallelThreshold) continue;
      const distance = distanceToSegmentMeters(midpoint, c, d);
      if (distance < bestAlignedDistance) bestAlignedDistance = distance;
    }
    if (bestAlignedDistance <= 25) {
      alignedSegments++;
      nearestAlignedDistance = Math.min(nearestAlignedDistance, bestAlignedDistance);
    }
  }

  return validSegments > 0 &&
    alignedSegments / validSegments >= 0.6 &&
    nearestAlignedDistance <= 25;
}

function routeBoundingBoxes(route: Coordinate[]) {
  const groups: Coordinate[][] = [];
  const groupSize = Math.max(2, Math.ceil(route.length / 4));
  for (let i = 0; i < route.length; i += groupSize - 1) {
    const group = route.slice(i, Math.min(route.length, i + groupSize));
    if (group.length >= 2) groups.push(group);
  }
  const boxes = groups.map((group) => {
    const lons = group.map((p) => p[0]);
    const lats = group.map((p) => p[1]);
    const padding = 0.025;
    return [
      Math.min(...lons) - padding,
      Math.min(...lats) - padding,
      Math.max(...lons) + padding,
      Math.max(...lats) + padding,
    ] as [number, number, number, number];
  });
  return [...new Map(boxes.map((box) => [box.join(","), box])).values()];
}

export async function POST(request: Request) {
  const user = await getAuthenticatedRequestUser(request);
  if (!user) return Response.json({ error: "Authentification requise pour consulter le trafic du parcours." }, { status: 401 });

  const apiKey = process.env.TOMTOM_API_KEY;
  if (!apiKey) return Response.json({ error: "La clé TomTom n'est pas configurée sur le serveur." }, { status: 503 });

  const body = await request.json().catch(() => ({}));
  const rawGeometry = body?.geometry;
  if (!Array.isArray(rawGeometry)) {
    return Response.json({ error: "Le serveur n’a reçu aucun tracé de parcours (géométrie absente ou format incorrect)." }, { status: 400 });
  }
  if (rawGeometry.length < 2) {
    return Response.json({ error: "Le tracé reçu ne contient pas assez de coordonnées (" + rawGeometry.length + " point(s))." }, { status: 400 });
  }
  if (rawGeometry.length > 100000) {
    return Response.json({ error: "Le tracé reçu dépasse la limite de sécurité de 100 000 coordonnées. Divise la tournée en plusieurs trajets." }, { status: 413 });
  }
  const inputPointCount = rawGeometry.length;
  const receivedRoute = rawGeometry.map((point: unknown) =>
    Array.isArray(point) && point.length >= 2
      ? [Number(point[0]), Number(point[1])] as Coordinate
      : [NaN, NaN] as Coordinate
  );
  if (receivedRoute.some(([lon, lat]) =>
    !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90
  )) {
    return Response.json({ error: "Le tracé contient des coordonnées GPS invalides." }, { status: 400 });
  }

  // L'API garantit elle-même une géométrie sous le plafond, même si le navigateur
  // envoie encore l'ancien tracé OSRM complet.
  const route = simplifyTrafficRoute(receivedRoute);

  try {
    const boxes = routeBoundingBoxes(route);
    const allIncidents = new Map<string, Incident>();
    // Interroger les zones en parallèle : une route longue ne doit pas attendre
    // la fin de chaque requête TomTom avant de commencer la suivante.
    const boxResults = await Promise.all(boxes.map(async (box) => {
      const areaKm2 = (box[2] - box[0]) * 111.32 * Math.cos(((box[1] + box[3]) / 2) * Math.PI / 180) * (box[3] - box[1]) * 110.54;
      if (areaKm2 > 10000) {
        throw new Error("Le parcours couvre une zone trop étendue pour une seule analyse. Essaie de diviser la tournée en plusieurs trajets.");
      }
      const params = new URLSearchParams({
        apiVersion: "2",
        bbox: box.join(","),
        timeValidity: "present",
      });
      let response: Response | null = null;
      let requestError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          response = await fetch("https://api.tomtom.com/maps/orbis/traffic/incidents/details?" + params.toString(), {
            headers: {
              "TomTom-Api-Key": apiKey,
              "TomTom-Api-Version": "2",
              "Accept": "application/json",
              "Accept-Language": "fr-FR",
              "Attributes": "incidents(type,geometry(type,coordinates),properties(id,iconCategory,magnitudeOfDelay,events(description),from,to,lengthInMeters,delayInSeconds,roadNumbers,lastReportTime))",
            },
            cache: "no-store",
            signal: AbortSignal.timeout(18000),
          });
          if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 2) break;
        } catch (error) {
          requestError = error;
          if (attempt === 2) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
      }
      if (!response) throw requestError instanceof Error ? requestError : new Error("TomTom n’a pas répondu.");
      if (response.status === 429) {
        throw new Error("TomTom limite temporairement les requêtes. Trois tentatives ont été effectuées ; relance l’analyse dans un instant.");
      }
      if (!response.ok) {
        const details = await response.json().catch(() => ({}));
        throw new Error(details?.detailedError?.message || "TomTom a refusé la demande (" + response.status + "). Vérifie que la clé autorise Traffic Incidents Orbis v2.");
      }
      return await response.json();
    }));

    for (const data of boxResults) {
      for (const item of Array.isArray(data?.incidents) ? data.incidents : []) {
        const properties = item?.properties ?? {};
        const coordinates = flattenCoordinates(item?.geometry?.coordinates);
        if (!coordinates.length) continue;
        if (!matchesRouteGeometry(coordinates, route)) continue;
        const id = String(properties.id || coordinates[0].join(",") + "|" + String(properties.iconCategory || "unknown"));
        const event = Array.isArray(properties.events) ? properties.events[0] : null;
        const incident: Incident = {
          id,
          category: String(properties.iconCategory || "unknown"),
          severity: String(properties.magnitudeOfDelay || "unknown"),
          road: Array.isArray(properties.roadNumbers) ? properties.roadNumbers.join(", ") : "",
          from: String(properties.from || ""),
          to: String(properties.to || ""),
          delayMinutes: Number.isFinite(Number(properties.delayInSeconds)) ? Math.max(0, Math.round(Number(properties.delayInSeconds) / 60)) : null,
          lengthMeters: Number.isFinite(Number(properties.lengthInMeters)) ? Number(properties.lengthInMeters) : 0,
          description: String(event?.description || properties.iconCategory || "Perturbation de circulation"),
          lastReportTime: typeof properties.lastReportTime === "string" ? properties.lastReportTime : null,
          coordinates,
        };
        allIncidents.set(id, incident);
      }
    }

    const incidents = [...allIncidents.values()].sort((a, b) => {
      const severityRank: Record<string, number> = { major: 0, moderate: 1, minor: 2, undefined: 3, unknown: 4 };
      return (severityRank[a.severity] ?? 4) - (severityRank[b.severity] ?? 4);
    });
    return Response.json({
      incidents,
      count: incidents.length,
      checkedAt: new Date().toISOString(),
      source: "TomTom Traffic Incidents — Orbis v2",
      boxesChecked: boxes.length,
      inputPointCount,
      analyzedPointCount: route.length,
      geometrySimplified: route.length < inputPointCount,
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Analyse du trafic impossible." }, { status: 502 });
  }
}
