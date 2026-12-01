import { embeddingConfig } from "@/lib/embedding-config";
import { indexSemanticLegislation } from "@/lib/semantic-index";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request) {
  if (!isAuthorized(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const config = embeddingConfig();
  if (!config.endpoint || !config.model) {
    return Response.json({ error: "Embedding provider is not configured" }, { status: 503 });
  }
  try {
    return Response.json({ ok: true, ...(await indexSemanticLegislation()) });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Semantic indexing failed" },
      { status: 500 },
    );
  }
}

function isAuthorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return process.env.NODE_ENV !== "production";
  return request.headers.get("authorization") === `Bearer ${secret}`;
}
