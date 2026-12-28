"""Build private small first pages. Keep the binary outside dist and Git."""
import argparse, gzip, hashlib, json
from pathlib import Path


def build(root, output, ranges, continuation=False):
    areas = json.loads(ranges.read_text())['areas']
    shards = json.loads((root/'manifest.json').read_text(encoding='utf8'))['shards']
    output.mkdir(exist_ok=True)
    index = {}
    with (output/'first.bin').open('wb') as dest:
        for shard in shards:
            sid = shard['id']
            source = root/shard['path']
            with source.open('rb') as f:
                if hashlib.file_digest(f, 'md5').hexdigest() != areas[sid][3]:
                    raise ValueError('Unexpected source version '+sid)
            with gzip.open(source) as f:
                data = f.read((4600 if continuation else 1800)*1024)
            start = data.index(b',"r":[')+6
            rows = data[start:].split(b'],"cnt":',1)[0].split(b'],["',8192 if continuation else 3072)
            count = len(rows) if len(rows)==shard['voters'] and b'],"cnt":' in data else len(rows)-1
            count = min(count,8192 if continuation else 3072)
            if count <= 0:
                raise ValueError(sid)
            raw = b'],["'.join(rows[:count])+(b'' if count==shard['voters'] else b']')
            if continuation:
                if count <= 3072:
                    continue
                raw = b'["'+raw.split(b'],["',3072)[3072]
                count -= 3072
            assert len(json.loads(b'['+raw+b']')) == count
            block = gzip.compress(raw,compresslevel=2,mtime=0)
            index[sid] = [dest.tell(),len(block),count,shard['voters'],areas[sid][3]]
            dest.write(block)
    expected = {a['id'] for a in shards if not continuation or a['voters']>3072}
    assert set(index)==expected
    digest=hashlib.sha256((output/'first.bin').read_bytes()).hexdigest()
    (output/'_abcFirst.json').write_text(json.dumps(dict(key='search-private/first-'+digest[:20]+'.bin',areas=index),separators=(',',':')))
    print(len(index),digest,(output/'first.bin').stat().st_size)


if __name__=='__main__':
    p=argparse.ArgumentParser()
    for name in ('root','output','ranges'):
        p.add_argument(name,type=Path)
    p.add_argument('--continuation',action='store_true')
    a=p.parse_args()
    build(a.root,a.output,a.ranges,a.continuation)
