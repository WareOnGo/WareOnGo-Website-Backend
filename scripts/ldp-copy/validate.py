"""Fail-closed copy gates; no network or database writes in this module."""
import argparse
import collections
import json
import re
from decimal import Decimal
from pathlib import Path

import jsonschema

from common import RUN, PROMPT_VERSION, load, now, save, digest, canonical
from contract import SCHEMA, CHECK_SCHEMA, public_fields, requirements, facts_hash, packet
from batch import job_records

PRIVATE = re.compile(r'\d{6,}|@|www|https?://|\b(?:call|contact|whatsapp|phone|mobile|caretaker|broker|tenant|landlord|pincode|postcode|postal code|coordinates|latitude|longitude)\b|\b(?:plot|survey|door|building|house)\s*(?:no\.?|number|#)|\b(?:pvt|ltd|limited|corporation)\b', re.I)
BANNED = re.compile(r'\b(?:deposit|lock[ -]?in|escalation|best|premium|prime|ideal|guaranteed|world[ -]class|seamless|strategically located|boasts|nestled|perfect for|state[ -]of[ -]the[ -]art|micromarket)\b|[—―]|--|looking for a warehouse|whether you are|as listed above|see the spec table', re.I)
ABSENCE = re.compile(r'\b(?:no|none|without|missing|unavailable|not available|not provided|not recorded)\b', re.I)
BTS_BUILDING = re.compile(r'\b(?:docks?|height|plinth|floor(?:ing)?|gate|fire safety|fire NOC|washrooms?|ventilation|insulation|lighting|built[ -]up|carpet|canopy|shutter|PEB|RCC)\b', re.I)
NUMBERS = re.compile(r'(?<![\w.])\d+(?:,\d{3})*(?:\.\d+)?|(?<=×)\d+(?:\.\d+)?|(?<=x)\d+(?:\.\d+)?', re.I)
NUMBER_WORDS = {'one':1,'two':2,'three':3,'four':4,'five':5,'six':6,'seven':7,'eight':8,'nine':9,'ten':10,
                'eleven':11,'twelve':12,'thirteen':13,'fourteen':14,'fifteen':15,'sixteen':16,'twenty':20,'half':0.5}
SPEC_TERMS = {
    r'\bkva\b': {'power'}, r'\bhp\b': {'power'}, r'\blux\b': {'lighting'},
    r'\bclear height\b': {'clear_height'}, r'\bcentre height\b': {'centre_height'},
    r'\bplinth\b': {'plinth'}, r'\b(?:VDF|FM\s?2|trimix|epoxy)\b': {'flooring'},
    r'\b(?:tonnes?|tons?|floor load|floor strength)\b': {'floor_strength'},
    r'\b(?:washrooms?|toilets?)\b': {'washrooms'}, r'\b(?:office|mezzanine|staff quarters)\b': {'extras'},
    r'\b(?:turbo|ridge|louvres|ventilation)\b': {'ventilation'},
    r'\b(?:insulation|PUF|puff|glass wool)\b': {'insulation'},
    r'\b(?:security room|security cabin|CCTV|boundary wall|compound wall)\b': {'security','extras'},
    r'\b(?:pollution|red zone|green zone|orange zone|white zone)\b': {'pollution_zone'},
    r'\b(?:land classification|CLU|agricultural)\b': {'land_type'},
    r'\bhandover\b': {'handover_months'}, r'\bfire NOC\b': {'fire_noc'},
    r'\b(?:dock levellers?|dock levelers?|ramps?|loading bays?)\b': {'docking_extras'},
    r'\b(?:parking|truck capacity)\b': {'parking','extras'},
}


def words(text):
    return re.findall(r'\S+', text or '')


def numeric_values(value):
    if isinstance(value, dict):
        return set().union(*(numeric_values(v) for v in value.values())) if value else set()
    if isinstance(value, list):
        return set().union(*(numeric_values(v) for v in value)) if value else set()
    text=str(value)
    result={Decimal(x.replace(',','')) for x in NUMBERS.findall(text)}
    # Keep this small and literal; no arithmetic, ranges expanded or unit conversion.
    for token in re.findall(r'\b[a-z]+\b',text.lower()):
        if token in NUMBER_WORDS: result.add(Decimal(str(NUMBER_WORDS[token])))
    return result


