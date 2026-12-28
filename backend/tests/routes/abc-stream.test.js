const {scan}=require('../../lib/abcStreamSearch');
const {gzipSync}=require('node:zlib');
const {Readable}=require('node:stream');
const query={shardId:'abcdef123456',name:'নমুনা',mother:'রিনা',guardian:'আলম',gender:'female'};
const row=['secret-number','নমুনা','আলম',0,'রীনা',1,'secret-date',32,'job','street','','area','ward','12'];
const body=rows=>Readable.from([gzipSync(JSON.stringify({r:rows}))]);
test('stream preserves original indices and masks restricted fields',async()=>{
 const result=await scan(body([[...row.slice(0,5),0,...row.slice(6)],row]),query,'test');
 expect(result.map(r=>r.rowIndex)).toEqual([1]);
 expect(JSON.stringify(result)).not.toMatch(/secret-number|secret-date/);
 expect(result[0].unlockToken).toMatch(/^v1.abcdef123456.1\./);
});
test('stream stops at 30 matches and respects all filters',async()=>{
 expect(await scan(body(Array(3000).fill(row)),query,'test')).toHaveLength(30);
 expect(await scan(body([row]),{...query,mother:'অন্য'},'test')).toEqual([]);
 await expect(scan(body([[]]),query,'test')).rejects.toThrow();
});
test('UTF-8 boundaries and escaped separators preserve late matches and fail closed',async()=>{
 const other=[...row]; other[1]='other ],[" text';
 const raw=Buffer.from(JSON.stringify({id:query.shardId,r:[other,row],cnt:2}));
 const split=()=>Readable.from(Array.from(raw,n=>Buffer.from([n])));
 expect((await scan(split(),query,'test')).map(x=>x.rowIndex)).toEqual([1]);
 await expect(scan(split(),{...query,shardId:'000000000000'},'test')).rejects.toThrow();
 await expect(scan(Readable.from([raw.subarray(0,-5)]),query,'test')).rejects.toThrow();
});
