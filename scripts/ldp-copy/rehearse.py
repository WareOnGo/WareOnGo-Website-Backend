"""Exercise conditional JSONB writes and rollback in session-local temporary tables."""
import json
from psycopg.types.json import Jsonb
from batch import job_records
from common import RUN, db, load, save, now, digest, safe_failure
from export import fetch_sources
from prepare import source_hash
from import_copy import decision, payload
from contract import facts_hash


def rehearse():
    prepared=job_records('catalog-v2-01')
    sample=list(prepared)[:25]
    with db(readonly=False) as conn:
        conn.execute("SET LOCAL statement_timeout='20s'")
        current=fetch_sources(conn,sample)
        unchanged=sum(source_hash(row)==prepared[row['id']]['source_hash'] for row in current)
        baseline=conn.execute('''SELECT count(*)::int AS total,
          count(ldp_copy)::int AS with_ldp_copy, count(ai_description)::int AS with_legacy_description
          FROM public."Warehouse"''').fetchone()
        triggers=conn.execute('''SELECT t.tgname, pg_get_triggerdef(t.oid) AS definition
          FROM pg_trigger t WHERE t.tgrelid='public."Warehouse"'::regclass AND NOT t.tgisinternal''').fetchall()
        conn.execute('CREATE TEMP TABLE ldp_write_rehearsal(id int PRIMARY KEY, ldp_copy jsonb, legacy text, source jsonb) ON COMMIT DROP')
        row=current[0]; record=prepared[row['id']]
        record['source_hash']=source_hash(row)
        output={'about':'Fixture about.','location':'Fixture location.','fit':None,'faqs':[], 'meta':'Fixture meta.'}
        item={'output':output,'facts_hash':facts_hash(record)}; value=payload(item,now())
        conn.execute('INSERT INTO ldp_write_rehearsal VALUES(1,NULL,%s,%s),(2,%s,%s,%s)',
                     ('legacy unchanged',Jsonb(json.loads(json.dumps(row,default=str))),Jsonb({'about':'existing editorial'}),
                      'another legacy',Jsonb({'source':'untouched'})))
        checks={}
        changed={**row,'ratePerSqft':'499'}
        checks['concurrent_source_edit_skipped']=decision(record,changed,item)=='source_changed'
        checks['existing_copy_preserved']=decision(record,{**row,'ldp_copy':{'about':'existing editorial'}},item)=='existing_copy_preserved'
        first=conn.execute('UPDATE ldp_write_rehearsal SET ldp_copy=%s WHERE id=%s AND ldp_copy IS NULL RETURNING ldp_copy',(Jsonb(value),1)).fetchone()
        second=conn.execute('UPDATE ldp_write_rehearsal SET ldp_copy=%s WHERE id=%s AND ldp_copy IS NULL RETURNING ldp_copy',(Jsonb(value),1)).fetchone()
        existing=conn.execute('UPDATE ldp_write_rehearsal SET ldp_copy=%s WHERE id=%s AND ldp_copy IS NULL RETURNING ldp_copy',(Jsonb(value),2)).fetchone()
        checks['jsonb_roundtrip']=first['ldp_copy']==value
        checks['idempotent_conditional_write']=second is None
        checks['conditional_write_preserves_editorial']=existing is None
        before=conn.execute('SELECT * FROM ldp_write_rehearsal ORDER BY id').fetchall()
        try:
            with conn.transaction():
                conn.execute("UPDATE ldp_write_rehearsal SET legacy='rollback this' WHERE id=1")
                raise RuntimeError('intentional rehearsal rollback')
        except RuntimeError: pass
        after=conn.execute('SELECT * FROM ldp_write_rehearsal ORDER BY id').fetchall()
        checks['savepoint_rollback_preserves_rows']=before==after
        checks['source_and_legacy_preserved']=after[0]['legacy']=='legacy unchanged' and digest(after[0]['source'])==digest(row)
        if not all(checks.values()): raise RuntimeError('Database rehearsal failed')
        # Roll back even the temporary fixture; no live record was written.
        conn.rollback()
    report={'checked_at':now(),'checks':checks,'live_source_sample':len(current),'unchanged_sources':unchanged,
            'live_baseline':baseline,'warehouse_triggers':triggers,'live_warehouse_writes':0}
    save(RUN/'import-rehearsal.json',report)
    print(json.dumps({k:v for k,v in report.items() if k!='warehouse_triggers'}))


if __name__=='__main__':
    try: rehearse()
    except Exception as error:
        print(json.dumps(safe_failure(error))); raise SystemExit(1)
