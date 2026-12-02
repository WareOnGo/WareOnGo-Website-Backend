"""Owner-approved concise copy for an explicit, frozen cohort, via OpenAI Batch.

Use a fresh LDP_COPY_RUN_DIR. Original strict jobs and validation stay unchanged.
Generation length/uniqueness gates do not apply; source and payload checks do.
"""
import argparse
import hashlib
import json
import os
import re
from collections import Counter
from decimal import Decimal
from pathlib import Path

from psycopg.types.json import Jsonb
from common import HERE, MODEL, RUN, canonical, db, digest, load, now, save, safe_failure
from contract import obj, TEXT, NULLTEXT
from export import fetch_sources
from prepare import source_hash

VERSION = 'ldp-prd-2026-12-03-concise-v1'
PUBLIC_KEYS = ('about', 'location', 'fit', 'faqs', 'meta')
SCHEMA = obj({
    'about': TEXT, 'location': TEXT, 'fit': NULLTEXT,
    'faqs': {'type': 'array', 'items': obj({'q': TEXT, 'a': TEXT})}, 'meta': TEXT,
    'evidence': {'type': 'array', 'items': obj({
        'target': TEXT, 'fact_ids': {'type': 'array', 'items': TEXT}})},
})


def fact_sheet(record):
    # No pins, contacts, internal IDs, hidden notes or stale area comparisons.
    facts = {k: {a: b for a, b in v.items() if a in ('value', 'label', 'unit')}
             for k, v in record['facts'].items()
             if not k.startswith('map_') and k not in
             ('rate_position', 'size_position', 'other_live_listings', 'size_option_count')}
    return {'is_bts': record['bts'], 'facts': facts, 'faq_topics': record['faq_topics']}


def content_hash(sheet):
    return digest({'prompt_version': VERSION, 'sheet': sheet})


def numeric_values(value):
    # Decimal comparison tolerates Indian/Western grouping without unit conversion.
    # Walk fact containers before parsing: JSON array separators are not thousands
    # separators (e.g. the facts [18, 6] must not become the number 186).
    if isinstance(value, dict):
        return set().union(*(numeric_values(v) for v in value.values()))
    if isinstance(value, (list, tuple)):
        return set().union(*(numeric_values(v) for v in value))
    return {Decimal(n.replace(',', '')) for n in
            re.findall(r'\d[\d,]*(?:\.\d+)?', str(value))}


def fields(output):
    result = {k: output.get(k) for k in ('about', 'location', 'fit', 'meta')}
    for i, faq in enumerate(output.get('faqs', [])):
        for k in ('q', 'a'):
            result[f'faqs.{i}.{k}'] = faq.get(k)
    return {k: v for k, v in result.items() if v is not None}


def issues(record, output):
    import jsonschema
    try:
        jsonschema.validate(output, SCHEMA)
    except jsonschema.ValidationError:
        return ['invalid_schema']
    sheet = record['sheet']; facts = sheet['facts']; problems = []
    if len(output['faqs']) != len(sheet['faq_topics']) or not 2 <= len(output['faqs']) <= 4:
        problems.append('faq_count')
    if output['fit'] and 'suitable_for' not in facts:
        problems.append('unsupported_fit')
    evidence = {item['target']: item['fact_ids'] for item in output['evidence']}
    if len(evidence) != len(output['evidence']):
        problems.append('duplicate_evidence_target')
    for target, text in fields(output).items():
        if not text.strip() or re.fullmatch(r'(?:n/?a|none|null|undefined|tbd)', text.strip(), re.I):
            problems.append(f'{target}:empty')
        if re.search(r'[<>`*_]|https?://|www\.|\[[^\]]*\]\(|[\w.+-]+@[\w.-]+', text):
            problems.append(f'{target}:markup_or_contact')
        ids = evidence.get(target, [])
        if not ids or any(key not in facts for key in ids):
            problems.append(f'{target}:missing_evidence')
            continue
        allowed_numbers = numeric_values([facts[key]['value'] for key in ids])
        if 'area_options' in ids:
            options = facts['area_options']['value']
            # Counts of explicitly supplied options are supported derivations;
            # their sum and any inferred floor/block layout are not.
            allowed_numbers.update([len(options), *Counter(options).values()])
        if numeric_values(text) - allowed_numbers:
            problems.append(f'{target}:unsupported_number')
    if len({f['q'].strip().lower() for f in output['faqs']}) != len(output['faqs']):
        problems.append('duplicate_faq')
    return problems


