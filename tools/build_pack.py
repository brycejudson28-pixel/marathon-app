#!/usr/bin/env python3
"""Build one area's map file for the route engine.

  python3 tools/build_pack.py annapolis -76.66 38.86 -76.38 39.18

Roads come from Overture Maps (OpenStreetMap data, ODbL), heights from the AWS
terrain tiles. Output: routes/packs/<name>.bin.gz, read by routes/engine.js.
Needs: pip install pyarrow requests shapely numpy scipy pyproj pillow pyshp

A map of a place you travel to shows where you will be: build it with --out DIR, outside this public repo.
"""
import argparse, collections, gzip, io, json, math, os, re, struct, sys, urllib.parse, zipfile
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import requests
import shapefile
import shapely
from PIL import Image
from pyproj import Geod, Transformer
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

BUCKET = 'https://overturemaps-us-west-2.s3.amazonaws.com/'
TILES = 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png'
GEOD = Geod(ellps='WGS84')

# Edge class codes. routes/engine.js holds the same list.
PATH, CYCLEWAY, FOOTWAY, SIDEWALK, CROSSWALK, PEDESTRIAN, TRACK, RESIDENTIAL, \
    UNCLASSIFIED, TERTIARY, SECONDARY, PRIMARY, SERVICE = range(13)
CLASS = {'path': PATH, 'cycleway': CYCLEWAY, 'footway': FOOTWAY, 'pedestrian': PEDESTRIAN,
         'track': TRACK, 'residential': RESIDENTIAL, 'living_street': RESIDENTIAL,
         'unclassified': UNCLASSIFIED, 'tertiary': TERTIARY, 'secondary': SECONDARY,
         'primary': PRIMARY, 'service': SERVICE}
SURFACE = {'paved': 1, 'paving_stones': 1, 'metal': 1, 'gravel': 2, 'unpaved': 2, 'dirt': 3}
F_PRIVATE, F_LIMITED, F_BRIDGE, F_HAS_SIDEWALK, F_ALONG_BUSY, F_GATE, F_FAST, F_QUIET = 1, 2, 4, 8, 16, 32, 64, 128
N_SIGNAL, N_CROSSING = 1, 2
BUSY = (SECONDARY, PRIMARY)
QUIET_CARS = 750  # a day, from a state count: about one a minute at the busiest hour


# ---------- download ----------

class RangeFile(io.RawIOBase):
    """Read a public S3 object by byte range, so only the needed parts are fetched."""

    def __init__(self, key, size):
        self.key, self.size, self.pos = key, size, 0

    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos

    def seek(self, off, whence=0):
        self.pos = (0, self.pos, self.size)[whence] + off
        return self.pos

    def read(self, n=-1):
        if n < 0: n = self.size - self.pos
        if n == 0: return b''
        for _ in range(4):
            r = requests.get(BUCKET + self.key, timeout=120,
                             headers={'Range': f'bytes={self.pos}-{self.pos + n - 1}'})
            if r.status_code == 206: break
        else:
            raise IOError(f'range read failed: {r.status_code}')
        self.pos += len(r.content)
        return r.content

    def readinto(self, buf):
        data = self.read(len(buf))
        buf[:len(data)] = data
        return len(data)


def listing(prefix, delimiter=''):
    out, token = [], ''
    while True:
        url = f'{BUCKET}?list-type=2&prefix={prefix}&delimiter={delimiter}'
        if token: url += '&continuation-token=' + urllib.parse.quote(token, safe='')
        text = requests.get(url, timeout=60).text
        out.append(text)
        m = re.search('<NextContinuationToken>([^<]*)', text)
        if not m: return ''.join(out)
        token = m[1]


SEGMENTS = ('transportation', 'segment', ['subtype', 'class', 'subclass', 'names', 'road_surface', 'road_flags',
                                          'access_restrictions', 'connectors', 'geometry'])
OBJECTS = ('base', 'infrastructure', ['subtype', 'class', 'source_tags', 'geometry'])


def newest_release():
    return sorted(re.findall(r'<Prefix>release/([^</]+)/</Prefix>', listing('release/', '/')))[-1]


def files_of(release, theme, kind):
    return re.findall(r'<Key>([^<]*)</Key>.*?<Size>(\d+)', listing(f'release/{release}/theme={theme}/type={kind}/'))


