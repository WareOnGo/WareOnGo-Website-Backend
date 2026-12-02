"""Store verified copy without overwriting existing content or changed source data."""
import argparse
import json
from pathlib import Path
from psycopg.types.json import Jsonb

from common import RUN, PROMPT_VERSION, db, digest, load, now, save, safe_failure
from contract import facts_hash
from export import fetch_sources
from prepare import source_hash
from validate import local_issues, Catalog
from batch import job_records
from editorial import issues as editorial_issues

PUBLIC_KEYS=('about','location','fit','faqs','meta')


def payload(item, generated_at):
    return {**{k:item['output'][k] for k in PUBLIC_KEYS},'facts_hash':item['facts_hash'],
            'generated_at':generated_at,'prompt_version':PROMPT_VERSION}


def decision(record, current, item):
    existing=current.get('ldp_copy')
    if existing is None and current.get('copy_is_sql_null') is False: return 'existing_copy_preserved'
    if existing is not None:
        same=isinstance(existing,dict) and existing.get('facts_hash')==item['facts_hash'] and existing.get('prompt_version')==PROMPT_VERSION
        same=same and all(existing.get(k)==item['output'][k] for k in PUBLIC_KEYS)
        return 'already_written' if same else 'existing_copy_preserved'
    if source_hash(current)!=record['source_hash']: return 'source_changed'
    return 'write'


def import_copy(validation_path, apply=False):
    validation=load(validation_path)
    if validation.get('prompt_version')!=PROMPT_VERSION or validation.get('require_checker') is not True:
        raise ValueError('A final validation with required factual review is necessary')
    accepted=validation['accepted']; records={}
    for item in accepted.values():
        if item['origin'] not in records: records[item['origin']]=job_records(item['origin'])
    catalog=Catalog()
    for wid,item in accepted.items():
        r=records[item['origin']][int(wid)]
        if r['skip_reasons'] or item.get('verified') is not True or item['facts_hash']!=facts_hash(r) or r.get('prompt_version')!=PROMPT_VERSION:
            raise ValueError('Unverified, ineligible or stale prepared content')
        if local_issues(r,item['output']) or editorial_issues(item['output']) or catalog.assess(r,item['output'])[0]:
            raise ValueError('Final copy no longer passes local/catalog gates')
        catalog.add(r,item['output'])
    path=RUN/('import-result.json' if apply else 'import-preview.json')
    report={'started_at':now(),'validation_sha256':digest(validation),'apply':apply,'records':{}}
    if apply and path.exists():
        previous=load(path)
        # A resumed run retains its audit and original generation timestamps.
        if previous['validation_sha256']!=report['validation_sha256']: raise ValueError('Refusing to replace a different import audit')
        report=previous
    save(path,report)
    ids=sorted(int(i) for i in accepted)
    with db(readonly=not apply) as conn:
        for start in range(0,len(ids),20):
            chunk=ids[start:start+20]; results={}
            with conn.transaction():
                conn.execute("SET LOCAL lock_timeout='2s'")
                conn.execute("SET LOCAL statement_timeout='20s'")
                if apply:
                    # Lock both source rows before comparing the full permitted snapshot.
                    conn.execute('SELECT id FROM public."Warehouse" WHERE id=ANY(%s) ORDER BY id FOR UPDATE',(chunk,)).fetchall()
                    conn.execute('SELECT "warehouseId" FROM public."WarehouseData" WHERE "warehouseId"=ANY(%s) ORDER BY "warehouseId" FOR UPDATE',(chunk,)).fetchall()
                current={r['id']:r for r in fetch_sources(conn,chunk)}
                generated_at=now()
                for wid in chunk:
                    key=str(wid); item=accepted[key]; r=records[item['origin']][wid]; row=current.get(wid)
                    action=decision(r,row,item) if row else 'source_deleted'
                    if action=='write' and apply:
                        value=payload(item,generated_at)
                        updated=conn.execute('UPDATE public."Warehouse" SET ldp_copy=%s WHERE id=%s AND ldp_copy IS NULL RETURNING ldp_copy',
                                             (Jsonb(value),wid)).fetchone()
                        if not updated or updated['ldp_copy']!=value: raise RuntimeError('Conditional update verification failed')
                        action='written'
                    results[key]={'result':action,'facts_hash':item['facts_hash'],'at':generated_at}
                if apply:
                    after={r['id']:r for r in fetch_sources(conn,chunk)}
                    for wid,row in current.items():
                        if source_hash(row)!=source_hash(after[wid]): raise RuntimeError('A source field changed during import; rolling back chunk')
            # Only record writes after the transaction committed successfully.
            report['records'].update(results); save(path,report)
    from collections import Counter
    report.update({'finished_at':now(),'counts':dict(Counter(v['result'] for v in report['records'].values()))})
    save(path,report); print(json.dumps({k:v for k,v in report.items() if k!='records'}))
    return report


if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('validation_path',type=Path); p.add_argument('--apply',action='store_true')
    args=p.parse_args()
    try: import_copy(args.validation_path,args.apply)
    except Exception as error:
        print(json.dumps(safe_failure(error))); raise SystemExit(1)
