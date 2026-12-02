"""Banded OSM facts from rounded public pins. No exact pins or named POIs leave the DB."""
import json
from common import RUN, db, digest, load, now, save, safe_failure

CATEGORIES = ['hospital','police','fuel','fire_station','bus_station']
LABELS = {'hospital':'hospitals', 'police':'police facilities', 'fuel':'fuel stations',
          'fire_station':'fire stations', 'bus_station':'bus stations'}

def run():
    prepared=load(RUN/'prepared.json')
    records=[r for r in prepared['records'] if not r['skip_reasons']]
    pins={digest(r['public_pin'])[:20]:r['public_pin'] for r in records
          if all(v is not None for v in r['public_pin'])}
    cache=load(RUN/'maps.json') if (RUN/'maps.json').exists() else {'captured_at':now(),'pins':{}}
    pending=[(key,pin) for key,pin in pins.items() if key not in cache['pins']]
    for start in range(0,len(pending),25):
        chunk=pending[start:start+25]
        payload=json.dumps([{'key':key,'lat':pin[0],'lng':pin[1]} for key,pin in chunk])
        with db() as conn:
            conn.execute("SET LOCAL statement_timeout='30s'")
            rows=conn.execute('''WITH pins AS (
              SELECT key, ST_SetSRID(ST_MakePoint(lng,lat),4326)::geography AS pin
              FROM jsonb_to_recordset(%s::jsonb) AS x(key text,lat double precision,lng double precision)
            ) SELECT p.key, o.category,
              CASE WHEN ST_DWithin(o.geog,p.pin,5000) THEN 'within 5 km' ELSE '5 to 10 km' END AS band,
              count(*)::int AS count
              FROM pins p JOIN public.osm_poi o ON ST_DWithin(o.geog,p.pin,10000)
                AND o.category=ANY(%s::text[])
              GROUP BY p.key,o.category,band ORDER BY p.key,o.category,band''',(payload,CATEGORIES)).fetchall()
            routes=conn.execute('''WITH pins AS (
              SELECT key, ST_SetSRID(ST_MakePoint(lng,lat),4326)::geography AS pin
              FROM jsonb_to_recordset(%s::jsonb) AS x(key text,lat double precision,lng double precision)
            ) SELECT p.key, CASE WHEN rail.distance<=5000 THEN 'within 5 km'
                WHEN rail.distance<=10000 THEN '5 to 10 km' END AS rail_band,
              CASE WHEN road.distance<=5000 THEN 'within 5 km'
                WHEN road.distance<=10000 THEN '5 to 10 km' END AS road_band
              FROM pins p LEFT JOIN LATERAL (
                SELECT ST_Distance(o.geog,p.pin) AS distance FROM public.osm_poi o
                WHERE o.category='railway_station' AND ST_DWithin(o.geog,p.pin,10000)
                ORDER BY o.geog <-> p.pin LIMIT 1
              ) rail ON true LEFT JOIN LATERAL (
                SELECT ST_Distance(h.geog,p.pin) AS distance FROM public.osm_highway h
                WHERE ST_DWithin(h.geog,p.pin,10000)
                  AND (h.ref ~* '^(NH|SH)[ -]?[0-9]' OR EXISTS (
                    SELECT 1 FROM unnest(h.refs) ref WHERE ref ~* '^(NH|SH)[ -]?[0-9]'))
                ORDER BY h.geog <-> p.pin LIMIT 1
              ) road ON true''',(payload,)).fetchall()
            conn.rollback()
        for key,_ in chunk:
            facts=[]
            for row in rows:
                if row['key']==key and row['count']>0:
                    facts.append({'key':f'map_{row["category"]}_{row["band"].replace(" ","_")}',
                                  'value':{'count':row['count'],'band':row['band']},
                                  'label':f'mapped {LABELS[row["category"]]} around the broad public area',
                                  'category':'map','source_field':'OSM around rounded public pin','counts_for_tier':False})
            route=next((r for r in routes if r['key']==key),{})
            for field,label in [('rail_band','railway station distance band in the broad surrounding area'),
                                ('road_band','NH or SH distance band in the broad surrounding area')]:
                if route.get(field):
                    facts.append({'key':f'map_{field}','value':route[field],'label':label,
                                  'category':'map','source_field':'OSM around rounded public pin','counts_for_tier':False})
            cache['pins'][key]=facts
        save(RUN/'maps.json',cache)
        print(json.dumps({'public_pin_groups_done':min(start+25,len(pending)),
                          'public_pin_groups_total':len(pending)}),flush=True)
    for r in prepared['records']:
        if r['skip_reasons']: continue
        candidates=cache['pins'].get(digest(r['public_pin'])[:20],[])
        candidates=[f for f in candidates if f['value']!='10 to 20 km']
        # Give nearby pages different deterministic slices. No map fact contributes to the tier.
        ordered=sorted(candidates,key=lambda f:digest([r['warehouse_id'],f['key']]))
        selected=[]; categories=set()
        for fact in ordered:
            category=fact['key'].split('_within')[0].split('_5_to')[0]
            if category in categories: continue
            categories.add(category); selected.append(fact)
            if len(selected)==2: break
        for fact in selected:
            r['facts'][fact['key']]={k:v for k,v in fact.items() if k!='key'}
        r['map_fact_keys']=[f['key'] for f in selected]
    prepared['map_enrichment_completed_at']=now()
    save(RUN/'prepared-with-maps.json',prepared)
    print(json.dumps({'enriched_records':sum(bool(r.get('map_fact_keys')) for r in prepared['records']),
                      'unavailable_categories':prepared['unavailable_map_categories']}))

if __name__=='__main__':
    try: run()
    except Exception as e:
        print(json.dumps(safe_failure(e))); raise SystemExit(1)