def fetch(release, box, theme, kind, cols):
    """Every Overture feature of one type whose box touches the area."""
    x0, y0, x1, y1 = box
    keys = files_of(release, theme, kind)

    def scan(item):
        key, size = item[0], int(item[1])
        md = pq.ParquetFile(RangeFile(key, size)).metadata
        col = {md.schema.column(i).path: i for i in range(md.num_columns)}
        hits = []
        for g in range(md.num_row_groups):
            s = lambda c: md.row_group(g).column(col['bbox.' + c]).statistics
            if s('xmin').min < x1 and s('xmax').max > x0 and s('ymin').min < y1 and s('ymax').max > y0:
                hits.append((key, size, g))
        return hits

    def load(hit):
        key, size, g = hit
        t = pq.ParquetFile(RangeFile(key, size)).read_row_group(g, columns=cols + ['bbox'])
        f = lambda k: pc.struct_field(t['bbox'], k)
        keep = pc.and_(pc.and_(pc.less(f('xmin'), x1), pc.greater(f('xmax'), x0)),
                       pc.and_(pc.less(f('ymin'), y1), pc.greater(f('ymax'), y0)))
        return t.filter(keep).select(cols)

    with ThreadPoolExecutor(16) as ex: hits = [h for hs in ex.map(scan, keys) for h in hs]
    with ThreadPoolExecutor(4) as ex: tables = list(ex.map(load, hits))
    return pa.concat_tables(tables).to_pylist()


# ---------- roads to edges ----------

def overlap(rule, a, b):
    lo, hi = rule.get('between') or (0, 1)
    return max(0, min(b, hi) - max(a, lo))


def access(rules, a, b):
    """(closed to runners, flags) for the part a..b of a segment."""
    closed, flags, foot_ok = False, 0, False
    for r in rules or []:
        if overlap(r, a, b) < (b - a) * .5: continue
        when = r.get('when') or {}
        mode, using, known = when.get('mode'), when.get('using') or [], when.get('recognized') or []
        on_foot = not mode or 'foot' in mode
        if r['access_type'] == 'denied':
            if on_foot and not when.get('heading') and not when.get('during') and not when.get('vehicle') and not using:
                closed = True
        elif on_foot:
            if 'as_private' in known: flags |= F_PRIVATE
            elif 'as_customer' in using or 'at_destination' in using: flags |= F_LIMITED
            elif mode and 'foot' in mode: foot_ok = True
    if foot_ok: closed, flags = False, flags & ~F_PRIVATE
    return closed, flags, foot_ok


def cut(line, cum, a, b):
    """The part of a line between two distances, with interpolated ends."""
    at = lambda d: [np.interp(d, cum, line[:, 0]), np.interp(d, cum, line[:, 1])]
    inner = (cum > a + .01) & (cum < b - .01)
    return np.array([at(a), *line[inner], at(b)])


def to_edges(rows):
    edges, node_id = [], {}
    for r in rows:
        if r['subtype'] != 'road' or r['subclass'] in ('driveway', 'parking_aisle'): continue
        kind = CLASS.get(r['class'])
        if kind is None and r['class'] != 'trunk': continue
        geom = shapely.from_wkb(r['geometry'])
        if geom.geom_type != 'LineString' or not r['connectors']: continue
        line = shapely.get_coordinates(geom)
        cum = np.r_[0, np.cumsum(GEOD.inv(line[:-1, 0], line[:-1, 1], line[1:, 0], line[1:, 1])[2])]
        if cum[-1] < .05: continue
        kind = {'sidewalk': SIDEWALK, 'crosswalk': CROSSWALK, 'cycle_crossing': CROSSWALK}.get(r['subclass'], kind)
        name = ((r['names'] or {}).get('primary') or '').strip()
        stops = sorted({c['connector_id']: c['at'] for c in r['connectors']}.items(), key=lambda c: c[1])
        for (n0, a), (n1, b) in zip(stops, stops[1:]):
            if (b - a) * cum[-1] < .05: continue
            closed, flags, foot_ok = access(r['access_restrictions'], a, b)
            if closed or (kind is None and not foot_ok): continue
            marks = {v for f in r['road_flags'] or [] if overlap(f, a, b) > (b - a) * .5 for v in f['values']}
            if marks & {'is_under_construction', 'is_abandoned', 'is_indoor'}: continue
            if 'is_bridge' in marks: flags |= F_BRIDGE
            best = max(r['road_surface'] or [], key=lambda s: overlap(s, a, b), default=None)
            surface = SURFACE.get(best['value'], 0) if best and overlap(best, a, b) > 0 else 0
            u, v = node_id.setdefault(n0, len(node_id)), node_id.setdefault(n1, len(node_id))
            edges.append([u, v, PRIMARY if kind is None else kind, surface, flags, name,
                          cut(line, cum, a * cum[-1], b * cum[-1])])
    return edges


