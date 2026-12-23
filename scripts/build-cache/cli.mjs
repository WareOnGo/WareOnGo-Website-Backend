import { readFile, writeFile } from 'node:fs/promises';
import prisma from '../../models/prismaClient.js';
import { captureDataset } from './capture.mjs';
import { applySchema, persistDataset, downloadDataset, writeDataset } from './store.mjs';

if (process.env.BUILD_CACHE_EXPERIMENT !== '1') throw new Error('Local experiment only');
const [command, ...args] = process.argv.slice(2);
const started = performance.now();
try {
  if (command === 'schema') {
    await applySchema(prisma);
    console.log('Created dedicated wog_website_build_ tables');
  } else if (command === 'refresh') {
    const [apiBase, scopesFile, manifestFile] = args;
    if (!apiBase || !scopesFile || !manifestFile) throw new Error('refresh API_BASE SCOPES_JSON MANIFEST_OUTPUT');
    const scopeQueries = JSON.parse(await readFile(scopesFile, 'utf8'));
    const maxAgeHours = process.env.BUILD_CACHE_MAX_AGE_HOURS === undefined ? 4 : Number(process.env.BUILD_CACHE_MAX_AGE_HOURS);
    const dataset = await captureDataset(prisma, { apiBase, scopeQueries, maxAgeHours });
    const storing = performance.now();
    await persistDataset(prisma, dataset);
    const result = { ...dataset.manifest, persistSeconds: (performance.now() - storing) / 1000, totalSeconds: (performance.now() - started) / 1000 };
    await writeFile(manifestFile, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
  } else if (command === 'download') {
    const [id, file] = args;
    if (!id || !file) throw new Error('download GENERATION_UUID OUTPUT');
    const dataset = await downloadDataset(prisma, id);
    await writeDataset(file, dataset);
    console.log(JSON.stringify({ id, seconds: (performance.now() - started) / 1000, documents: dataset.documents.length }));
  } else throw new Error('Expected schema, refresh, or download');
} catch (error) {
  console.error('Build-cache command failed:', error.message);
  process.exitCode = 1;
} finally { await prisma.$disconnect(); }
