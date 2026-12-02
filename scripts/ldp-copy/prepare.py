"""Assign tiers, derive comparisons and choose rare lead/FAQ facts before generation."""
import collections
import json
import math
import re
import statistics
from common import RUN, canonical, digest, load, now, save
from cleaning import clean_record

FAQ_BANK = {
 'area_options':'What size options are recorded?', 'rate':'What is the asking rent?',
 'floor_rates':'How do the recorded floor rents differ?', 'clear_height':'What is the clear height?',
 'centre_height':'What is the centre height?', 'docks':'How many docks are recorded?',
 'dock_apron':'How long is the dock apron?', 'gate':'How wide is the gate?',
 'approach_road':'What approach-road width is recorded?', 'plinth':'What is the plinth height?',
 'flooring':'What flooring is recorded?', 'floor_strength':'What floor load rating is recorded?',
 'power':'What power capacity is recorded?', 'land_type':'What land classification is recorded?',
 'pollution_zone':'What pollution zone is recorded?', 'land_parcel':'How large is the land parcel?',
 'plot_dimensions':'What plot dimensions are recorded?', 'setbacks':'What setbacks are recorded?',
 'builtup':'What built-up area is recorded?', 'carpet':'What carpet area is recorded?',
 'parking':'What parking space is recorded?', 'extras':'What additional space is included?',
 'security':'What boundary or security features are recorded?', 'ventilation':'What ventilation is recorded?',
 'lighting':'What lighting is recorded?', 'dock_dimensions':'What are the dock opening dimensions?',
 'dock_platform':'What dock platform type is recorded?', 'canopy':'What canopy type is recorded?',
 'docking_extras':'What additional docking equipment is recorded?', 'insulation':'What insulation is recorded?',
 'washrooms':'What washroom count is recorded?', 'handover_months':'What handover lead time is recorded?',
}
EXCLUDED_RANK = {'type','city','state','locality','suitable_for','other_live_listings','rate_position','size_position'}


def slug(value):
    return re.sub(r'[^a-z0-9]+','-',value.lower()).strip('-')


def source_hash(row):
    return digest({k:v for k,v in row.items() if k not in ('ldp_copy','copy_is_sql_null','status_updated_at','row_version')})