def main_component(edges):
    n = max(max(e[0], e[1]) for e in edges) + 1
    u, v = np.array([e[0] for e in edges]), np.array([e[1] for e in edges])
    label = connected_components(coo_matrix((np.ones(len(u)), (u, v)), (n, n)), directed=False)[1]
    big = np.bincount(label).argmax()
    return [e for e in edges if label[e[0]] == big]


def merge_chains(edges):
    """Join edges through nodes where nothing branches, when the road does not change."""
    at = collections.defaultdict(list)
    for i, e in enumerate(edges): at[e[0]].append(i); at[e[1]].append(i)
    alive = [True] * len(edges)
    for node, ids in list(at.items()):
        if len(ids) != 2 or ids[0] == ids[1]: continue
        i, j = ids
        a, b = edges[i], edges[j]
        if a[2:6] != b[2:6]: continue
        ga = a[6] if a[1] == node else a[6][::-1]
        gb = b[6] if b[0] == node else b[6][::-1]
        start = a[0] if a[1] == node else a[1]
        end = b[1] if b[0] == node else b[0]
        if start == end: continue
        edges[i] = [start, end, *a[2:6], np.vstack([ga, gb[1:]])]
        alive[j] = False
        at[end][at[end].index(j)] = i
        at[node] = []
    return [e for e, ok in zip(edges, alive) if ok]


def sample(line, step, kx, ky):
    p = line * [kx, ky]
    d = np.r_[0, np.cumsum(np.hypot(*np.diff(p, axis=0).T))]
    t = np.linspace(0, d[-1], max(2, int(d[-1] / step) + 1))
    return np.c_[np.interp(t, d, p[:, 0]), np.interp(t, d, p[:, 1])]


def mark_neighbours(edges, kx, ky):
    """Flag roads that have a mapped sidewalk or path beside them, and paths beside busy roads."""
    pts = [sample(e[6], 15, kx, ky) for e in edges]
    walk = [p for e, p in zip(edges, pts) if e[2] in (SIDEWALK, FOOTWAY, CYCLEWAY)]
    busy = [p for e, p in zip(edges, pts) if e[2] in BUSY]
    if walk:
        tree = cKDTree(np.vstack(walk))
        for e, p in zip(edges, pts):
            if RESIDENTIAL <= e[2] <= PRIMARY and (tree.query(p)[0] < 20).mean() > .7: e[4] |= F_HAS_SIDEWALK
    if busy:
        tree = cKDTree(np.vstack(busy))
        for e, p in zip(edges, pts):
            if e[2] in (SIDEWALK, FOOTWAY, CYCLEWAY, PATH) and (tree.query(p)[0] < 20).mean() > .7: e[4] |= F_ALONG_BUSY