def invalid_map_distances(text):
    # 'Between 5 and 10 km' is the same approved band as '5 to 10 km'.
    normalized=re.sub(r'\bbetween\s+5\s+and\s+10\s*(?:km|kilometres?|kilometers?)',
                      '5 to 10 km',text,flags=re.I)
    distances=re.findall(r'(?:\d+(?:\.\d+)?\s*(?:to|–|-)\s*)?\d+(?:\.\d+)?\s*km',normalized,re.I)
    return [d for d in distances if not re.fullmatch(r'(?:5|5\s*(?:to|–|-)\s*10)\s*km',d,re.I)]


def local_issues(record, output):
    issues=[]
    def fail(rule, detail):
        if len(issues)<45: issues.append({'rule':rule,'detail':detail})
    try: jsonschema.validate(output,SCHEMA)
    except jsonschema.ValidationError:
        return [{'rule':'schema','detail':'Output does not satisfy the complete strict JSON schema.'}]
    if output['status']!='READY':
        return [{'rule':'insufficient_evidence','detail':'The writer could not produce adequate supported copy. '+ ' '.join(output['review_flags'])}]
    if output['review_flags']: fail('review_flags','Resolve the writer review flags before storing copy.')
    req=requirements(record); fields=public_fields(output); facts=record['facts']
    for field in ('about','location','meta'):
        if not fields[field].strip(): fail('empty',f'{field} is required.')
    for field in ('about','location'):
        n=len(words(fields[field])); low,high=req[field]
        if not low<=n<=high: fail('length',f'{field}: {n} words; required {low}–{high}.')
    narrative=' '.join(fields[k] for k in ('about','location','fit'))
    n=len(words(narrative)); low,high=req['narrative']
    if not low<=n<=high: fail('length',f'Narrative: {n} words; required {low}–{high}, excluding FAQs/meta.')
    n=len(fields['meta']); low,high=req['meta_characters']
    if not low<=n<=high: fail('meta_length',f'Meta: {n} characters; required {low}–{high}.')
    if bool(fields['fit'].strip()) != req['allow_fit']: fail('fit','Fit must be present only for tier A with suitability tags.')
    if len(output['faqs'])!=req['faq_count']: fail('faq_count',f'Requires exactly {req["faq_count"]} FAQs.')
    if any(not f.get('q','').strip() or not f.get('a','').strip() for f in output['faqs']): fail('empty','Empty FAQ question or answer.')
    for name,value in fields.items():
        if PRIVATE.search(value): fail('privacy',f'{name} contains a forbidden contact/address/private token.')
        match=BANNED.search(value)
        if match: fail('banned',f'{name}: forbidden phrase {match[0]!r}.')
        if ABSENCE.search(value): fail('absence',f'{name} makes an absence claim; omit unknown facilities.')
        if re.search(r'<[^>]*>|https?://|\*\*|^\s*#',value): fail('format',f'{name} must be plain prose.')
        if record['bts'] and BTS_BUILDING.search(value): fail('bts',f'{name} mentions a building feature on land-only BTS.')
        if re.search(r'\b(?:by road|from the gate|nearest|minutes? away|drive time)\b',value,re.I): fail('map_privacy',f'{name} implies a precise route or travel time.')
    coverage={k:set() for k in fields}; citations=collections.defaultdict(set)
    lead_order={}; map_words=0; map_claims=0
    for claim in output['claims']:
        target,quote,ids=claim['target'],claim['text'],claim['fact_ids']
        if target not in fields or not quote or quote not in fields.get(target,''):
            fail('trace','Every claim must quote an exact substring of its target.'); continue
        start=fields[target].find(quote); coverage[target].update(range(start,start+len(quote)))
        if not ids or any(k not in facts for k in ids):
            fail('trace',f'{target}: missing or unknown supporting fact ID.'); continue
        citations[target].update(ids)
        if target=='about':
            for k in ids: lead_order[k]=min(start,lead_order.get(k,start))
        allowed=numeric_values([{'value':facts[k]['value'],'range':facts[k].get('reference_range',{})} for k in ids])
        if 'area_options' in ids: allowed.add(Decimal(len(facts['area_options']['value'])))
        extra=numeric_values(quote)-allowed
        if extra: fail('number_trace',f'{target}: unsupported numbers {sorted(map(str,extra))} in {quote!r}. Cite the actual facts; never compute new numbers.')
        for pattern,keys in SPEC_TERMS.items():
            if re.search(pattern,quote,re.I) and not keys.intersection(ids): fail('spec_trace',f'{target}: specification {re.search(pattern,quote,re.I)[0]!r} lacks its source fact.')
        map_ids=[k for k in ids if k.startswith('map_')]
        if map_ids:
            if not any(not k.startswith('map_') for k in ids): fail('map_sentence',f'{target}: a map sentence must also state a listing fact.')
            if target in ('about','location','fit'):
                map_words+=len(words(quote)); map_claims+=1
            if invalid_map_distances(quote): fail('map_band',f'{target}: only supplied broad distance bands are allowed.')
    for field,value in fields.items():
        uncovered=[i for i,c in enumerate(value) if not c.isspace() and i not in coverage[field]]
        if uncovered: fail('trace_coverage',f'{field}: {len(uncovered)} characters are not covered by exact evidence claims.')
    if map_words>len(words(narrative))/3: fail('map_fraction','Map-bearing sentences exceed one third of narrative words.')
    if record['tier']=='B' and map_claims>2: fail('map_fraction','Tier B permits at most two map-bearing sentences.')
    for i,topic in enumerate(record['faq_topics']):
        if topic['fact_id'] not in citations[f'faqs.{i}.a']: fail('faq_topic',f'FAQ {i+1} must answer the assigned fact {topic["fact_id"]}.')
    leads=record['lead_facts']
    if any(k not in lead_order for k in leads): fail('lead','About must introduce every supplied lead fact.')
    elif [lead_order[k] for k in leads] != sorted(lead_order[k] for k in leads): fail('lead','Introduce lead facts in the supplied order.')
    if leads and lead_order.get(leads[0],999)>0: fail('lead','The opening sentence must include the first lead fact.')
    return issues


