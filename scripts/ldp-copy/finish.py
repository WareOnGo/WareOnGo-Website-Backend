"""Resume a submitted catalog job through verification, one retry and safe import.

Each invocation advances the durable workflow once and exits. It does not sleep,
use synchronous model generation, repeat paid submissions, or publish website copy.
"""
import argparse
import collections
import csv
import fcntl
import json
from pathlib import Path

from batch import build, poll, submit
from common import RUN, load, save, now, safe_failure
from import_copy import import_copy
from validate import validate_runs
from editorial import hold

TERMINAL={'completed','failed','cancelled','expired'}


def ready(name):
    state=load(RUN/name/'state.json')
    if not state.get('batch_id'): submit(name)
    if not (RUN/name/'outputs.json').exists(): poll(name)
    state=load(RUN/name/'state.json')
    if state['status'] not in TERMINAL: return False
    if state['status']!='completed':
        # Inspect queue/quota/provider errors before deciding how to recover.
        # An expired/cancelled batch may have billable partial results.
        raise RuntimeError('Batch ended unsuccessfully; inspect provider-status.json before continuing')
    return True


def make_checker(writer, checker):
    outputs=load(RUN/writer/'outputs.json')
    ids=[int(i) for i,v in outputs.items() if (v.get('output') or {}).get('status')=='READY']
    if not ids: return None
    if not (RUN/checker/'state.json').exists(): build(checker,ids,writer,True)
    return checker


def step(writer, apply=False):
    path=RUN/'workflow.json'
    if path.exists():
        flow=load(path)
        if flow['writer']!=writer: raise ValueError('Another catalog workflow already exists')
    else:
        flow={'writer':writer,'created_at':now(),'phase':'writing'}; save(path,flow)
    if flow['phase']=='complete': print(json.dumps(flow)); return
    if flow['phase']=='writing':
        if not ready(writer): return
        flow.update({'phase':'checking','checker':make_checker(writer,writer+'-check')}); save(path,flow)
    if flow['phase']=='checking':
        checker=flow['checker']
        if checker and not ready(checker): return
        result=validate_runs([writer],[checker] if checker else [],require_checker=True)
        flow.update({'first_pass_accepted':result['accepted_total'],'first_pass_failed':result['failed']})
        ids=[int(i) for i,r in result['records'].items() if not r['accepted']]
        if ids:
            retry=writer+'-retry'
            if not (RUN/retry/'state.json').exists(): build(retry,ids,writer)
            flow.update({'phase':'retry_writing','retry':retry})
        else:
            save(RUN/'final-validation.json',result); flow['phase']='import_ready'
        save(path,flow)
    if flow['phase']=='retry_writing':
        if not ready(flow['retry']): return
        flow.update({'phase':'retry_checking','retry_checker':make_checker(flow['retry'],flow['retry']+'-check')}); save(path,flow)
    if flow['phase']=='retry_checking':
        checker=flow['retry_checker']
        if checker and not ready(checker): return
        result=validate_runs([flow['retry']],[checker] if checker else [],
            baseline=RUN/writer/'validation.json',destination=RUN/'final-validation.json',require_checker=True)
        flow.update({'phase':'import_ready','accepted_total':result['accepted_total'],'review_queue':result['failed']}); save(path,flow)
    if flow['phase']=='import_ready':
        if not apply:
            print(json.dumps({'phase':'import_ready','next':'Run with --apply to store verified copy; templates remain available.'})); return
        if not (RUN/'import-result.json').exists(): hold()
        result=import_copy(RUN/'final-validation.json',apply=True)
        final=load(RUN/'final-validation.json')
        flow.update({'phase':'complete','accepted_total':final['accepted_total'],'review_queue':final['failed'],
                     'import_counts':result['counts'],'completed_at':now()}); save(path,flow)
        report(flow)
    print(json.dumps(flow))


def report(flow):
    prepared=load(RUN/'prepared-with-maps.json'); validation=load(RUN/'final-validation.json')
    imported=load(RUN/'import-result.json'); statuses={}
    for r in prepared['records']:
        wid=str(r['warehouse_id'])
        if wid in imported['records']:
            status=imported['records'][wid]['result']; reasons=[]
        elif r['skip_reasons']:
            status='fallback_data'; reasons=r['skip_reasons']
        else:
            status='fallback_quality'; reasons=validation.get('records',{}).get(wid,{}).get('issues',[])
        statuses[wid]={'status':status,'reasons':reasons,'visible':r['visible'],'tier':r['tier']}
    usage={'input_tokens':0,'output_tokens':0,'total_tokens':0}
    jobs=[]
    for p in RUN.glob('*/usage.json'):
        state=load(p.parent/'state.json'); item=load(p)
        if state.get('batch_id'):
            jobs.append({'name':state['name'],'batch_id':state['batch_id'],'requests':state['requests'],'usage':item})
            for key in usage: usage[key]+=item.get(key,0)
    result={'finished_at':now(),'total_warehouses':len(statuses),'counts':dict(collections.Counter(r['status'] for r in statuses.values())),
            'visible_counts':dict(collections.Counter(r['status'] for r in statuses.values() if r['visible'])),
            'usage':usage,'estimated_batch_cost_usd':round((usage['input_tokens']+5*usage['output_tokens'])/1_000_000,4),
            'pricing_note':'Estimate using $1/M input and $5/M output Batch rates; invoice/cache discounts may differ.',
            'jobs':jobs,'records':statuses,'public_layout_changed':False,'legacy_ai_description_changed':False,
            'fallback':'Existing website templates remain in place; only fully validated nonempty copy was stored.',
            'release_pending':['Website rendering with per-block fallback','GSC baseline','Product 50-page spot check','Tier C indexing decision','Sitemap lastmod release','Fact-change generation hook']}
    save(RUN/'completion-report.json',result)
    submitted=set(load(RUN/flow['writer']/'state.json')['warehouse_ids'])
    csv_path=RUN.parent/'ai-backfill-results-2026-12-02.csv'
    with csv_path.open('w',encoding='utf-8-sig',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=['WHID','result','reason_codes'])
        writer.writeheader()
        for wid in sorted(submitted):
            item=statuses[str(wid)]
            codes=sorted({r.get('rule','') if isinstance(r,dict) else r for r in item['reasons']})
            writer.writerow({'WHID':wid,'result':item['status'],'reason_codes':'; '.join(codes)})
    csv_path.chmod(0o600)
    print(json.dumps({k:v for k,v in result.items() if k not in ('records','jobs','release_pending')}))


if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('writer'); p.add_argument('--apply',action='store_true'); args=p.parse_args()
    try:
        with (RUN/'workflow.lock').open('w') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            step(args.writer,args.apply)
    except Exception as error:
        print(json.dumps(safe_failure(error))); raise SystemExit(1)
