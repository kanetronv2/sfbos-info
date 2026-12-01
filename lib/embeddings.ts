import { neon } from "@neondatabase/serverless";
import { getVercelOidcToken } from "@vercel/oidc";
import { embeddingConfig, embeddingVectorColumn } from "./embedding-config";
import { itemScopeConditions, type ItemScope } from "./item-search";
import type { SearchResult } from "./types";

export interface SemanticReference {
  entityType: "legislative-item" | "page" | "comment";
  entityKey: string;
  score: number;
}

export async function retrieveSemanticItemReferences(
  query: string,
  scope: ItemScope,
  limit: number,
) {
  const { endpoint, model, dimensions } = embeddingConfig();
  if (!endpoint || !model || !process.env.DATABASE_URL) {
    return { references: [] as SemanticReference[], model: null, fallbackReason: "Embedding provider is not configured" };
  }
  try {
    const [queryEmbedding] = await requestEmbeddings([query]);
    if (!queryEmbedding) throw new Error("Provider returned no query embedding");
    const sql = neon(process.env.DATABASE_URL);
    const vectorColumn = embeddingVectorColumn(dimensions);
    const params: unknown[] = [model, vectorLiteral(queryEmbedding), dimensions, limit];
    const conditions = itemScopeConditions(scope, params).join(" AND ");
    // Iterative scanning keeps walking the HNSW index until enough in-scope rows are found;
    // a plain scan stops at ef_search neighbors, most of which a narrow scope would discard.
    const [, rows] = await sql.transaction([
      sql.query(
        `SELECT set_config('hnsw.iterative_scan', 'strict_order', true),
                set_config('hnsw.ef_search', '100', true),
                set_config('hnsw.max_scan_tuples', '100000', true)`,
      ),
      sql.query(
        `SELECT se.entity_type, se.entity_key,
                (1 - (se.${vectorColumn} <=> $2::vector))::float AS score
         FROM semantic_embeddings se
         WHERE se.model = $1
           AND se.dimensions = $3
           AND se.entity_type = 'legislative-item'
           AND se.${vectorColumn} IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM legislative_items i JOIN documents d ON d.id = i.document_id
             WHERE i.file_number = se.entity_key AND ${conditions}
           )
         ORDER BY se.${vectorColumn} <=> $2::vector
         LIMIT $4`,
        params,
      ),
    ], { readOnly: true });
    if (!rows.length) {
      return { references: [] as SemanticReference[], model, fallbackReason: "No corpus embeddings matched the search filters" };
    }
    return {
      references: rows.map((row) => ({
        entityType: row.entity_type as SemanticReference["entityType"],
        entityKey: row.entity_key as string,
        score: Number(row.score),
      })),
      model,
      fallbackReason: null,
    };
  } catch (error) {
    return {
      references: [] as SemanticReference[],
      model,
      fallbackReason: error instanceof Error ? error.message : "Embedding retrieval failed",
    };
  }
}

export async function rerankWithEmbeddings(query: string, results: SearchResult[], limit: number) {
  const { endpoint, model, dimensions } = embeddingConfig();
  if (!endpoint || !model || !process.env.DATABASE_URL) {
    return { results: results.slice(0, limit), model: null, coverage: 0, fallbackReason: "Embedding provider is not configured" };
  }
  try {
    const [queryEmbedding] = await requestEmbeddings([query]);
    if (!queryEmbedding) throw new Error("Provider returned no query embedding");
    const sql = neon(process.env.DATABASE_URL);
    const keys = results.map((result) => result.id.replace("-", ":"));
    const vectorColumn = embeddingVectorColumn(dimensions);
    const rows = await sql.query(
      `SELECT entity_key, ${vectorColumn}::text AS embedding
       FROM semantic_embeddings
       WHERE entity_type = 'page' AND model = $1
         AND ${vectorColumn} IS NOT NULL AND entity_key = ANY($2::text[])`,
      [model, keys],
    );
    const vectors = new Map(rows.map((row) => [row.entity_key, parseVector(row.embedding as string)]));
    if (!vectors.size) return { results: results.slice(0, limit), model, coverage: 0, fallbackReason: "No current candidate embeddings were available" };
    const maxLexical = Math.max(...results.map((result) => result.score), 0.000001);
    const reranked = results.map((result) => {
      const vector = vectors.get(result.id.replace("-", ":"));
      const semantic = vector ? (cosine(queryEmbedding, vector) + 1) / 2 : 0;
      const lexical = result.score / maxLexical;
      return { ...result, lexicalScore: result.score, semanticScore: vector ? semantic : null, score: 0.65 * lexical + 0.35 * semantic };
    }).sort((a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore);
    return { results: reranked.slice(0, limit), model, coverage: vectors.size / Math.max(1, results.length), fallbackReason: null };
  } catch (error) {
    return { results: results.slice(0, limit), model, coverage: 0, fallbackReason: error instanceof Error ? error.message : "Embedding request failed" };
  }
}

export async function requestEmbeddings(input: string[]): Promise<number[][]> {
  const { endpoint, model, token, dimensions } = embeddingConfig();
  if (!endpoint || !model) throw new Error("EMBEDDING_API_URL and EMBEDDING_MODEL are required");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const runtimeToken = token || await getRuntimeOidcToken();
  if (runtimeToken) headers.Authorization = `Bearer ${runtimeToken}`;
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input, dimensions }),
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) {
      const body = await response.json() as { data?: Array<{ index?: number; embedding: number[] }>; embeddings?: number[][] };
      if (body.embeddings) return body.embeddings;
      return (body.data ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((row) => row.embedding);
    }
    lastError = new Error(`Embedding provider returned ${response.status}`);
    if (attempt === 6 || (response.status !== 429 && response.status < 500)) throw lastError;
    const retryAfter = Number.parseFloat(response.headers.get("retry-after") ?? "");
    const delayMs = Number.isFinite(retryAfter)
      ? Math.min(30_000, Math.max(500, retryAfter * 1000))
      : Math.min(30_000, 750 * 2 ** (attempt - 1) + Math.random() * 500);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw lastError ?? new Error("Embedding request failed");
}

async function getRuntimeOidcToken() {
  if (!process.env.VERCEL && !process.env.VERCEL_ENV) return null;
  try {
    return await getVercelOidcToken();
  } catch {
    return null;
  }
}

export function vectorLiteral(vector: number[]) {
  return `[${vector.join(",")}]`;
}

function parseVector(value: string) {
  return value.slice(1, -1).split(",").map(Number);
}

function cosine(a: number[], b: number[]) {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let aMagnitude = 0;
  let bMagnitude = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    aMagnitude += a[index] ** 2;
    bMagnitude += b[index] ** 2;
  }
  return dot / (Math.sqrt(aMagnitude) * Math.sqrt(bMagnitude) || 1);
}