def tokens(text):
    # 10,000 is one numeric word, not a shared "000" fragment across every area.
    normalized=re.sub(r'(?<=\d),(?=\d{3}\b)','',text.casefold())
    return re.findall(r'\d+(?:\.\d+)?|\b[^\W\d]\w*\b',normalized)


def shingles(text,n):
    t=tokens(text)
    return {tuple(t[i:i+n]) for i in range(len(t)-n+1)}


def full_text(output):
    return ' '.join(public_fields(output).values())

def field_shingles(output,n):
    # A sentence does not continue from meta into a FAQ or from an answer into
    # the next question. Compare all fields without inventing boundary phrases.
    return set().union(*(shingles(value,n) for value in public_fields(output).values()))


class Catalog:
    """Exact inverted shingle index: compares each candidate to all accepted pages."""
    def __init__(self):
        self.pages={}; self.index=collections.defaultdict(set); self.phrases=collections.defaultdict(set)

    def assess(self,record,output):
        wid=record['warehouse_id']; five=field_shingles(output,5); eight=field_shingles(output,8)
        location=shingles(output.get('location') or '',5)
        counts=collections.Counter(other for s in five for other in self.index[s] if other!=wid)
        issues=[]; maximum=0; closest=None; avoid=set()
        signature=(record.get('opening_pattern'),record.get('lead_facts',[None])[0],
                   canonical(record['facts'].get(record.get('lead_facts',[None])[0],{}).get('value')))
        for other,page in self.pages.items():
            if other!=wid and page['market']==record['market_key'] and page['opening']==signature:
                issues.append({'rule':'opening_collision','detail':f'The opening pattern and lead fact duplicate listing {other} in the same area. Choose another supplied lead fact.'})
        for other,intersection in counts.items():
            page=self.pages[other]; union=len(five)+len(page['five'])-intersection
            score=intersection/union if union else 0
            if score>maximum: maximum=score; closest=other
            limit=.20 if record['market_key']==page['market'] else .25
            if score>=limit:
                issues.append({'rule':'uniqueness','detail':f'5-word Jaccard {score:.3f} with listing {other}; must be below {limit}. Rewrite the opening and phrasing.'})
                avoid.update(eight.intersection(page['eight']))
        for phrase in eight:
            others=self.phrases[phrase]-{wid}
            if len(others)>=20:
                avoid.add(phrase)
            cluster=record.get('cluster_id')
            if cluster and any(self.pages[o]['cluster']==cluster for o in others):
                avoid.add(phrase)
        if avoid:
            issues.append({'rule':'shared_phrases','detail':'Rewrite these shared eight-word phrases (same cluster allows none; global maximum is 20 pages): '+ '; '.join(' '.join(s) for s in sorted(avoid)[:25])})
        for other,page in self.pages.items():
            if other==wid or not record.get('cluster_id') or record['cluster_id']!=page['cluster']: continue
            union=location | page['location']; score=len(location & page['location'])/len(union) if union else 0
            if score>=.15: issues.append({'rule':'cluster_location','detail':f'Location Jaccard {score:.3f} with listing {other}; must be below 0.15. Change map wording and listing-fact pairing.'})
        return issues[:30], {'max_jaccard':maximum,'closest_warehouse_id':closest}, [' '.join(x) for x in sorted(avoid)]

    def add(self,record,output):
        wid=record['warehouse_id']; five=field_shingles(output,5); eight=field_shingles(output,8)
        self.pages[wid]={'five':five,'eight':eight,'location':shingles(output.get('location') or '',5),
                         'market':record['market_key'],'cluster':record.get('cluster_id'),
                         'opening':(record.get('opening_pattern'),record.get('lead_facts',[None])[0],
                                    canonical(record['facts'].get(record.get('lead_facts',[None])[0],{}).get('value')))}
        for s in five: self.index[s].add(wid)
        for s in eight: self.phrases[s].add(wid)


