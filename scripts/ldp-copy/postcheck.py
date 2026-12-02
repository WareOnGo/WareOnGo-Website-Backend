"""Read-only verification of the final stored JSON and fallback accounting."""
import json
from collections import Counter
from common import RUN, PROMPT_VERSION, db, load, save, now, safe_failure
from import_copy import PUBLIC_KEYS
from export import fetch_sources


def check():
    final=load(RUN/'final-validation.json'); imported=load(RUN/'import-result.json')
    expected={int(i):final['accepted'][i] for i,r in imported['records'].items() if r['result'] in ('written','already_written')}
    with db() as conn:
        conn.execute("SET LOCAL statement_timeout='30s'")
        rows=fetch_sources(conn,list(expected)) if expected else []
        counts=conn.execute('''SELECT count(*)::int AS warehouses, count(ldp_copy)::int AS with_copy,
          count(*) FILTER(WHERE ldp_copy->>'prompt_version'=%s)::int AS this_version,
          count(ai_description)::int AS legacy_nonempty,
          count(*) FILTER(WHERE ldp_copy IS NULL)::int AS null_copy_fallback
          FROM public."Warehouse"''',(PROMPT_VERSION,)).fetchone()
        staged=conn.execute('SELECT count(ldp_copy)::int AS staged_with_copy FROM public."StagedWarehouse"').fetchone()
        conn.rollback()
    issues=[]
    if len(rows)!=len(expected): issues.append('Some expected warehouse rows no longer exist')
    for row in rows:
        item=expected[row['id']]; copy=row['ldp_copy']
        if not isinstance(copy,dict) or copy.get('facts_hash')!=item['facts_hash'] or copy.get('prompt_version')!=PROMPT_VERSION:
            issues.append(f'Warehouse {row["id"]}: stored metadata mismatch'); continue
        if any(copy.get(k)!=item['output'][k] for k in PUBLIC_KEYS): issues.append(f'Warehouse {row["id"]}: stored content mismatch')
        if not copy.get('generated_at'): issues.append(f'Warehouse {row["id"]}: missing generation timestamp')
    report={'checked_at':now(),'expected_stored':len(expected),'matched_stored':len(rows)-len(issues),
            'database_counts':counts,**staged,'issues':issues,
            'excluded_csv_rows':load(RUN/'exclusion-csv-summary.json')['rows'],
            'legacy_baseline':load(RUN/'import-rehearsal.json')['live_baseline']['with_legacy_description']}
    save(RUN/'postcheck.json',report); print(json.dumps(report))
    if issues: raise RuntimeError('Stored copy verification failed')


if __name__=='__main__':
    try: check()
    except Exception as error:
        print(json.dumps(safe_failure(error))); raise SystemExit(1)
