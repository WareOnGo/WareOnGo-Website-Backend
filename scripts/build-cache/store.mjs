import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { BuildRejection, validateDataset, validateManifest, generationId, canonical } from './contract.mjs';

export async function applySchema(db) {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await db.$transaction(async tx => {
    for (const statement of sql.split('-- statement')) await tx.$executeRawUnsafe(statement);
  });
}
export async function persistDataset(db, dataset, { now = Date.now, pruneExpired = false } = {}) {
  validateDataset(dataset, now());
  const { manifest, documents } = dataset;
  // Readers cannot observe partially written generations, including on errors.
  await db.$transaction(async tx => {
    await tx.$executeRaw`INSERT INTO public.wog_website_build_generations (id, manifest)
      VALUES (${manifest.id}::uuid, ${JSON.stringify(manifest)}::jsonb)`;
    for (let offset = 0; offset < documents.length; offset += 100) {
      const chunk = JSON.stringify(documents.slice(offset, offset + 100));
      await tx.$executeRaw`INSERT INTO public.wog_website_build_documents (generation_id, key, payload)
        SELECT ${manifest.id}::uuid, item.key, item.payload
        FROM jsonb_to_recordset(${chunk}::jsonb) AS item(key text, payload jsonb)`;
    }
    validateManifest(manifest, now()); // A slow publication must not mark expired data ready.
    await tx.$executeRaw`UPDATE public.wog_website_build_generations SET ready_at = clock_timestamp() WHERE id = ${manifest.id}::uuid`;
    if (pruneExpired) {
      await tx.$executeRaw`DELETE FROM public.wog_website_build_generations
        WHERE (manifest->>'expiresAt')::timestamptz <= clock_timestamp() AND id <> ${manifest.id}::uuid`;
    }
  }, { timeout: 120_000, maxWait: 15_000 });
}

// Order from the first CMS read. A slow earlier request might start its
// inventory transaction and finish persistence after a later publication.
export async function latestGenerationId(db) {
  const [row] = await db.$queryRaw`SELECT id FROM public.wog_website_build_generations
    WHERE ready_at IS NOT NULL AND manifest->>'purpose' = 'website-build'
    ORDER BY (manifest->>'captureStartedAt')::timestamptz DESC, ready_at DESC, id DESC LIMIT 1`;
  if (!row) throw new BuildRejection('No completed website build generation');
  return row.id;
}
export async function downloadDataset(db, requestedId, { now = Date.now } = {}) {
  const id = generationId(requestedId);
  const [row] = await db.$queryRaw`SELECT manifest FROM public.wog_website_build_generations WHERE id = ${id}::uuid AND ready_at IS NOT NULL`;
  if (!row) throw new Error('Requested generation is missing or incomplete');
  if (row.manifest.id !== id) throw new Error('Generation identity mismatch');
  validateManifest(row.manifest, now());
  const documents = [];
  let after = '';
  // Always the requested generation; never "latest" during a paged download.
  for (;;) {
    validateManifest(row.manifest, now());
    const chunk = await db.$queryRaw`SELECT key, payload FROM public.wog_website_build_documents
      WHERE generation_id = ${id}::uuid AND key > ${after} ORDER BY key LIMIT 200`;
    documents.push(...chunk);
    if (documents.length > row.manifest.documentCount) throw new Error('Unexpected extra generation documents');
    if (chunk.length < 200) break;
    after = chunk.at(-1).key;
  }
  const dataset = { manifest: row.manifest, documents };
  const [current] = await db.$queryRaw`SELECT manifest FROM public.wog_website_build_generations WHERE id = ${id}::uuid AND ready_at IS NOT NULL`;
  if (!current || canonical(current.manifest) !== canonical(row.manifest)) throw new Error('Generation changed or removed during download');
  validateDataset(dataset, now());
  return dataset;
}
export async function writeDataset(file, dataset, { now = Date.now } = {}) {
  validateDataset(dataset, now());
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(dataset) + '\n', { mode: 0o600, flag: 'wx' });
    validateManifest(dataset.manifest, now());
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