def mark_objects(edges, nodes, objects, kx, ky):
    """Node flags for traffic lights and marked crossings; an edge flag for gates standing on it."""
    spots = collections.defaultdict(list)
    for o in objects:
        if o['class'] not in ('traffic_signals', 'crossing', 'gate'): continue
        geom, tags = shapely.from_wkb(o['geometry']), dict(o['source_tags'] or [])
        if geom.geom_type != 'Point': continue
        kind = o['class']
        if kind == 'crossing':
            if tags.get('crossing') == 'traffic_signals' or tags.get('crossing:signals') == 'yes': kind = 'traffic_signals'
            elif tags.get('crossing') in ('unmarked', 'no') or tags.get('crossing:markings') == 'no': continue
        if kind == 'gate' and tags.get('foot') in ('yes', 'designated', 'permissive'): continue
        spots[kind].append((geom.x * kx, geom.y * ky))
    flags = np.zeros(len(nodes), np.uint8)
    # Lights are often mapped on each approach, a little short of the junction itself.
    for kind, reach, flag in (('traffic_signals', 30, N_SIGNAL), ('crossing', 20, N_CROSSING)):
        if spots[kind]: flags[cKDTree(spots[kind]).query(nodes * [kx, ky])[0] < reach] |= flag
    if spots['gate']:
        gates = shapely.points(spots['gate'])
        lines = [shapely.linestrings(e[6] * [kx, ky]) for e in edges]
        for i in shapely.STRtree(lines).query(gates, 'dwithin', 2)[1]: edges[i][4] |= F_GATE
    return flags


# ---------- state road records: shoulders, speed limits and traffic ----------

ARCGIS = {
    # Maryland DOT, Bicycle Level of Traffic Stress (2022). Local roads mostly have no shoulder record.
    'Maryland': dict(
        box=(-79.49, 37.88, -75.05, 39.73),
        url='https://services.arcgis.com/njFNhDsUCentVYJW/arcgis/rest/services/'
            'Maryland_Bicycle_Level_of_Traffic_Stress_(LTS)_view/FeatureServer/0/query',
        fields=['ROUTEID', 'SHOULDER_WD_LT', 'SHOULDER_WD_RT', 'SPEED_LIMIT', 'SPEEDLIMIT_DERIVED', 'AADT']),
    # Ohio DOT road inventory, updated yearly. Paved outside shoulders.
    'Ohio': dict(
        box=(-84.82, 38.40, -80.52, 41.98),
        url='https://tims.dot.state.oh.us/ags/rest/services/Roadway_Information/Road_Inventory/MapServer/0/query',
        fields=['ROUTE_TYPE', 'SHOULDER_PVD_WIDTH_OUT_LT', 'SHOULDER_PVD_WIDTH_OUT_RT', 'SPEED_LIMIT_NBR', 'ADT_TOTAL_NBR']),
    # DDOT roadway blocks. No shoulders in the city, but sidewalk widths for both sides.
    'District of Columbia': dict(
        box=(-77.12, 38.79, -76.90, 39.00),
        url='https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Transportation_WebMercator/MapServer/163/query',
        fields=['AADT', 'SPEEDLIMITS_IB', 'SPEEDLIMITS_OB', 'SIDEWALK_IB_WIDTH', 'SIDEWALK_OB_WIDTH']),
    # Virginia DOT: speed limits and counts come as two layers, and shoulders are not published.
    # Arlington looks after its own streets, so most of them are missing.
    'Virginia': dict(
        box=(-83.68, 36.54, -75.24, 39.47),
        url='https://services.arcgis.com/p5v98VHDX9Atv3l7/arcgis/rest/services/VDOT_Posted_Speed_Limits/FeatureServer/0/query',
        fields=['CAR_SPEED_LIMIT']),
    'Virginia counts': dict(
        box=(-83.68, 36.54, -75.24, 39.47),
        url='https://services.arcgis.com/p5v98VHDX9Atv3l7/arcgis/rest/services/VDOT_Bidirectional_Traffic_Volume/FeatureServer/0/query',
        fields=['ADT']),
}


def state_record(state, a):
    """(shoulder in feet or None when not recorded, speed limit or 0, cars a day or 0, sidewalk on both sides)"""
    if state == 'Maryland':
        sides = [a['SHOULDER_WD_LT'], a['SHOULDER_WD_RT']]
        on_state_road = a['ROUTEID'][5:7] in ('MD', 'US', 'IS')
        width = max((w for w in sides if w is not None), default=0 if on_state_road else None)
        return width, 0 if a['SPEEDLIMIT_DERIVED'] else a['SPEED_LIMIT'] or 0, a['AADT'] or 0
    if state == 'District of Columbia':
        feet = [int(re.sub(r'\D', '', a[k] or '') or 0) for k in ('SIDEWALK_IB_WIDTH', 'SIDEWALK_OB_WIDTH')]
        return None, max(a['SPEEDLIMITS_IB'] or 0, a['SPEEDLIMITS_OB'] or 0), a['AADT'] or 0, min(feet) >= 4
    if state == 'Virginia': return None, int(a['CAR_SPEED_LIMIT'] or 0), 0
    if state == 'Virginia counts': return None, 0, int(a['ADT'] or 0)
    sides = [w for w in (a['SHOULDER_PVD_WIDTH_OUT_LT'], a['SHOULDER_PVD_WIDTH_OUT_RT']) if w is not None]
    return min(sides, default=None), a['SPEED_LIMIT_NBR'] or 0, a['ADT_TOTAL_NBR'] or 0