def prepare():
    source = load(RUN/'sources.json')
    market_response = load(RUN/'public-micromarkets.json')
    markets = market_response.get('data',market_response)
    market_names={m['name'] for m in markets}
    by_slug={m['slug']:m for m in markets}
    records=[]
    for row in source['records']:
        record=clean_record(row,market_names)
        record.update({'warehouse_id':row['id'],'visible':row['visibility'] is True,
                       'source_hash':source_hash(row),'original_copy_hash':digest(row.get('ldp_copy')),
                       'public_pin':[row.get('public_lat'),row.get('public_lng')]})
        if 'area_options' in record['facts']:
            record['facts']['size_option_count']={'value':len(record['facts']['area_options']['value']),
                'label':'number of separately recorded size options; not divisibility',
                'category':'derived','source_field':'totalSpaceSqft','counts_for_tier':False}
        local=record['facts'].get('locality',{}).get('value')
        city=record['facts'].get('city',{}).get('value','')
        record['market_key']=slug(local or city)
        market=by_slug.get(slug(local)) if local else None
        if market and not record['bts']:
            facts=record['facts']
            rate=facts.get('rate',{}).get('numeric')
            if rate and market.get('rent'):
                minimum,maximum=market['rent']['min'],market['rent']['max']
                value='below' if rate<minimum else 'above' if rate>maximum else 'inside'
                facts['rate_position']={'value':value,'label':'asking rent position against the public area rent range',
                    'reference_range':{'min':minimum,'max':maximum,'unit':'₹ per sq ft'},
                    'source_field':'GET /micromarkets','category':'price','counts_for_tier':True}
            size=facts.get('area_options',{}).get('numeric')
            if size and market.get('size'):
                minimum,maximum=market['size']['min'],market['size']['max']
                # Only an actual extremum is a distinction. Do not assert a statistical norm.
                if size<=minimum or size>=maximum:
                    facts['size_position']={'value':'among the smallest' if size<=minimum else 'among the largest',
                        'label':'size position among live listings in the same public area',
                        'source_field':'GET /micromarkets','category':'size','counts_for_tier':True}
            n=market['listings']-(1 if row['id'] in market.get('listingIds',[]) else 0)
            if n>0:
                facts['other_live_listings']={'value':n,'label':'other publicly shown listings in this area',
                    'source_field':'GET /micromarkets','category':'location','counts_for_tier':True}
            record['fact_count']=sum(f['counts_for_tier'] for f in facts.values())
            record['tier']='A' if record['fact_count']>=12 else 'B' if record['fact_count']>=7 else 'C'
        records.append(record)

    groups=collections.defaultdict(list)
    for record in records:
        if record['visible']: groups[record['market_key']].append(record)
    used=collections.defaultdict(set)
    for r in records:
        reasons=[]
        if r['tier']=='C': reasons.append('tier_c')
        if not r['identity_ok']: reasons.append('missing_type_city_or_state')
        if r['sale']: reasons.append('sale_listing_outside_rental_scope')
        if next(w for w in source['records'] if w['id']==r['warehouse_id']).get('ldp_copy') is not None:
            reasons.append('existing_copy_preserved')
        peers=groups[r['market_key']]
        ranked=[]
        for key,fact in r['facts'].items():
            if key in EXCLUDED_RANK or not fact['counts_for_tier']: continue
            values=[p['facts'][key] for p in peers if key in p['facts']]
            counts=collections.Counter(canonical(f['value']).lower() for f in values)
            frequency=counts.get(canonical(fact['value']).lower(),0)
            numeric=[f['numeric'] for f in values if isinstance(f.get('numeric'),(int,float))]
            median=statistics.median(numeric) if numeric else None
            nonmodal=frequency<=1 or frequency<max(counts.values(),default=0)
            nontypical=median is None or fact.get('numeric')!=median
            rare=bool(values) and nonmodal and nontypical
            rarity=1-(frequency/max(1,len(peers)))
            bonus=0.25 if fact['category']=='extras' else 0
            if median and isinstance(fact.get('numeric'),(int,float)):
                bonus+=min(0.4,abs(fact['numeric']-median)/max(1,median))
            ranked.append((rarity+bonus,key,rare))
        ranked.sort(key=lambda item:(-item[0],item[1]))
        lead_keys=[key for _,key,_ in ranked]
        opening=None
        for key in lead_keys:
            category=r['facts'][key]['category']
            signature=(category,key,canonical(r['facts'][key]['value']))
            if signature not in used[r['market_key']]:
                used[r['market_key']].add(signature)
                opening=category
                lead_keys=[key]+[k for k in lead_keys if k!=key]
                break
        if not opening and not reasons: reasons.append('opening_lead_collision')
        faq_count=2 if r['bts'] else 4 if r['tier']=='A' else 3
        faq_keys=[key for _,key,rare in ranked if rare and key in FAQ_BANK][:faq_count]
        if len(faq_keys)<faq_count and not reasons:
            reasons.append('insufficient_rare_faq_facts')
        r.update({'opening_pattern':opening,'lead_facts':lead_keys[:3],
                  'faq_topics':[{'fact_id':key,'question_topic':FAQ_BANK[key]} for key in faq_keys],
                  'expected_faq_count':faq_count,'skip_reasons':reasons})

    # Spatial connected components use only rounded public pins, never exact warehouse pins.
    parent=list(range(len(records)))
    def find(i):
        while parent[i]!=i:
            parent[i]=parent[parent[i]]; i=parent[i]
        return i
    cells=collections.defaultdict(list)
    for i,r in enumerate(records):
        lat,lng=r['public_pin']
        if lat is None or lng is None or not (-90<=lat<=90 and -180<=lng<=180): continue
        cell=(math.floor(lat/0.03),math.floor(lng/0.03))
        for dy in range(-1,2):
            for dx in range(-2,3):
                for j in cells[(cell[0]+dy,cell[1]+dx)]:
                    a,b=records[j]['public_pin']
                    distance=111.195*math.hypot(lat-a,(lng-b)*math.cos(math.radians((lat+a)/2)))
                    if distance<=3: parent[find(i)]=find(j)
        cells[cell].append(i)
    for i,r in enumerate(records):
        r['cluster_id']=f'cluster-{records[find(i)]["warehouse_id"]}' if all(v is not None for v in r['public_pin']) else None
    report={'captured_at':now(),'source_captured_at':source['captured_at'],
            'total':len(records),'tier_counts':dict(collections.Counter(r['tier'] for r in records)),
            'visible_tier_counts':dict(collections.Counter(r['tier'] for r in records if r['visible'])),
            'bts_tier_counts':dict(collections.Counter(r['tier'] for r in records if r['bts'])),
            'eligible':sum(not r['skip_reasons'] for r in records),
            'skip_reasons':dict(collections.Counter(reason for r in records for reason in r['skip_reasons'])),
            'cleaning_basis':'warehouse-entry-qa-sop.md v0.3 + explicit December LDP exceptions; conservative omissions authorized by user',
            'unavailable_map_categories':['village','residential','school'],
            'records':records}
    save(RUN/'prepared.json',report)
    print(json.dumps({k:v for k,v in report.items() if k!='records'},indent=2))


if __name__=='__main__': prepare()
