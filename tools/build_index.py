#!/usr/bin/env python3
"""List where each part of the world sits in the newest Overture Maps release.

  python3 tools/build_index.py

Writes routes/area-index.json.gz, which lets the phone fetch one area's raw map
data directly (routes/area.js). Overture keeps only its two newest monthly
releases online, so this has to run every month.
"""
import gzip, json, os
from concurrent.futures import ThreadPoolExecutor

import pyarrow.parquet as pq

from build_pack import OBJECTS, SEGMENTS, RangeFile, files_of, newest_release


def groups(item):
    key, size = item[0], int(item[1])
    md = pq.ParquetFile(RangeFile(key, size)).metadata
    col = {md.schema.column(i).path: i for i in range(md.num_columns)}
    out, row = [], 0
    for g in range(md.num_row_groups):
        part = md.row_group(g)
        s = lambda c: part.column(col['bbox.' + c]).statistics
        low, high = (lambda v: int(v * 100 // 1)), (lambda v: int(-(-v * 100 // 1)))
        out.append([row, part.num_rows, low(s('xmin').min), low(s('ymin').min), high(s('xmax').max), high(s('ymax').max)])
        row += part.num_rows
    return {'key': key, 'size': size, 'groups': out}


def main():
    release = newest_release()
    index = {'release': release}
    for name, (theme, kind, _) in (('segments', SEGMENTS), ('objects', OBJECTS)):
        with ThreadPoolExecutor(16) as ex: index[name] = list(ex.map(groups, files_of(release, theme, kind)))
    out = os.path.join(os.path.dirname(__file__), '..', 'routes', 'area-index.json.gz')
    with open(out, 'wb') as f: f.write(gzip.compress(json.dumps(index, separators=(',', ':')).encode(), 9, mtime=0))
    print(release, {k: sum(len(f['groups']) for f in index[k]) for k in ('segments', 'objects')}, os.path.getsize(out), 'bytes')


if __name__ == '__main__': main()
