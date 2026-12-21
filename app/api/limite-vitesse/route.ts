export const dynamic = "force-dynamic";
export const revalidate = 0;

type Point = { lat: number; lon: number };
type Road = { tags?: Record<string, string>; geometry?: Point[] };

function distanceToSegmentMeters(point: Point, a: Point, b: Point) {
  const scale = Math.cos((point.lat * Math.PI) / 180);
  const px = point.lon * 111320 * scale;
  const py = point.lat * 110540;
  const ax = a.lon * 111320 * scale;
  const ay = a.lat * 110540;
  const bx = b.lon * 111320 * scale;
  const by = b.lat * 110540;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function parseSpeed(value?: string) {
  if (!value) return null;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(mph)?$/i);
  if (!match) return null;
  const speed = Number(match[1]);
  return Math.round(match[2] ? speed * 1.60934 : speed);
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const lat = Number(searchParams.get("lat"));
  const lon = Number(searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return Response.json({ error: "Position GPS invalide." }, { status: 400 });
  }

  try {
    const query = `[out:json][timeout:10];way(around:60,${lat},${lon})["highway"];out tags geom;`;
    const response = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: "data=" + encodeURIComponent(query),
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error("Données cartographiques momentanément indisponibles.");
    const data = await response.json();
    const roads = (data?.elements || []) as Road[];
    const point = { lat, lon };
    const candidates = roads.flatMap((road) => {
      const geometry = road.geometry || [];
      let nearest = Infinity;
      for (let i = 0; i < geometry.length - 1; i++) {
        nearest = Math.min(nearest, distanceToSegmentMeters(point, geometry[i], geometry[i + 1]));
      }
      if (!road.tags?.maxspeed && !road.tags?.["maxspeed:hgv"]) return [];\n      const hgv = parseSpeed(road.tags?.["maxspeed:hgv"]);
      const general = parseSpeed(road.tags?.maxspeed);
      const limit = hgv ?? general;
      if (limit === null || nearest > 45) return [];
      return [{
        limitKmh: limit,
        sourceType: hgv !== null ? "poids_lourd" : "route",
        roadType: road.tags?.highway || null,
        distanceMeters: Math.round(nearest),
      }];
    }).sort((a, b) => a.distanceMeters - b.distanceMeters);

    const best = candidates.find((candidate) => candidate.sourceType === "poids_lourd") || candidates[0];
    return Response.json({
      limitKmh: best?.limitKmh ?? null,
      sourceType: best?.sourceType ?? null,
      roadType: best?.roadType ?? null,
      distanceMeters: best?.distanceMeters ?? null,
      source: "OpenStreetMap",
      note: best?.sourceType === "poids_lourd"
        ? "Limite poids lourd cartographiée ; vérifie toujours la signalisation."
        : best
          ? "Limite générale cartographiée, pas nécessairement celle applicable au poids lourd."
          : "Aucune limitation exploitable trouvée à proximité. Suis la signalisation routière.",
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch {
    return Response.json({
      limitKmh: null,
      sourceType: null,
      source: "OpenStreetMap",
      note: "Données de limitation temporairement indisponibles. Suis la signalisation routière.",
    }, { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } });
  }
}