def validate_runs(names, checker_names=(), baseline=None, destination=None, require_checker=False):
    records={}; candidates={}; checks={}; origins={}; writer_states={}; checker_states={}
    for name in names:
        state=load(RUN/name/'state.json')
        if state['checker']: raise ValueError('Writer run expected')
        writer_states[name]=state
        frozen=job_records(name)
        for wid,item in load(RUN/name/'outputs.json').items():
            candidates[wid]=item; origins[wid]=name; records[int(wid)]=frozen[int(wid)]
    for name in checker_names:
        state=load(RUN/name/'state.json')
        if not state['checker']: raise ValueError('Checker run expected')
        checker_states[state['retry_of']]=state
        for wid,item in load(RUN/name/'outputs.json').items(): checks[(state['retry_of'],wid)]=item
    catalog=Catalog(); accepted={}; report={}; banned=set()
    if baseline:
        for wid,item in load(Path(baseline))['accepted'].items():
            r=job_records(item['origin'])[int(wid)]
            catalog.add(r,item['output']); accepted[wid]=item
    for wid in sorted(candidates,key=lambda k:(-records[int(k)]['fact_count'],int(k))):
        record=records[int(wid)]; item=candidates[wid]; output=item.get('output'); origin=origins[wid]
        issues=local_issues(record,output) if output else [{'rule':'provider','detail':'Missing, incomplete or failed provider output.'}]
        expected=f'{origin}-w{wid}-{facts_hash(record)[:12]}'
        if item.get('custom_id')!=expected: issues.append({'rule':'identity','detail':'Provider output does not match the frozen warehouse fact sheet.'})
        check=checks.get((origin,wid),{}).get('output')
        if check is not None:
            context={'fact_sheet':packet(record),'draft':{k:v for k,v in output.items() if k!='review_flags'}}
            if digest(context)!=checker_states[origin]['context_hashes'].get(wid):
                issues.append({'rule':'verifier_identity','detail':'Verifier did not review this exact draft and fact sheet.'})
            try: jsonschema.validate(check,CHECK_SCHEMA)
            except jsonschema.ValidationError: issues.append({'rule':'verifier','detail':'Verifier returned an invalid result.'})
            else:
                if not check['supported'] or check['issues']:
                    issues.extend({'rule':'factual_review','detail':f'{x["target"]}: {x["issue"]}'} for x in check['issues'])
                    if not check['issues']: issues.append({'rule':'factual_review','detail':'Independent verifier rejected the draft.'})
        elif require_checker: issues.append({'rule':'verifier_pending','detail':'Independent factual verification has not passed.'})
        score={}
        if not issues:
            similarity,score,avoid=catalog.assess(record,output); issues.extend(similarity); banned.update(avoid)
        if not issues:
            catalog.add(record,output)
            accepted[wid]={'output':output,'origin':origin,'facts_hash':facts_hash(record),'verified':bool(check)}
        report[wid]={'accepted':not issues,'issues':issues,'origin':origin,**score}
    summary={'prompt_version':PROMPT_VERSION,'checked_at':now(),'require_checker':require_checker,
             'processed':len(candidates),'accepted_in_run':sum(not r['issues'] for r in report.values()),
             'accepted_total':len(accepted),'failed':sum(bool(r['issues']) for r in report.values()),
             'failure_rules':dict(collections.Counter(x['rule'] for r in report.values() for x in r['issues'])),
             'records':report,'accepted':accepted,'banned_phrases':sorted(banned)}
    target=Path(destination) if destination else RUN/names[-1]/'validation.json'; save(target,summary)
    print(json.dumps({k:v for k,v in summary.items() if k not in ('records','accepted','banned_phrases')}))
    return summary


if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('runs',nargs='+'); p.add_argument('--checkers',nargs='*',default=[])
    p.add_argument('--baseline'); p.add_argument('--destination'); p.add_argument('--require-checker',action='store_true')
    args=p.parse_args(); validate_runs(args.runs,args.checkers,args.baseline,args.destination,args.require_checker)
