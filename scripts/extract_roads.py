"""
Extracts the drivable roads of one country from Overture Maps (transportation/segment) into
gzipped NDJSON, one road segment per line, for build-roads.ts (the offline road graph).

Usage: python extract_roads.py --country MA --release 2026-12-16.0 --out MA.ndjson.gz
       python extract_roads.py --latest   (prints the newest Overture release and exits)

Any country works: its land shape comes from Overture divisions (plus a small margin, so roads just
across the border are kept). How much detail is kept depends on the country's size: every road down
to "unclassified" while the country stays under ROAD_BUDGET segments, otherwise fewer classes
(tertiary, then secondary, ...), so a download stays around 35 MB at most. --classes overrides it.

Line format: {"c": class, "k": link (0/1), "n": name, "r": ref, "o": oneway, "s": max km/h,
"x": [[connector_id, at], ...], "g": [[lon, lat], ...]}
oneway: 1 = only forward (along the geometry), -1 = only backward, 0 = both ways.
Segments closed to cars (denied in both directions) are left out.
"""
import argparse
import gzip
import json
import sys

import duckdb

S3 = "s3://overturemaps-us-west-2/release"

# Road detail levels, richest first. A country gets the first one under ROAD_BUDGET segments
# (France, 2026: 1.62 M segments down to secondary = 33 MB to download).
LEVELS = [
    ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified"],
    ["motorway", "trunk", "primary", "secondary", "tertiary"],
    ["motorway", "trunk", "primary", "secondary"],
    ["motorway", "trunk", "primary"],
    ["motorway", "trunk"],
]
ROAD_BUDGET = 1_700_000
MARGIN_DEG = 0.05  # about 5 km across the border
MAX_PARTS = 40  # biggest pieces of land (islands) searched separately


def connect():
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; INSTALL spatial; LOAD spatial; SET s3_region='us-west-2';")
    return con


def latest_release(con):
    rows = con.execute(
        f"SELECT DISTINCT regexp_extract(file, 'release/([^/]+)/', 1) r FROM glob('{S3}/*/theme=transportation/type=segment/part-00000*') ORDER BY r DESC LIMIT 1"
    ).fetchall()
    return rows[0][0]


# A restriction applies to cars when it names no mode / vehicle / time, or names a car mode.
CAR_RULE = """(
  r.when IS NULL OR (
    r.when.during IS NULL AND r.when.vehicle IS NULL AND r.when.using IS NULL AND r.when.recognized IS NULL
    AND (r.when.mode IS NULL OR list_has_any(r.when.mode, ['vehicle', 'motor_vehicle', 'car']))
  )
) AND r.between IS NULL"""


def src(release, kind):
    return f"read_parquet('{S3}/{release}/theme={kind}/*', hive_partitioning=1)"


def country_shape(con, cc, release):
    """Land shape of the country (simplified, with a margin) and the boxes of its biggest pieces."""
    con.execute(f"""
    CREATE OR REPLACE TEMP TABLE shape AS
    SELECT ST_Buffer(ST_SimplifyPreserveTopology(ST_Union_Agg(geometry), 0.01), {MARGIN_DEG}) AS g
    FROM {src(release, 'divisions/type=division_area')}
    WHERE subtype = 'country' AND class = 'land' AND country = '{cc}'
    """)
    if con.execute("SELECT g IS NULL FROM shape").fetchone()[0]:
        raise SystemExit(f"{cc}: no country shape in Overture {release}")
    # One box per big piece of land: a single box around Russia or the USA would span the world.
    boxes = con.execute(f"""
    SELECT ST_XMin(p), ST_YMin(p), ST_XMax(p), ST_YMax(p) FROM (
      SELECT unnest(ST_Dump(g)).geom AS p FROM shape
    ) ORDER BY ST_Area(p) DESC LIMIT {MAX_PARTS}
    """).fetchall()
    return boxes


def in_boxes(boxes):
    return "(" + " OR ".join(
        f"(bbox.xmin > {x0} AND bbox.xmax < {x1} AND bbox.ymin > {y0} AND bbox.ymax < {y1})" for x0, y0, x1, y1 in boxes
    ) + ")"


