import { createHash } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { embeddingConfig, embeddingVectorColumn } from "./embedding-config";
import { requestEmbeddings, vectorLiteral } from "./embeddings";

interface CorpusRow {
  entity_key: string;
  content: string;
}

export async function indexSemanticLegislation(limit = 512) {
  const { model, dimensions } = embeddingConfig();
  if (!process.env.DATABASE_URL) throw new Error("Database unavailable");
  if (!model) throw new Error("Embedding provider is not configured");
  const sql = neon(process.env.DATABASE_URL);
  const vectorColumn = embeddingVectorColumn(dimensions);
  const rows = await sql.query(
    `WITH grouped AS (
       SELECT i.file_number,
         max(d.indexed_at) AS indexed_at,
         max(d.meeting_date) AS meeting_date,
         (array_agg(i.title ORDER BY d.meeting_date DESC, i.ordinal DESC))[1] AS title,
         (array_agg(i.matter ORDER BY d.meeting_date DESC, i.ordinal DESC))[1] AS matter,
         string_agg(left(i.content, 3000), E'\n---\n' ORDER BY d.meeting_date DESC, i.ordinal DESC) AS occurrences
       FROM legislative_items i
       JOIN documents d ON d.id = i.document_id
       WHERE i.file_number <> ''
       GROUP BY i.file_number
     ), canonical AS (
       SELECT file_number AS entity_key, indexed_at, meeting_date,
         left(title || E'\n' || matter || E'\n' || occurrences, 4000) AS content
       FROM grouped
     )
     SELECT c.entity_key, c.content
     FROM canonical c
     LEFT JOIN semantic_embeddings e
       ON e.entity_type = 'legislative-item'
      AND e.entity_key = c.entity_key
      AND e.model = $1
      AND e.dimensions = $2
     WHERE e.entity_key IS NULL OR e.${vectorColumn} IS NULL
        OR e.content_sha256 <> encode(digest(c.content, 'sha256'), 'hex')
     ORDER BY (e.entity_key IS NULL) DESC, c.meeting_date DESC, c.entity_key
     LIMIT $3`,
    [model, dimensions, limit],
  ) as CorpusRow[];

  let indexed = 0;
  const requestBatchSize = 128;
  const concurrentBatches = 2;
  const groupSize = requestBatchSize * concurrentBatches;
  for (let offset = 0; offset < rows.length; offset += groupSize) {
    const group = rows.slice(offset, offset + groupSize);
    const batches = Array.from(
      { length: Math.ceil(group.length / requestBatchSize) },
      (_, batchIndex) => group.slice(batchIndex * requestBatchSize, (batchIndex + 1) * requestBatchSize),
    );
    const batchVectors = await Promise.all(
      batches.map((batch) => requestEmbeddings(batch.map((record) => record.content))),
    );
    const records = batches.flatMap((batch, batchIndex) => {
      const vectors = batchVectors[batchIndex];
      if (vectors.length !== batch.length || vectors.some((vector) => vector.length !== dimensions)) {
        throw new Error("Embedding provider returned unexpected vector dimensions");
      }
      return batch.map((record, index) => ({
        entity_type: "legislative-item",
        entity_key: record.entity_key,
        model,
        dimensions,
        embedding: vectorLiteral(vectors[index]),
        content_sha256: createHash("sha256").update(record.content).digest("hex"),
      }));
    });
    await sql.query(
      `INSERT INTO semantic_embeddings
         (entity_type, entity_key, model, dimensions, ${vectorColumn}, content_sha256)
       SELECT entity_type, entity_key, model, dimensions, embedding::vector, content_sha256
       FROM jsonb_to_recordset($1::jsonb) AS x(
         entity_type text, entity_key text, model text, dimensions integer,
         embedding text, content_sha256 text
       )
       ON CONFLICT (entity_type, entity_key, model) DO UPDATE SET
         dimensions = excluded.dimensions,
         ${vectorColumn} = excluded.${vectorColumn},
         content_sha256 = excluded.content_sha256,
         updated_at = now()`,
      [JSON.stringify(records)],
    );
    indexed += group.length;
  }

  const [remainingRow] = await sql.query(
    `WITH grouped AS (
       SELECT i.file_number,
         (array_agg(i.title ORDER BY d.meeting_date DESC, i.ordinal DESC))[1] AS title,
         (array_agg(i.matter ORDER BY d.meeting_date DESC, i.ordinal DESC))[1] AS matter,
         string_agg(left(i.content, 3000), E'\n---\n' ORDER BY d.meeting_date DESC, i.ordinal DESC) AS occurrences
       FROM legislative_items i JOIN documents d ON d.id = i.document_id
       WHERE i.file_number <> '' GROUP BY i.file_number
     ), canonical AS (
       SELECT file_number AS entity_key,
         left(title || E'\n' || matter || E'\n' || occurrences, 4000) AS content
       FROM grouped
     )
     SELECT count(*)::int AS remaining
     FROM canonical c
     LEFT JOIN semantic_embeddings e
      ON e.entity_type = 'legislative-item' AND e.entity_key = c.entity_key
      AND e.model = $1 AND e.dimensions = $2 AND e.${vectorColumn} IS NOT NULL
     WHERE e.entity_key IS NULL
        OR e.content_sha256 <> encode(digest(c.content, 'sha256'), 'hex')`,
    [model, dimensions],
  );
  return { indexed, remaining: Number(remainingRow?.remaining ?? 0), model, dimensions };
}
