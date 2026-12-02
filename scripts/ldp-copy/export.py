"""Export only permitted source columns; exact pins and contact columns are never selected."""
import json
from urllib.request import urlopen
from common import RUN, db, now, save, safe_failure

WAREHOUSE_FIELDS = [
    'id', 'visibility', 'warehouseType', 'city', 'state', 'micromarket', 'suitableFor',
    'totalSpaceSqft', 'ratePerSqft', 'numberOfDocks', 'clearHeightFt', 'centreHeight',
    'plinthHeightFt', 'dockApronLengthFt', 'gateSizeFt', 'flooringType', 'floorStrengthPerSqm',
    'washroom_count', 'availability', 'status', 'handoverDate', 'handoverType',
    'handoverLeadValue', 'handoverLeadUnit', 'land_parcel_size', 'setbackArea',
    'builtup_area', 'carpet_area', 'canopyType', 'dockDimension', 'dockPlatformType',
    'otherDockingSpecs', 'ventilationType', 'lightingDetails', 'insulationPresent',
    'insulationType', 'wallAndSecurityRoom', 'otherSpecifications', 'compliances',
    'listing_type', 'status_updated_at', 'ldp_copy',
]
DATA_FIELDS = ['landType', 'approachRoadWidth', 'dimensions', 'parkingDockingSpace',
               'pollutionZone', 'powerKva', 'fireNocAvailable', 'fireSafetyMeasures']


def fetch_sources(conn, ids=None):
    fields = ','.join(f'w."{name}"' for name in WAREHOUSE_FIELDS)
    data = ','.join(f'd."{name}"' for name in DATA_FIELDS)
    return conn.execute(f'''SELECT {fields}, {data}, w.ldp_copy IS NULL AS copy_is_sql_null,
        round(d.latitude::numeric,2)::float8 AS public_lat,
        round(d.longitude::numeric,2)::float8 AS public_lng
        FROM public."Warehouse" w LEFT JOIN public."WarehouseData" d ON d."warehouseId"=w.id
        WHERE (%s::int[] IS NULL OR w.id=ANY(%s::int[])) ORDER BY w.id''', (ids, ids)).fetchall()


if __name__ == '__main__':
    try:
        target = RUN/'sources.json'
        if target.exists():
            raise RuntimeError('A frozen source export already exists; do not overwrite a run')
        with db() as conn:
            conn.execute("SET LOCAL statement_timeout='30s'")
            rows = fetch_sources(conn)
            map_places = conn.execute('''SELECT tags->>'place' AS place, count(*)::int AS count
                FROM public.osm_poi WHERE category='city_centre' GROUP BY tags->>'place'
                ORDER BY count(*) DESC''').fetchall()
            conn.rollback()
        with urlopen('https://wareongo-website-backend.onrender.com/micromarkets', timeout=30) as response:
            markets = json.load(response)
        save(target, {'captured_at': now(), 'records': rows, 'map_place_types': map_places})
        save(RUN/'public-micromarkets.json', markets)
        print(json.dumps({'exported': len(rows), 'visible': sum(r['visibility'] is True for r in rows),
                          'public_micromarket_keys': list(markets) if isinstance(markets,dict) else 'array',
                          'map_place_types': map_places, 'private_columns_selected': False}))
    except Exception as error:
        print(json.dumps(safe_failure(error)))
        raise SystemExit(1)