def pick_classes(con, cc, release, where):
    rows = con.execute(f"""
    SELECT class, count(*) FROM {src(release, 'transportation/type=segment')}
    WHERE subtype = 'road' AND class IN ({", ".join(f"'{c}'" for c in LEVELS[0])}) AND {where}
    GROUP BY class
    """).fetchall()
    counts = dict(rows)
    for level in LEVELS:
        n = sum(counts.get(c, 0) for c in level)
        if n <= ROAD_BUDGET:
            print(f"{cc}: {n} segments in the boxes down to {level[-1]}", file=sys.stderr)
            return level
    print(f"{cc}: over budget even with {LEVELS[-1]}: {counts}", file=sys.stderr)
    return LEVELS[-1]


def extract(con, cc, release, out, classes=None):
    boxes = country_shape(con, cc, release)
    where = in_boxes(boxes)
    classes = classes or pick_classes(con, cc, release, where)
    class_list = ", ".join(f"'{c}'" for c in classes)
    sql = f"""
    SELECT
      class,
      coalesce(subclass = 'link' OR list_has_any(flatten(list_transform(coalesce(road_flags, []), lambda f: f.values)), ['is_link']), false) AS link,
      names.primary AS name,
      (SELECT string_agg(DISTINCT x.ref, ';') FROM unnest(coalesce(routes, [])) t(x) WHERE x.ref IS NOT NULL AND x.between IS NULL) AS ref,
      len(list_filter(coalesce(access_restrictions, []), lambda r: r.access_type = 'denied' AND r.when.heading = 'backward' AND {CAR_RULE.replace('r.when IS NULL OR', 'false OR')})) > 0 AS no_backward,
      len(list_filter(coalesce(access_restrictions, []), lambda r: r.access_type = 'denied' AND r.when.heading = 'forward' AND {CAR_RULE.replace('r.when IS NULL OR', 'false OR')})) > 0 AS no_forward,
      len(list_filter(coalesce(access_restrictions, []), lambda r: r.access_type = 'denied' AND (r.when IS NULL OR r.when.heading IS NULL) AND {CAR_RULE})) > 0 AS closed,
      (SELECT max(CASE WHEN s.max_speed.unit = 'mph' THEN s.max_speed.value * 1.609 ELSE s.max_speed.value END)
         FROM unnest(coalesce(speed_limits, [])) t(s) WHERE s.max_speed IS NOT NULL AND s.when IS NULL AND s.between IS NULL) AS kmh,
      connectors,
      ST_AsText(geometry) AS wkt
    FROM {src(release, 'transportation/type=segment')}, shape
    WHERE subtype = 'road' AND class IN ({class_list}) AND {where}
      AND ST_Intersects(geometry, shape.g)
    """
    n = 0
    with gzip.open(out, "wt", encoding="utf-8") as f:
        cur = con.execute(sql)
        while True:
            rows = cur.fetchmany(20000)
            if not rows:
                break
            for cls, link, name, ref, no_back, no_fwd, closed, kmh, connectors, wkt in rows:
                if closed or (no_back and no_fwd) or not wkt or not wkt.startswith("LINESTRING"):
                    continue
                coords = [[round(float(a), 6), round(float(b), 6)] for a, b in (p.split() for p in wkt[wkt.index("(") + 1 : -1].split(","))]
                line = {
                    "c": cls,
                    "k": 1 if link else 0,
                    "n": name or "",
                    "r": ref or "",
                    "o": 1 if no_back else -1 if no_fwd else 0,
                    "s": round(kmh) if kmh else None,
                    "x": [[c["connector_id"], round(c["at"], 6)] for c in (connectors or [])],
                    "g": coords,
                }
                f.write(json.dumps(line, ensure_ascii=False, separators=(",", ":")) + "\n")
                n += 1
    print(f"{cc}: {n} road segments from Overture {release} -> {out}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--country")
    ap.add_argument("--release")
    ap.add_argument("--out")
    ap.add_argument("--classes", help="comma-separated road classes (default: chosen by size)")
    ap.add_argument("--latest", action="store_true")
    a = ap.parse_args()
    con = connect()
    if a.latest:
        print(latest_release(con))
        return
    extract(con, a.country.upper(), a.release or latest_release(con), a.out, a.classes.split(",") if a.classes else None)


if __name__ == "__main__":
    main()
