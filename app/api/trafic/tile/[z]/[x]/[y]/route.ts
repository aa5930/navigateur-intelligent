export const dynamic = "force-dynamic";
export const revalidate = 0;

type RouteContext = {
  params: Promise<{ z: string; x: string; y: string }>;
};

export async function GET(_request: Request, { params }: RouteContext) {
  const { z, x, y } = await params;
  const zoom = Number(z);
  const tileX = Number(x);
  const tileY = Number(y);

  if (
    !Number.isInteger(zoom) || zoom < 0 || zoom > 22 ||
    !Number.isInteger(tileX) || !Number.isInteger(tileY) ||
    tileX < 0 || tileY < 0 || tileX >= 2 ** zoom || tileY >= 2 ** zoom
  ) {
    return Response.json({ error: "Coordonnées de tuile invalides." }, { status: 400 });
  }

  const apiKey = process.env.TOMTOM_API_KEY;
  if (!apiKey) {
    return Response.json(
      { error: "La clé TomTom n'est pas encore configurée sur le serveur." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const upstreamUrl = new URL(
    "https://api.tomtom.com/maps/orbis/traffic/flow/raster/tile/" +
      zoom + "/" + tileX + "/" + tileY,
  );
  upstreamUrl.searchParams.set("apiVersion", "2");
  upstreamUrl.searchParams.set("style", "light");

  try {
    const upstream = await fetch(upstreamUrl, {
      cache: "no-store",
      headers: {
        "TomTom-Api-Key": apiKey,
        "TomTom-Api-Version": "2",
        Accept: "image/png",
      },
      signal: AbortSignal.timeout(12000),
    });

    if (!upstream.ok) {
      return Response.json(
        { error: "Le service de trafic TomTom a répondu avec le statut " + upstream.status + "." },
        { status: upstream.status, headers: { "Cache-Control": "no-store" } },
      );
    }

    return new Response(await upstream.arrayBuffer(), {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return Response.json(
      { error: "Le service de trafic TomTom est temporairement indisponible." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