def outside(box, area):
    return box[0] > area[2] or box[2] < area[0] or box[1] > area[3] or box[3] < area[1]


def ask_arcgis(url, box, fields):
    """Every record of an ArcGIS layer that touches the box, as (attributes, lines)."""
    def ask(**more):
        for _ in range(4):
            try:
                got = requests.post(url, data={'f': 'json', **more}, timeout=60).json()
                if 'error' not in got: return got
            except (requests.RequestException, ValueError): pass
        raise IOError(f'road records did not answer: {url}')
    ids = ask(where='1=1', geometry=','.join(map(str, box)), geometryType='esriGeometryEnvelope',
              inSR=4326, returnIdsOnly='true')['objectIds'] or []
    parts = [ids[i:i + 250] for i in range(0, len(ids), 250)]
    with ThreadPoolExecutor(8) as ex:
        for got in ex.map(lambda p: ask(objectIds=','.join(map(str, p)), outFields=','.join(fields), outSR=4326,
                                        returnGeometry='true', geometryPrecision=6), parts):
            for f in got['features']:
                yield f['attributes'], [np.array([p[:2] for p in path]) for path in (f.get('geometry') or {}).get('paths', []) if len(path) > 1]


def cut_by_measure(points, measures, a, b):
    """The part of a line between two mileposts."""
    if measures[0] > measures[-1]: points, measures = points[::-1], measures[::-1]
    return cut(points, measures, a, b)


def join_records(widths, counts):
    """Shoulders and traffic counts come as separate layers cut at different mileposts: line them up.
    widths: (route, from, to, side, feet, points, measures); counts: (route, from, to, cars a day)."""
    out, sides, cars = [], collections.defaultdict(list), collections.defaultdict(list)
    for w in widths: sides[w[0]].append(w)
    for c in counts: cars[c[0]].append(c)
    for route, rows in sides.items():
        marks = sorted({m for r in rows + cars[route] for m in r[1:3]})
        for a, b in zip(marks, marks[1:]):
            mid, here = (a + b) / 2, {}
            if b - a < 1e-4: continue
            for w in rows:
                if w[1] <= mid <= w[2]: here[w[3]] = w
            if not here: continue
            w = next(iter(here.values()))
            count = next((c[3] for c in cars[route] if c[1] <= mid <= c[2]), 0)
            # Both sides must be good, because a run may use either. A side with no record counts as none.
            feet = min(h[4] for h in here.values()) if len(here) > 1 else 0
            out.append(((feet, 0, count), cut_by_measure(w[5], w[6], a, b)))
    return out


KY_BOX = (-89.58, 36.49, -81.96, 39.15)
KY_URL = 'https://transportation.ky.gov/Planning/Highway%20Information%20System%20Extracts/{}.zip'