def prepare(original_records, name, retry=None):
    directory = RUN / name
    if directory.exists():
        raise RuntimeError('Job directory already exists; resume instead of duplicating it')
    if retry:
        prior = {str(r['warehouse_id']): r for r in load(RUN / retry / 'records.json')}
        checked = load(RUN / retry / 'validation.json')
        selected = [prior[wid] for wid, item in checked['records'].items() if item['issues']]
    else:
        original = load(original_records)
        current = {r['id']: r for r in load(RUN / 'sources.json')['records']}
        if len(original) != len(current) or {r['warehouse_id'] for r in original} != set(current):
            raise RuntimeError('Frozen source/cohort identities differ')
        selected = []
        for r in original:
            row = current[r['warehouse_id']]
            if row['ldp_copy'] is not None:
                continue
            if not row['copy_is_sql_null'] or source_hash(row) != r['source_hash']:
                raise RuntimeError('Source changed or copy contains JSON null; refresh before generation')
            selected.append({'warehouse_id': r['warehouse_id'], 'source_hash': r['source_hash'],
                             'sheet': fact_sheet(r)})
        save(RUN / 'cohort.json', {'warehouse_ids': sorted(current), 'captured_at': now(),
                                 'preserved_ids': sorted(k for k, r in current.items() if r['ldp_copy'] is not None)})
    if not selected:
        raise RuntimeError('No missing records selected')
    prompt = (HERE / 'writer-full-cohort.md').read_text()
    requests = []
    for r in selected:
        sheet = dict(r['sheet'])
        if retry:
            sheet['correction_needed'] = checked['records'][str(r['warehouse_id'])]['issues']
            sheet['correction_instruction'] = (
                'Return exactly the supplied FAQ topics, no extra empty FAQ. '
                'Cite at least one valid fact ID for every question and answer, '
                'including the final FAQ. Check every digit against the facts.')
        requests.append({'custom_id': f'{name}-w{r["warehouse_id"]}-{content_hash(r["sheet"])[:12]}',
                         'method': 'POST', 'url': '/v1/responses', 'body': {
                             'model': MODEL, 'instructions': prompt, 'input': canonical(sheet),
                             'store': False, 'reasoning': {'effort': 'low'}, 'max_output_tokens': 5000,
                             'text': {'format': {'type': 'json_schema', 'name': 'ldp_concise_copy',
                                                'strict': True, 'schema': SCHEMA}}}})
    directory.mkdir(parents=True, mode=0o700)
    path = directory / 'input.jsonl'
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as stream:
        for request in requests:
            stream.write(canonical(request) + '\n')
    save(directory / 'records.json', selected)
    save(directory / 'state.json', {'name': name, 'model': MODEL, 'prompt_version': VERSION,
         'prompt_sha256': hashlib.sha256(prompt.encode()).hexdigest(),
         'input_sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
         'warehouse_ids': [r['warehouse_id'] for r in selected], 'requests': len(requests),
         'created_at': now(), 'status': 'prepared', 'file_id': None, 'batch_id': None,
         'retry_of': retry, 'checker': False})
    print(json.dumps({'job': name, 'requests': len(requests), 'bytes': path.stat().st_size}))


def validate(name):
    rows = load(RUN / name / 'records.json'); outputs = load(RUN / name / 'outputs.json')
    result = {'checked_at': now(), 'prompt_version': VERSION, 'records': {}}
    for r in rows:
        item = outputs.get(str(r['warehouse_id']), {})
        problems = issues(r, item['output']) if item.get('output') else ['provider_failure']
        result['records'][str(r['warehouse_id'])] = {'issues': problems, 'facts_hash': content_hash(r['sheet'])}
    result['counts'] = {'valid': sum(not r['issues'] for r in result['records'].values()),
                        'needs_correction': sum(bool(r['issues']) for r in result['records'].values())}
    save(RUN / name / 'validation.json', result)
    print(json.dumps({'job': name, **result['counts'],
                      'issues': dict(Counter(p for r in result['records'].values() for p in r['issues']))}))


