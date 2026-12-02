"""Read-only model/database checks; no provider generation or database mutations."""
import json
from common import RUN, MODEL, api, db, now, save, safe_failure

try:
    client = api()
    selected = client.models.retrieve(MODEL)
    report = {'captured_at': now(), 'model_available': selected.id}
    with db() as conn:
        conn.execute("SET LOCAL statement_timeout='20s'")
        report['warehouse_types'] = conn.execute('''SELECT "warehouseType", count(*)::int AS total,
            count(*) FILTER (WHERE visibility)::int AS visible FROM public."Warehouse"
            GROUP BY "warehouseType" ORDER BY count(*) DESC''').fetchall()
        report['osm_categories'] = conn.execute('''SELECT category, count(*)::int AS total
            FROM public.osm_poi GROUP BY category ORDER BY category''').fetchall()
        report['osm_highways'] = conn.execute('''SELECT count(*)::int AS total,
            count(*) FILTER (WHERE geog IS NOT NULL)::int AS with_geometry FROM public.osm_highway''').fetchone()
        report['existing_copy'] = conn.execute('''SELECT count(*)::int AS total,
            count(*) FILTER (WHERE ldp_copy IS NOT NULL)::int AS populated FROM public."Warehouse"''').fetchone()
        report['warehouse_fields'] = conn.execute('''SELECT column_name,data_type FROM information_schema.columns
            WHERE table_schema='public' AND table_name='Warehouse' AND column_name IN
            ('status_updated_at','handoverDate','handoverLeadValue','handoverLeadUnit','handoverType','suitableFor','micromarket','ldp_copy')
            ORDER BY column_name''').fetchall()
        conn.rollback()
    save(RUN/'preflight.json', report)
    print(json.dumps(report, indent=2, default=str))
except Exception as error:
    print(json.dumps(safe_failure(error)))
    raise SystemExit(1)
