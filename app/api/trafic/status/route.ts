export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  return Response.json(
    { configured: Boolean(process.env.TOMTOM_API_KEY) },
    { headers: { "Cache-Control": "no-store, max-age=0" } },
  );
}
