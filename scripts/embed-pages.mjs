import { createHash } from "node:crypto";
import { neon } from "@neondatabase/serverless";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const gatewayToken = process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN;
const endpoint = process.env.EMBEDDING_API_URL || (gatewayToken ? "https://ai-gateway.vercel.sh/v1/embeddings" : null);
const model = process.env.EMBEDDING_MODEL || (gatewayToken ? "openai/text-embedding-3-large" : null);
const apiToken = process.env.EMBEDDING_API_TOKEN || gatewayToken;
const dimensions = Number.parseInt(process.env.EMBEDDING_DIMENSIONS || "1024", 10);
const vectorColumn = dimensions === 1024 ? "embedding_vector_1024" : dimensions === 256 ? "embedding_vector" : null;
if (!vectorColumn) throw new Error(`Unsupported embedding dimensions: ${dimensions}`);
if (!endpoint || !model) throw new Error("An embedding provider is required");
const sql = neon(process.env.DATABASE_URL);
const limitArg = process.argv.find((value) => value.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : 1000;
const entityArg = process.argv.find((value) => value.startsWith("--entity="));
const entity = entityArg ? entityArg.split("=")[1] : "all";
if (!["all", "page", "legislative-item", "comment"].includes(entity)) {
  throw new Error("--entity must be all, page, legislative-item, or comment");
}
const records = await sql.query(
  `WITH corpus AS (
     SELECT 'legislative-item'::text AS entity_type, i.file_number AS entity_key,
            max(d.meeting_date) AS meeting_date,
            left(
              (array_agg(i.title ORDER BY d.meeting_date DESC, i.ordinal DESC))[1] || E'\n' ||
              (array_agg(i.matter ORDER BY d.meeting_date DESC, i.ordinal DESC))[1] || E'\n' ||
              string_agg(left(i.content, 3000), E'\n---\n' ORDER BY d.meeting_date DESC, i.ordinal DESC),
              4000
            ) AS content
     FROM legislative_items i JOIN documents d ON d.id = i.document_id
     WHERE i.file_number <> ''
     GROUP BY i.file_number
   ), full_corpus AS (
     SELECT * FROM corpus
     UNION ALL
     SELECT 'comment', c.id::text, d.meeting_date,
            left(c.speaker || E'\n' || c.content, 6000)
     FROM public_comments c JOIN documents d ON d.id = c.document_id
     UNION ALL
     SELECT 'page', d.id::text || ':' || p.page_number::text, d.meeting_date,
            left(p.content, 6000)
     FROM pages p JOIN documents d ON d.id = p.document_id
   )
   SELECT full_corpus.entity_type, full_corpus.entity_key, full_corpus.content
   FROM full_corpus
   LEFT JOIN semantic_embeddings e
    ON e.entity_type = full_corpus.entity_type AND e.entity_key = full_corpus.entity_key
    AND e.model = $1 AND e.dimensions = $4 AND e.${vectorColumn} IS NOT NULL
   WHERE (e.entity_key IS NULL OR e.content_sha256 <> encode(digest(full_corpus.content, 'sha256'), 'hex'))
     AND ($2 = 'all' OR full_corpus.entity_type = $2)
   ORDER BY full_corpus.meeting_date DESC, full_corpus.entity_type, full_corpus.entity_key
   LIMIT $3`,
  [model, entity, limit, dimensions],
);
for (let offset = 0; offset < records.length; offset += 128) {
  const batch = records.slice(offset, offset + 128);
  const headers = { "Content-Type": "application/json" };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  const response = await fetch(endpoint, {
    method: "POST", headers,
    body: JSON.stringify({ model, input: batch.map((record) => record.content), dimensions }),
  });
  if (!response.ok) throw new Error(`Embedding provider returned ${response.status}: ${await response.text()}`);
  const body = await response.json();
  const vectors = body.embeddings ?? body.data?.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((row) => row.embedding);
  if (!Array.isArray(vectors) || vectors.length !== batch.length) throw new Error("Unexpected embedding response shape");
  for (let index = 0; index < batch.length; index += 1) {
    const record = batch[index];
    const embedding = vectors[index];
    await sql.query(
      `INSERT INTO semantic_embeddings (entity_type, entity_key, model, dimensions, ${vectorColumn}, content_sha256)
       VALUES ($1,$2,$3,$4,$5::vector,$6)
       ON CONFLICT (entity_type, entity_key, model) DO UPDATE SET
         dimensions = excluded.dimensions, ${vectorColumn} = excluded.${vectorColumn},
         content_sha256 = excluded.content_sha256, updated_at = now()`,
      [record.entity_type, record.entity_key, model, embedding.length, `[${embedding.join(",")}]`, createHash("sha256").update(record.content).digest("hex")],
    );
  }
  console.log(`Embedded ${Math.min(offset + batch.length, records.length)}/${records.length} records.`);
}