def kentucky(box):
    """Kentucky Transportation Cabinet road inventory, refreshed weekly. State roads only, no speed limits."""
    def layer(name):
        r = requests.get(KY_URL.format(name), timeout=120)
        r.raise_for_status()
        z = zipfile.ZipFile(io.BytesIO(r.content))
        part = lambda ext: io.BytesIO(z.read(f'{name}.{ext}'))
        proj = z.read(f'{name}.prj').decode()
        x, y = Transformer.from_crs(4326, proj, always_xy=True).transform([box[0], box[2], box[0], box[2]], [box[1], box[1], box[3], box[3]])
        back = Transformer.from_crs(proj, 4326, always_xy=True)
        for s in shapefile.Reader(shp=part('shp'), shx=part('shx'), dbf=part('dbf')).iterShapeRecords(bbox=[min(x), min(y), max(x), max(y)]):
            yield s.record.as_dict(), s.shape, back
    with ThreadPoolExecutor(2) as ex: shoulders, traffic = ex.map(lambda n: list(layer(n)), ('SH', 'TF'))
    widths = []
    for a, shape, back in shoulders:
        side = {'CR': 'right', 'NR': 'left'}.get(a['X_SECT'])  # CL and NL are the median
        if not side: continue
        # "Combination" widths are mostly grass or gravel: 8 ft ones measured 2 to 3 ft of pavement in aerial photos.
        kind = a['D_SHLDTYPE'].strip()
        feet = a['SHLDWID'] if kind in ('Asphalt', 'Concrete') else min(2, a['SHLDWID']) if 'Combination' in kind else 0
        ends = [*shape.parts, len(shape.points)]
        for i, j in zip(ends, ends[1:]):
            if j - i < 2: continue
            points, m = np.c_[back.transform(*np.array(shape.points[i:j]).T)], np.array(shape.m[i:j], float)
            widths.append((a['RT_UNIQUE'], m.min(), m.max(), side, feet, points, m))
    counts = [(a['RT_UNIQUE'], a['BEGIN_MP'], a['END_MP'], max(a['LASTCNT'] or 0, a['ADTPRIOR'] or 0)) for a, _, _ in traffic]
    return join_records(widths, counts)


PA_BOX = (-80.52, 39.72, -74.69, 42.27)
PA_URL = 'https://mapservices.pasda.psu.edu/server/rest/services/pasda/PennDOT/MapServer/{}/query'


def pennsylvania(box):
    """PennDOT roadway management records on PASDA, refreshed monthly. State roads only, no speed limits."""
    span = ['NLF_ID', 'SIDE_IND', 'CUM_OFFSET', 'CUM_OFFS_1']
    route = lambda a: (a['NLF_ID'], a['SIDE_IND'])
    along = lambda line: np.r_[0, np.cumsum(GEOD.inv(line[:-1, 0], line[:-1, 1], line[1:, 0], line[1:, 1])[2])]
    widths, counts, local = [], [], []
    for a, lines in ask_arcgis(PA_URL.format(33), box, [*span, 'SHLD_SIDE_', 'SHLD_PAVE_']):
        lo, hi = a['CUM_OFFSET'], a['CUM_OFFS_1']
        if len(lines) != 1 or hi <= lo: continue
        d = along(lines[0])
        if d[-1]: widths.append((route(a), lo, hi, a['SHLD_SIDE_'], a['SHLD_PAVE_'] or 0, lines[0], lo + (hi - lo) * d / d[-1]))
    for a, lines in ask_arcgis(PA_URL.format(5), box, [*span, 'CUR_AADT']):
        counts.append((route(a), a['CUM_OFFSET'], a['CUM_OFFS_1'], a['CUR_AADT'] or 0))
        local += [(route(a), ((None, 0, a['CUR_AADT'] or 0), line)) for line in lines]
    recorded = {w[0] for w in widths}
    return join_records(widths, counts) + [record for key, record in local if key not in recorded]


def fetch_state_roads(box):
    """(records, credits) from every state that the area touches."""
    out, credit = [], []
    for state, src in ARCGIS.items():
        if outside(box, src['box']): continue
        for a, lines in ask_arcgis(src['url'], box, src['fields']):
            out += [(state_record(state, a), line) for line in lines]
        if state != 'Virginia counts': credit.append(f'{state} DOT')
    for area, read, name in ((KY_BOX, kentucky, 'Kentucky Transportation Cabinet'), (PA_BOX, pennsylvania, 'PennDOT')):
        got = [] if outside(box, area) else read(box)
        if got: out += got; credit.append(name)
    return out, credit


def with_heading(line, step, kx, ky):
    p = sample(line, step, kx, ky)
    return p, np.arctan2(*np.gradient(p, axis=0).T[::-1])


