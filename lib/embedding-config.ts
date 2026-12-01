const VERCEL_GATEWAY_EMBEDDINGS_URL = "https://ai-gateway.vercel.sh/v1/embeddings";
const DEFAULT_VERCEL_MODEL = "openai/text-embedding-3-large";
const DEFAULT_DIMENSIONS = 1024;

export function embeddingConfig() {
  const gatewayToken = process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN;
  const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
  const endpoint = process.env.EMBEDDING_API_URL || (gatewayToken || onVercel ? VERCEL_GATEWAY_EMBEDDINGS_URL : null);
  const model = process.env.EMBEDDING_MODEL || (gatewayToken || onVercel ? DEFAULT_VERCEL_MODEL : null);
  const token = process.env.EMBEDDING_API_TOKEN || gatewayToken || null;
  const configuredDimensions = Number.parseInt(process.env.EMBEDDING_DIMENSIONS ?? "", 10);
  const dimensions = Number.isFinite(configuredDimensions) ? configuredDimensions : DEFAULT_DIMENSIONS;
  embeddingVectorColumn(dimensions);
  return { endpoint, model, token, dimensions };
}

export function embeddingVectorColumn(dimensions: number) {
  if (dimensions === 256) return "embedding_vector";
  if (dimensions === 1024) return "embedding_vector_1024";
  throw new Error(`Unsupported embedding dimensions: ${dimensions}`);
}
