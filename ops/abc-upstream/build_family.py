"""Build private area-run metadata, bound to the same immutable search export."""
import base64
from concurrent.futures import ProcessPoolExecutor
import gzip
import hashlib
import json
from pathlib import Path
import sys


def build(task):
    path, info = task
    assert hashlib.file_digest(path.open("rb"), "md5").hexdigest() == info[3]
    groups, runs = {}, []
    last = None
    n = 0
    with gzip.open(path) as source:
        buf = b""
        while chunk := source.read(4194304):
            rows = (buf + chunk).split(b'],["')
            buf = rows.pop()
            for row in rows:
                fields = row.rsplit(b'","', 4)
                if len(fields) == 5 and all(b'"' not in x for x in fields[1:]):
                    code = fields[1]
                else:
                    code = json.loads((b'["' + row if n else row.split(b',"r":[',1)[1]) + b']')[10].encode()
                if code != last:
                    runs.append([n, groups.setdefault(code, len(groups))])
                    last = code
                n += 1
    code = json.loads((b'["' + buf if n else buf.split(b',"r":[',1)[1]).rsplit(b'],"cnt":',1)[0])[10].encode()
    if code != last:
        runs.append([n, groups.setdefault(code, len(groups))])
    raw = json.dumps(runs,separators=(',',':')).encode()
    return path.name[:12], base64.b64encode(gzip.compress(raw,mtime=0)).decode(), n+1


if __name__ == "__main__":
    root, directory = map(Path,sys.argv[1:])
    data = json.loads(directory.read_bytes())
    meta = {s["id"]:s for s in json.loads((root/"manifest.json").read_bytes())["shards"]}
    with ProcessPoolExecutor(2) as pool:
        tasks = [(root/"shards"/(k+".json.gz"),v) for k,v in data["areas"].items()]
        for i,(key,runs,count) in enumerate(pool.map(build,tasks)):
            assert meta[key]["voters"] == count
            data["areas"][key][7:] = [runs, [meta[key][k] for k in ("div_bn","dist_bn","upz_name")]]
            if i%100==0:
                print(i,flush=True)
    directory.write_text(json.dumps(data,separators=(',',':')))
    print("ready",directory.stat().st_size)
