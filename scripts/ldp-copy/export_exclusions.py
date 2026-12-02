"""Export the exact warehouses excluded from the submitted 1,399-record batch."""
import argparse
import csv
import os
from collections import Counter
from pathlib import Path
from common import RUN, load, save, now


def describe(record):
    descriptions=[]
    for code in record['skip_reasons']:
        if code=='tier_c':
            threshold=5 if record['bts'] else 7
            descriptions.append(f'Tier C: {record["fact_count"]} usable facts after SOP cleaning; at least {threshold} required'+(' for BTS land' if record['bts'] else ''))
        elif code=='missing_type_city_or_state':
            missing=', '.join(k for k in ('type','city','state') if k not in record['facts'])
            descriptions.append(f'Missing or unrecognised property identity: {missing}')
        elif code=='insufficient_rare_faq_facts':
            descriptions.append(f'Only {len(record["faq_topics"])} qualifying distinctive FAQ facts; {record["expected_faq_count"]} required for this tier')
        elif code=='sale_listing_outside_rental_scope': descriptions.append('Sale listing; this PRD and prompt cover rental listings')
        elif code=='existing_copy_preserved': descriptions.append('Existing ldp_copy retained without overwriting it')
        elif code=='opening_lead_collision': descriptions.append('No unique opening pattern and lead fact available within the area')
        else: descriptions.append(code.replace('_',' '))
    return '; '.join(descriptions)


def export(writer='catalog-v2-01',destination=None):
    prepared=load(RUN/'prepared-with-maps.json')
    selected=set(load(RUN/writer/'state.json')['warehouse_ids'])
    records=prepared['records']; all_ids={r['warehouse_id'] for r in records}
    if not selected<=all_ids: raise ValueError('Submitted batch has IDs outside this snapshot')
    excluded=sorted((r for r in records if r['warehouse_id'] not in selected),key=lambda r:r['warehouse_id'])
    if any(not r['skip_reasons'] for r in excluded): raise ValueError('An excluded warehouse has no recorded reason')
    path=Path(destination) if destination else RUN.parent/'warehouses-excluded-from-ai-batch-2026-12-02.csv'
    columns=['WHID','visible_on_website','warehouse_type','city','state','tier','clean_fact_count',
             'qualifying_faq_facts','required_faq_count','reason_codes','reason','withheld_source_fields']
    with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600),'w',newline='',encoding='utf-8-sig') as stream:
        writer_csv=csv.DictWriter(stream,fieldnames=columns); writer_csv.writeheader()
        for r in excluded:
            facts=r['facts']
            writer_csv.writerow({'WHID':r['warehouse_id'],'visible_on_website':r['visible'],
                'warehouse_type':facts.get('type',{}).get('value',''),'city':facts.get('city',{}).get('value',''),
                'state':facts.get('state',{}).get('value',''),'tier':r['tier'],'clean_fact_count':r['fact_count'],
                'qualifying_faq_facts':len(r['faq_topics']),'required_faq_count':r['expected_faq_count'],
                'reason_codes':'; '.join(r['skip_reasons']),'reason':describe(r),
                'withheld_source_fields':'; '.join(sorted(r['excluded']))})
    with path.open(encoding='utf-8-sig',newline='') as stream: rows=list(csv.DictReader(stream))
    ids={int(r['WHID']) for r in rows}
    assert len(rows)==len(ids)==len(all_ids-selected) and ids==all_ids-selected
    assert all(r['reason'] for r in rows)
    result={'exported_at':now(),'path':str(path),'rows':len(rows),'submitted':len(selected),'total':len(all_ids),
            'visible_excluded':sum(r['visible'] for r in excluded),
            'reason_counts':dict(Counter(code for r in excluded for code in r['skip_reasons'])),
            'scope':'Only records excluded before generation; later quality failures within the submitted batch are not included.',
            'verified_unique_and_disjoint':True}
    save(RUN/'exclusion-csv-summary.json',result); print(result)


if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('--writer',default='catalog-v2-01'); p.add_argument('--destination')
    args=p.parse_args(); export(args.writer,args.destination)
