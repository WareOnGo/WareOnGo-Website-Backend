// Only the reviewed public text belongs in HTTP/build payloads. Generation
// metadata, source facts and any future internal keys remain in the database.
export function publicWarehouseCopy(copy) {
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)
    || typeof copy.facts_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(copy.facts_hash)
    || typeof copy.prompt_version !== 'string' || !copy.prompt_version.trim()
    || typeof copy.generated_at !== 'string' || !Number.isFinite(Date.parse(copy.generated_at))
    || !['about', 'location', 'meta'].every(key => typeof copy[key] === 'string' && copy[key].trim())
    || (copy.fit != null && typeof copy.fit !== 'string')
    || !Array.isArray(copy.faqs) || copy.faqs.length < 2 || copy.faqs.length > 4
    || !copy.faqs.every(item => item && typeof item.q === 'string' && item.q.trim()
      && typeof item.a === 'string' && item.a.trim())) return null;
  return {
    about: copy.about, location: copy.location, fit: copy.fit || null,
    faqs: copy.faqs.map(({ q, a }) => ({ q, a })), meta: copy.meta,
  };
}

// Content changes include offline JSONB imports, which intentionally leave the
// source record's status_updated_at untouched. Ignore missing/invalid dates.
export function warehouseContentUpdatedAt(sourceUpdatedAt, copyGeneratedAt) {
  const dates = [sourceUpdatedAt, copyGeneratedAt]
    .filter(value => typeof value === 'string' || value instanceof Date)
    .map(value => new Date(value).getTime())
    .filter(Number.isFinite);
  return dates.length ? new Date(Math.max(...dates)).toISOString() : null;
}