def mark_state_roads(edges, records, kx, ky):
    """Per edge: typical shoulder in feet (255 unknown), percent of it wide enough to run, speed limit, cars a day / 10."""
    n = len(edges)
    shoulder, wide = np.full(n, 255, np.uint8), np.zeros(n, np.uint8)
    speed, cars = np.zeros(n, np.uint8), np.zeros(n, np.uint16)
    if not records: return shoulder, wide, speed, cars
    pts, turn, owner = [], [], []
    for i, (_, line) in enumerate(records):
        p, h = with_heading(line, 10, kx, ky)
        pts.append(p); turn.append(h); owner.append(np.full(len(p), i))
    tree, turn, owner = cKDTree(np.vstack(pts)), np.concatenate(turn), np.concatenate(owner)
    for i, e in enumerate(edges):
        if not RESIDENTIAL <= e[2] <= PRIMARY: continue
        p, h = with_heading(e[6], 10, kx, ky)
        d, near = tree.query(p, k=8, distance_upper_bound=18)
        found = []
        for row in range(len(p)):
            # Same road, not a cross street: the two must point the same way, give or take 30 degrees.
            same = [records[owner[j]][0] for dist, j in zip(d[row], near[row]) if dist < 18 and abs(math.sin(h[row] - turn[j])) < .5]
            if not same: continue
            best = same[0]
            # Where one layer has the speed limit and another the count, take each from the nearest that has it.
            if best[0] is None: best = (None, *(next((s[k] for s in same if s[0] is None and s[k]), 0) for k in (1, 2)), *best[3:])
            found.append(best)
        if len(found) < len(p) * .6: continue
        speed[i] = np.median([f[1] for f in found])
        cars[i] = min(65535, np.median([f[2] for f in found]) // 10)
        need = 8 if speed[i] >= 45 or not speed[i] else 5
        known = [f[0] for f in found if f[0] is not None]
        if len(known) >= len(found) * .6:
            shoulder[i] = min(254, np.median(known))
            wide[i] = round(100 * np.mean([w >= need for w in known]))
        if np.mean([len(f) > 3 and f[3] for f in found]) > .7: e[4] |= F_HAS_SIDEWALK
        if 0 < int(cars[i]) * 10 < QUIET_CARS: e[4] |= F_QUIET
        elif e[2] in (UNCLASSIFIED, TERTIARY) and (speed[i] >= 45 or cars[i] >= 800): e[4] |= F_FAST
    return shoulder, wide, speed, cars


# ---------- heights ----------

def heights(lon, lat, z=13):
    n = 2 ** z * 256
    x = (lon + 180) / 360 * n - .5
    y = (1 - np.arcsinh(np.tan(np.radians(lat))) / math.pi) / 2 * n - .5
    tx0, ty0 = int(x.min() // 256), int(y.min() // 256)
    tx1, ty1 = int((x.max() + 1) // 256), int((y.max() + 1) // 256)
    grid = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256), np.float32)

    def get(t):
        r = requests.get(TILES.format(z=z, x=t[0], y=t[1]), timeout=60)
        r.raise_for_status()
        a = np.asarray(Image.open(io.BytesIO(r.content)).convert('RGB')).astype(np.float32)
        return t, a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768

    tiles = [(a, b) for a in range(tx0, tx1 + 1) for b in range(ty0, ty1 + 1)]
    with ThreadPoolExecutor(12) as ex:
        for (a, b), img in ex.map(get, tiles):
            grid[(b - ty0) * 256:(b - ty0 + 1) * 256, (a - tx0) * 256:(a - tx0 + 1) * 256] = img
    x, y = x - tx0 * 256, y - ty0 * 256
    xi, yi = x.astype(int), y.astype(int)
    fx, fy = x - xi, y - yi
    g = lambda dy, dx: grid[yi + dy, xi + dx]
    h = (g(0, 0) * (1 - fx) + g(0, 1) * fx) * (1 - fy) + (g(1, 0) * (1 - fx) + g(1, 1) * fx) * fy
    return np.maximum(h, 0)


# ---------- write ----------

def main():
    args = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    args.add_argument('name')
    args.add_argument('box', nargs=4, type=float, metavar=('WEST', 'SOUTH', 'EAST', 'NORTH'))
    args.add_argument('--out', default=os.path.join(os.path.dirname(__file__), '..', 'routes', 'packs'))
    args = args.parse_args()
    name, box = args.name, tuple(args.box)
    release = newest_release()
    with ThreadPoolExecutor(3) as ex:
        records = ex.submit(fetch_state_roads, box)
        rows, objects = ex.map(lambda what: fetch(release, box, *what), (SEGMENTS, OBJECTS))
        records, state_credit = records.result()
    lat0 = (box[1] + box[3]) / 2
    kx, ky = 111320 * math.cos(math.radians(lat0)), 111000
    edges = merge_chains(main_component(to_edges(rows)))
    mark_neighbours(edges, kx, ky)
    shoulder, wide, speed, cars = mark_state_roads(edges, records, kx, ky)

    ids = {n: i for i, n in enumerate(dict.fromkeys(n for e in edges for n in e[:2]))}
    where = np.zeros((len(ids), 2))
    for e in edges: where[ids[e[0]]], where[ids[e[1]]] = e[6][0], e[6][-1]
    node = mark_objects(edges, where, objects, kx, ky)
    names = {'': 0}
    q = lambda a: np.round(a * 1e6).astype(np.int64)
    geo = [q(e[6]) for e in edges]
    start = np.r_[0, np.cumsum([len(g) for g in geo])].astype(np.uint32)
    pts = np.vstack(geo)
    base = pts.min(axis=0)
    pts = (pts - base).astype(np.uint32)
    deg = (pts + base) / 1e6
    inner = np.ones(len(deg), bool)
    inner[start[1:] - 1] = False
    step = np.zeros(len(deg))
    i = np.flatnonzero(inner)
    step[i] = GEOD.inv(deg[i, 0], deg[i, 1], deg[i + 1, 0], deg[i + 1, 1])[2]
    length = np.add.reduceat(step, start[:-1])
    height = np.round(heights(deg[:, 0], deg[:, 1]) * 10).astype(np.uint16)

    arrays = {
        'u': np.array([ids[e[0]] for e in edges], np.uint32),
        'v': np.array([ids[e[1]] for e in edges], np.uint32),
        'cm': np.round(length * 100).astype(np.uint32),
        'start': start,
        'x': pts[:, 0].astype(np.uint32), 'y': pts[:, 1].astype(np.uint32),
        'name': np.array([names.setdefault(e[5], len(names)) for e in edges], np.uint32),
        'h': height,
        'kind': np.array([e[2] for e in edges], np.uint8),
        'surface': np.array([e[3] for e in edges], np.uint8),
        'flags': np.array([e[4] for e in edges], np.uint8),
        'node': node, 'shoulder': shoulder, 'wide': wide, 'speed': speed, 'cars': cars,
    }
    head = {'format': 1, 'area': name, 'box': box, 'release': release, 'nodes': len(ids),
            'base': base.tolist(), 'names': list(names),
            'arrays': [[k, a.dtype.name, len(a)] for k, a in arrays.items()],
            'credit': '© OpenStreetMap contributors, Overture Maps Foundation' + ''.join(', ' + c for c in state_credit)}
    text = json.dumps(head, ensure_ascii=False).encode()
    text += b' ' * (-len(text) % 4)
    out = os.path.join(args.out, name + '.bin.gz')
    body = struct.pack('<I', len(text)) + text + b''.join(a.tobytes() for a in arrays.values())
    with open(out, 'wb') as f: f.write(gzip.compress(body, 9, mtime=0))
    miles = lambda pick: round(length[pick].sum() / 1609.344)
    for k, label in ((PRIMARY, 'major'), (SECONDARY, 'busy'), (TERTIARY, 'medium')):
        on = arrays['kind'] == k
        print(label, 'miles', miles(on), 'shoulder known', miles(on & (shoulder < 255)), 'wide enough', miles(on & (wide >= 75)),
              'speed known', miles(on & (speed > 0)), 'traffic known', miles(on & (cars > 0)), 'fast', miles(on & (arrays['flags'] & F_FAST > 0)))
    print(name, 'edges', len(edges), 'nodes', len(ids), 'miles', round(length.sum() / 1609.344),
          'MB', round(os.path.getsize(out) / 1e6, 2), 'private', round(length[arrays['flags'] & 1 > 0].sum() / 1609),
          'nodes with lights', int((node & 1 > 0).sum()), 'marked crossing', int((node & 2 > 0).sum()),
          'gated edges', int((arrays['flags'] & F_GATE > 0).sum()), 'height range m', height.min() / 10, height.max() / 10)


if __name__ == '__main__': main()