def write_action(record, row, value):
    """Refuse changed facts and concurrent editorial replacement, including JSON null."""
    if source_hash(row) != record['source_hash']:
        raise RuntimeError(f'Source changed for WHID {record["warehouse_id"]}')
    if row['ldp_copy'] is not None:
        if not isinstance(row['ldp_copy'], dict) or any(
            row['ldp_copy'].get(k) != value[k]
            for k in (*PUBLIC_KEYS, 'facts_hash', 'prompt_version')
        ):
            raise RuntimeError('Existing copy differs; refusing overwrite')
        return 'already_written'
    if not row['copy_is_sql_null']:
        raise RuntimeError('Existing JSON null; refusing overwrite')
    return 'write'


def import_jobs(names, apply=False):
    cohort = load(RUN / 'cohort.json'); ids = cohort['warehouse_ids']; chosen = {}
    for name in names:
        outputs = load(RUN / name / 'outputs.json')
        for r in load(RUN / name / 'records.json'):
            output = outputs[str(r['warehouse_id'])].get('output')
            if output and not issues(r, output):
                chosen[r['warehouse_id']] = (r, output, name)
    missing = set(ids) - set(cohort['preserved_ids']) - set(chosen)
    if missing:
        raise RuntimeError(f'{len(missing)} cohort records still need generation/correction')
    audit_path = RUN / ('import-result.json' if apply else 'import-preview.json')
    audit = load(audit_path) if apply and audit_path.exists() else {'started_at': now(), 'records': {}}
    with db(readonly=not apply) as conn:
        for offset in range(0, len(ids), 20):
            chunk = ids[offset:offset + 20]; results = {}
            with conn.transaction():
                conn.execute("SET LOCAL lock_timeout='2s'")
                conn.execute("SET LOCAL statement_timeout='20s'")
                if apply:
                    conn.execute('SELECT id FROM public."Warehouse" WHERE id=ANY(%s) ORDER BY id FOR UPDATE', (chunk,)).fetchall()
                    conn.execute('SELECT "warehouseId" FROM public."WarehouseData" WHERE "warehouseId"=ANY(%s) ORDER BY "warehouseId" FOR UPDATE', (chunk,)).fetchall()
                current = {r['id']: r for r in fetch_sources(conn, chunk)}
                if set(current) != set(chunk):
                    raise RuntimeError('Cohort source row deleted')
                for wid in chunk:
                    row = current[wid]
                    if wid in cohort['preserved_ids']:
                        if not row['ldp_copy']:
                            raise RuntimeError('Previously published copy disappeared')
                        action = 'preserved'
                    else:
                        record, output, origin = chosen[wid]
                        value = {**{k: output[k] for k in PUBLIC_KEYS}, 'facts_hash': content_hash(record['sheet']),
                                 'prompt_version': VERSION, 'generated_at': now()}
                        action = write_action(record, row, value)
                        if action == 'write' and apply:
                            updated = conn.execute('UPDATE public."Warehouse" SET ldp_copy=%s WHERE id=%s AND ldp_copy IS NULL RETURNING ldp_copy', (Jsonb(value), wid)).fetchone()
                            if not updated or updated['ldp_copy'] != value:
                                raise RuntimeError('Copy readback mismatch')
                            action = 'written'
                    results[str(wid)] = {'result': action, 'at': now()}
                after = {r['id']: r for r in fetch_sources(conn, chunk)} if apply else current
                if any(source_hash(current[wid]) != source_hash(after[wid]) for wid in chunk):
                    raise RuntimeError('Source preservation check failed')
            audit['records'].update(results)
            save(audit_path, audit)
    audit['finished_at'] = now()
    audit['counts'] = dict(Counter(r['result'] for r in audit['records'].values()))
    save(audit_path, audit)
    print(json.dumps({'apply': apply, **audit['counts']}))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('action', choices=['prepare', 'validate', 'import'])
    p.add_argument('names', nargs='+')
    p.add_argument('--original-records', type=Path)
    p.add_argument('--retry-of')
    p.add_argument('--apply', action='store_true')
    args = p.parse_args()
    if any(not re.fullmatch(r'[a-z0-9-]+', name) for name in args.names):
        p.error('Use simple run names')
    try:
        if args.action == 'prepare':
            prepare(args.original_records, args.names[0], args.retry_of)
        elif args.action == 'validate':
            for name in args.names:
                validate(name)
        else:
            import_jobs(args.names, args.apply)
    except Exception as error:
        print(json.dumps(safe_failure(error)))
        raise SystemExit(1)
