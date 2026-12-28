"""Build private R2 seek hints from the main engine export, without copying full shards.
Requires indexed_gzip 1.x (GZIDX format 1). Do not commit output or place under dist.
"""
import argparse, gzip, io, json, struct, zlib, hashlib
from pathlib import Path
from base64 import b64encode
import indexed_gzip

def b64(data):
    return b64encode(data).decode('ascii')

def prefix(history, alignment, original):
    # A non-final deflate stream reproduces the preceding 32 KiB dictionary.
    # Emit its last few literals with fixed codes so the original block starts
    # at its original bit alignment, including for stored blocks.
    for n in range(65):
        tail = history[len(history)-n:]
        length = 10 + sum(8 + (v >= 144) for v in tail)
        if length % 2 == alignment % 2:
            break
    else:
        raise ValueError('unavailable bit alignment')
    compressor = zlib.compressobj(5, wbits=-15)
    body = compressor.compress(history[:len(history)-n]) + compressor.flush(zlib.Z_SYNC_FLUSH)
    bits, size = 2, 3
    for v in tail:
        code, width = (48 + v, 8) if v < 144 else (256 + v, 9)
        bits |= int(f'{code:0{width}b}'[::-1], 2) << size
        size += width
    size += 7
    while size % 8 != alignment:
        bits |= 2 << size
        size += 10
    if alignment:
        bits |= (original >> alignment) << size
    return body + bits.to_bytes((size + 7)//8, 'little')

def make(source, meta):
    with indexed_gzip.IndexedGzipFile(str(source), spacing=3800000) as z:
        z.build_full_index()
        info = io.BytesIO()
        z.export_index(fileobj=info)
    data = info.getvalue()
    assert data[:6] == b'GZIDX\x01'
    n, = struct.unpack_from('<I', data, 31)
    points = [struct.unpack_from('<QQBB', data, 35+18*i) for i in range(n)]
    assert points[0][1:3] == (0,0)
    size = source.stat().st_size
    assert size > 0
    if points[-1][1] != meta['raw_bytes']:
        points.append((size,meta['raw_bytes'],0,0))
    entries = []
    start = 0
    carry = 0
    history = b''
    with gzip.open(source,'rb') as plain, source.open('rb') as g:
        for i, ((offset, pos, bits,_),(end, stop, rem,_)) in enumerate(zip(points,points[1:])):
            last = stop == meta['raw_bytes']
            g.seek(offset - int(bool(bits)))
            initial = g.read(1)[0] if bits else 0
            head = prefix(history, (-bits)%8, initial) if pos else b''
            chunk = plain.read(stop-pos)
            assert len(chunk) == stop-pos
            decoded = history + chunk
            if last:
                end = size - 8
                footer = b''
            else:
                if rem:
                    end -= 1
                g.seek(end)
                width = (-rem)%8
                val = (g.read(1)[0] & ((1<<width)-1)) | (1 << width)
                footer = val.to_bytes((width+10)//8,'little') + b'\0\0\xff\xff'
            g.seek(offset)
            block = g.read(end-offset)
            assert zlib.decompress(head+block+footer,-15) == decoded
            head = b'\x1f\x8b\x08\0\0\0\0\0\0\xff' + head
            footer += struct.pack('<II', zlib.crc32(decoded),len(decoded))
            lo = len(history)-carry if pos else decoded.index(b',"r":[')+6
            hi = decoded.rindex(b'],"cnt":') if last else decoded.rindex(b'],["')+1
            assert lo >= 0 and hi > lo
            count = decoded.count(b'],["',lo,hi)+1
            entries.append([offset,end,b64(head),b64(footer),lo,hi,start,count])
            carry = len(decoded)-hi-1
            history = decoded[-32768:]
            start += count
    assert start == meta['voters'], (start,meta['voters'])
    return json.dumps(entries,separators=(',',':')).encode()

def build(root,out):
    m=json.loads((root/'manifest.json').read_text(encoding='utf8'))
    out.mkdir(exist_ok=True)
    index={}
    with (out/'ranges.bin').open('wb') as f:
        for i,a in enumerate(sorted(m['shards'],key=lambda a:-a['voters'])):
            try:
                data=make(root/a['path'],a)
                index[a['id']]=[f.tell(),len(data),(root/a['path']).stat().st_size,hashlib.file_digest((root/a['path']).open('rb'),'md5').hexdigest()]
                entries=json.loads(data)
                offsets=[]
                pos=1
                for entry in entries:
                    offsets.append([pos,entry[6],entry[0],entry[1]])
                    pos+=len(json.dumps(entry,separators=(',',':')))+1
                assert pos==len(data)
                index[a["id"]].extend([len(entries), entries[0], offsets])
                f.write(data)
            except Exception as exc:
                print('ERROR',a['id'],str(exc)[:100],flush=True)
            if i%100==0:
                print(i,len(index),f.tell(),flush=True)
    if len(index)!=len(m['shards']):
        raise ValueError('Incomplete build')
    digest=hashlib.file_digest((out/'ranges.bin').open('rb'),'sha256').hexdigest()[:20]
    (out/'ranges.json').write_text(json.dumps(dict(key='search-private/'+digest+'.bin',areas=index),separators=(',',':')))
    print('ready',len(index),digest)

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('out',type=Path)
    args=parser.parse_args()
    build(args.source,args.out)
