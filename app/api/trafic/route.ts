export const dynamic = "force-dynamic";
export const revalidate = 0;

const DIRECTORY =
  "https://tipi.bison-fute.gouv.fr/bison-fute-ouvert/publicationsDIR/TRAFICOLOR-DIR/TraficLille/";

const LABELS: Record<string, string> = {
  freeFlow: "Fluide",
  heavy: "Dense",
  congested: "Congestionné",
  impossible: "Très fortement perturbé",
  unknown: "Inconnu",
};

export async function GET() {
  try {
    const directoryResponse = await fetch(DIRECTORY, {
      cache: "no-store",
      headers: { "User-Agent": "Trajet-app/1.0 (open traffic data)" },
      signal: AbortSignal.timeout(12000),
    });
    if (!directoryResponse.ok) throw new Error("Index Bison Futé indisponible");

    const directoryHtml = await directoryResponse.text();
    const files = [...directoryHtml.matchAll(/TraficLille_DataTRT_(\d{8}_\d{6})\.xml/g)]
      .map((match) => ({ stamp: match[1], name: match[0] }))
      .sort((a, b) => b.stamp.localeCompare(a.stamp));

    if (!files.length) throw new Error("Aucun fichier récent trouvé pour Lille");

    const xmlResponse = await fetch(DIRECTORY + files[0].name, {
      cache: "no-store",
      headers: { "User-Agent": "Trajet-app/1.0 (open traffic data)" },
      signal: AbortSignal.timeout(15000),
    });
    if (!xmlResponse.ok) throw new Error("Flux trafic Lille indisponible");

    const xml = await xmlResponse.text();
    const values = [...xml.matchAll(/<(?:[\w.-]+:)?trafficStatusValue\b[^>]*>\s*([^<]+)\s*<\//gi)]
      .map((match) => match[1].trim());
    if (!values.length) throw new Error("Le flux reçu ne contient pas d'états de circulation");

    const counts: Record<string, number> = {};
    for (const value of values) {
      const key = value.charAt(0).toLowerCase() + value.slice(1);
      counts[key] = (counts[key] || 0) + 1;
    }

    const order = ["impossible", "congested", "heavy", "freeFlow", "unknown"];
    const dominant = order
      .filter((key) => counts[key])
      .sort((a, b) => (counts[b] || 0) - (counts[a] || 0))[0] || "unknown";
    const publicationTime = xml.match(/<(?:[\w.-]+:)?publicationTime\b[^>]*>\s*([^<]+)\s*<\//i)?.[1]?.trim() || null;

    return Response.json({
      area: "Lille et réseau routier suivi par Bison Futé",
      status: dominant,
      label: LABELS[dominant] || "Inconnu",
      counts: Object.fromEntries(Object.entries(counts).map(([key, count]) => [LABELS[key] || key, count])),
      total: values.length,
      publicationTime,
      file: files[0].name,
      source: "Bison Futé / transport.data.gouv.fr",
    }, {
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Impossible de récupérer le trafic" },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } },
    );
  }
}
