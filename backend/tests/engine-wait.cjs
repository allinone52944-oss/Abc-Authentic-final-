// Run with node --test tests/engine-wait.cjs from backend.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const wait = require('../lib/engineWait');
const slow = process.env.LONG_WAIT_TEST === '1';
test('long engine request preserves multipart bytes, credentials, error status and binary output once', async t => {
  const app = express();
  let calls = 0, tickets = 0;
  app.use(wait({interval:slow ? 40000 : 50, authorize:(req,res,next)=>next(), abcSession:()=>null}));
  app.use(express.raw({type:()=>true}));
  app.post('/api/passport/test', (req,res) => {
    calls++;
    assert.equal(req.headers.authorization, 'Bearer test');
    assert.equal(req.headers['x-engine-wait'], undefined);
    assert.equal(req.body.toString(), 'payload');
    setTimeout(()=>res.status(422).set('X-Test','ok').send(Buffer.from([0,255,42])),slow ? 130000 : 180);
  });
  const server = app.listen(0,'127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(()=>{server.close();server.closeAllConnections()});
  const origin = 'http://127.0.0.1:'+server.address().port;
  const window = {fetch: async (url, opts) => {
    const r = await fetch(new URL(url, origin), opts);
    if (r.status === 202) {
      tickets++;
      const stolen = await fetch(origin+'/api/_wait',{headers:{
        authorization:'Bearer different','x-engine-ticket':r.headers.get('x-engine-ticket')}});
      assert.equal(stolen.status,410);
    }
    return r;
  }};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../frontend/js/engine-wait.js'),'utf8'),
    {window,location:{origin,href:origin+'/'},Request,Response,Headers,URL});
  const r = await window.fetch('/api/passport/test',{method:'POST',headers:{Authorization:'Bearer test',
    'Content-Type':'multipart/form-data; boundary=test'},body:'payload'});
  assert.equal(r.status,422);
  assert.equal(r.headers.get('x-test'),'ok');
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())],[0,255,42]);
  assert.equal(calls,1);
  assert.ok(tickets >= 2);
  console.log({calls,tickets});
});
