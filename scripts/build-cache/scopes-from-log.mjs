// One-time experiment input: which filters the unchanged full build requested.
// A production integration must emit this plan from route enumeration instead.
import { readFile, writeFile } from 'node:fs/promises';
const [file, output] = process.argv.slice(2);
if (!file || !output) throw new Error('scopes-from-log.mjs SOURCE_LOG OUTPUT_JSON');
const scopes = new Set(['']);
for (const line of (await readFile(file, 'utf8')).split('\n')) {
  const match = /Cache (?:BYPASS|MISS|HIT) for key: warehouses:.*:filters:(\{.*\})$/.exec(line);
  if (!match) continue;
  const filters = JSON.parse(match[1]);
  delete filters.maxId;
  const params = new URLSearchParams(Object.entries(filters).map(([key, value]) => [key,
    key === 'spaceRanges' ? value.map(range => `${range.min}-${range.max ?? ''}`).join(',')
      : Array.isArray(value) ? value.join(',') : String(value)]));
  params.sort(); scopes.add(params.toString());
}
if (scopes.size < 2) throw new Error('No location scopes found; is the baseline log complete?');
await writeFile(output, JSON.stringify([...scopes].sort(), null, 2) + '\n');
console.log(`Wrote ${scopes.size} static build scopes`);
