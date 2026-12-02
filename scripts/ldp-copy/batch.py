"""Prepare, submit and retrieve OpenAI Batch jobs, with durable request identities."""
import argparse
import hashlib
import json
import os
import fcntl
from pathlib import Path
from common import HERE, MODEL, PROMPT_VERSION, RUN, api, canonical, digest, load, now, save, safe_failure
from contract import SCHEMA, CHECK_SCHEMA, packet, facts_hash

def records():
    return {r['warehouse_id']:r for r in load(RUN/'prepared-with-maps.json')['records']}

def job_records(name):
    path=RUN/name/'records.json'
    if path.exists():
        rows=load(path); version=load(RUN/name/'state.json')['prompt_version']
        for r in rows: r.setdefault('prompt_version',version)
        return {r['warehouse_id']:r for r in rows}
    # Compatibility for the initial pilot prepared before frozen per-job records.
    source=records(); return {wid:source[wid] for wid in load(RUN/name/'state.json')['warehouse_ids']}

def build(name, ids=None, retry=None, checker=False):
    directory=RUN/name
    state_path=directory/'state.json'
    if state_path.exists():
        raise RuntimeError('This job name already exists; inspect its state rather than rebuilding it')
    source=job_records(retry) if retry else records()
    selected=[r for r in source.values() if not r['skip_reasons'] and (ids is None or r['warehouse_id'] in ids)]
    if ids is not None and len(selected)!=len(ids):
        raise RuntimeError('Selection contains missing, duplicate or ineligible IDs')
    prompt=(HERE/('verifier.md' if checker else 'writer.md')).read_text()
    outputs=load(RUN/retry/'outputs.json') if checker else None
    retry_feedback=load(RUN/retry/'validation.json') if retry and not checker else None
    requests=[]; context_hashes={}; frozen=[]
    for r in selected:
        wid=r['warehouse_id']
        r=json.loads(json.dumps(r))
        r['prompt_version']=PROMPT_VERSION if not checker else r.get('prompt_version',PROMPT_VERSION)
        if retry and not checker:
            if load(RUN/retry/'state.json').get('retry_of'): raise RuntimeError('Only one content retry is allowed')
            replacement=next((k for k in r['lead_facts'][1:] if r['facts'][k]['category']!=r['opening_pattern']),None)
            if replacement:
                r['lead_facts']=[replacement]+[k for k in r['lead_facts'] if k!=replacement]
                r['opening_pattern']=r['facts'][replacement]['category']
            issues=retry_feedback.get('records',{}).get(str(wid),{}).get('issues',[])
            if any(x['rule'] in ('cluster_location','shared_phrases','uniqueness') for x in issues):
                cache=load(RUN/'maps.json')['pins'].get(digest(r['public_pin'])[:20],[])
                choices=[f for f in cache if f['value']!='10 to 20 km']
                prior=set(r.get('map_fact_keys',[])); categories=set(); chosen=[]
                for f in sorted(choices,key=lambda f:(f['key'] in prior,digest([wid,'retry',f['key']]))):
                    category=f['key'].split('_within')[0].split('_5_to')[0]
                    if category in categories: continue
                    categories.add(category); chosen.append(f)
                    if len(chosen)==2: break
                if chosen:
                    r['facts']={k:v for k,v in r['facts'].items() if not k.startswith('map_')}
                    for f in chosen: r['facts'][f['key']]={k:v for k,v in f.items() if k!='key'}
                    r['map_fact_keys']=[f['key'] for f in chosen]
        context=packet(r)
        if checker:
            item=outputs.get(str(wid),{})
            if not item.get('output') or item['output'].get('status')!='READY': continue
            context={'fact_sheet':context,'draft':{k:v for k,v in item['output'].items() if k not in ('review_flags',)}}
        elif retry_feedback:
            issues=retry_feedback.get('records',{}).get(str(wid),{}).get('issues',[])
            context['retry_feedback']=issues
            context['avoid_phrases']=retry_feedback.get('banned_phrases',[])[:80]
        frozen.append(r)
        context_hashes[str(wid)]=digest(context)
        requests.append({'custom_id':f'{name}-w{wid}-{facts_hash(r)[:12]}','method':'POST','url':'/v1/responses',
                         'body':{'model':MODEL,'instructions':prompt,'input':canonical(context),
                                 'store':False,'max_output_tokens':2500 if checker else 6000,
                                 'reasoning':{'effort':'low'},
                                 'text':{'format':{'type':'json_schema','name':'ldp_check' if checker else 'ldp_copy',
                                                   'strict':True,'schema':CHECK_SCHEMA if checker else SCHEMA}}}})
    if not requests: raise RuntimeError('No requests selected')
    directory.mkdir(parents=True,exist_ok=True,mode=0o700)
    path=directory/'input.jsonl'
    with os.fdopen(os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'w') as stream:
        for request in requests: stream.write(canonical(request)+'\n')
    state={'name':name,'model':MODEL,'prompt_version':PROMPT_VERSION,'prompt_sha256':hashlib.sha256(prompt.encode()).hexdigest(),
           'input_sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'requests':len(requests),
           'warehouse_ids':[int(x['custom_id'].split('-w')[-1].split('-')[0]) for x in requests],
           'context_hashes':context_hashes,'checker':checker,'retry_of':retry,'created_at':now(),
           'status':'prepared','file_id':None,'batch_id':None}
    save(state_path,state)
    save(directory/'records.json',frozen)
    print(json.dumps({'name':name,'requests':len(requests),'bytes':path.stat().st_size,'model':MODEL}))

def submit(name):
    with (RUN/name/'submit.lock').open('w') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        return _submit(name)

def _submit(name):
    directory=RUN/name; path=directory/'state.json'; state=load(path)
    client=api()
    if state.get('batch_id'):
        print(json.dumps({'name':name,'batch_id':state['batch_id'],'status':'already_submitted'})); return
    if state['input_sha256']!=hashlib.sha256((directory/'input.jsonl').read_bytes()).hexdigest():
        raise RuntimeError('Batch input changed after preparation')
    if state['status']=='submission_uncertain':
        matches=[b for b in client.batches.list(limit=100)
                 if (b.metadata or {}).get('ldp_input_sha256')==state['input_sha256']]
        if len(matches)!=1: raise RuntimeError('Uncertain prior submission; refusing a duplicate paid job')
        state.update({'batch_id':matches[0].id,'status':matches[0].status})
        save(path,state); return
    if not state['file_id']:
        with (directory/'input.jsonl').open('rb') as file:
            uploaded=client.files.create(file=file,purpose='batch')
        state['file_id']=uploaded.id; save(path,state)
    state['status']='submission_uncertain'; save(path,state)
    batch=client.batches.create(input_file_id=state['file_id'],endpoint='/v1/responses',completion_window='24h',
        metadata={'purpose':'wareongo_ldp_copy','prompt_version':state['prompt_version'],'run':name,
                  'ldp_input_sha256':state['input_sha256']})
    state.update({'batch_id':batch.id,'status':batch.status,'submitted_at':now()})
    save(path,state)
    print(json.dumps({'name':name,'batch_id':batch.id,'requests':state['requests'],'status':batch.status}))

def poll(name):
    directory=RUN/name; path=directory/'state.json'; state=load(path)
    if not state.get('batch_id'): raise RuntimeError('Batch has not been submitted')
    client=api(); batch=client.batches.retrieve(state['batch_id'])
    data=batch.model_dump(mode='json')
    save(directory/'provider-status.json',data)
    state.update({'status':batch.status,'last_polled_at':now(),'counts':data.get('request_counts')})
    save(path,state)
    if batch.status in ('completed','failed','expired','cancelled'):
        for key in ('output_file_id','error_file_id'):
            file_id=getattr(batch,key,None)
            filename='output.jsonl' if key=='output_file_id' else 'errors.jsonl'
            destination=directory/filename
            if file_id and not destination.exists():
                content=client.files.content(file_id).read()
                with os.fdopen(os.open(destination,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'wb') as file: file.write(content)
        expected={r['custom_id'] for r in (json.loads(line) for line in (directory/'input.jsonl').read_text().splitlines())}
        outputs={}; seen=set(); usage={'input_tokens':0,'output_tokens':0,'total_tokens':0}
        for filename in ('output.jsonl','errors.jsonl'):
            f=directory/filename
            if not f.exists(): continue
            for line in f.read_text().splitlines():
                item=json.loads(line); custom=item['custom_id']
                if custom not in expected or custom in seen: raise RuntimeError('Unknown or duplicated provider request identity')
                seen.add(custom)
                wid=custom.split('-w')[-1].split('-')[0]
                response=item.get('response') or {}; body=response.get('body') or {}
                entry={'custom_id':custom,'http_status':response.get('status_code'),
                       'response_id':body.get('id'),'model':body.get('model'),'usage':body.get('usage'),
                       'status':body.get('status'),'output':None,'error':item.get('error')}
                if response.get('status_code')==200 and body.get('status')=='completed':
                    texts=[c.get('text','') for o in body.get('output',[]) if o.get('type')=='message'
                           for c in o.get('content',[]) if c.get('type')=='output_text']
                    try: entry['output']=json.loads(''.join(texts))
                    except (ValueError,TypeError): entry['error']={'code':'invalid_or_empty_json'}
                else:
                    entry['error']=entry['error'] or body.get('error') or {'code':'incomplete_response'}
                for key in usage: usage[key]+=(body.get('usage') or {}).get(key,0)
                outputs[wid]=entry
        for custom in expected-seen:
            wid=custom.split('-w')[-1].split('-')[0]
            outputs[wid]={'custom_id':custom,'output':None,'error':{'code':'missing_provider_result'}}
        save(directory/'outputs.json',outputs)
        save(directory/'usage.json',usage)
    print(json.dumps({'name':name,'batch_id':batch.id,'status':batch.status,'counts':data.get('request_counts'),
                      'errors':data.get('errors')}))

if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('action',choices=['build','submit','poll'])
    p.add_argument('name'); p.add_argument('--ids'); p.add_argument('--retry-of'); p.add_argument('--checker',action='store_true')
    args=p.parse_args()
    if not __import__('re').fullmatch(r'[a-z0-9-]+',args.name): p.error('Use a simple run name')
    try:
        if args.action=='build': build(args.name,[int(x) for x in args.ids.split(',')] if args.ids else None,args.retry_of,args.checker)
        elif args.action=='submit': submit(args.name)
        else: poll(args.name)
    except Exception as error:
        print(json.dumps(safe_failure(error))); raise SystemExit(1)
