// ONE-TAP (2026-11-13): the original-PDF button asks the owner-only
// server route for a short-lived signed link and opens it as a plain
// link (a real file download on every device). A stored copy is reused;
// "missing" tells the home button to fetch it once from the office site.
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '../../../frontend/bdris-apply.html'), 'utf8').replace(/\r\n/g, '\n');
function source(name) { const i = html.indexOf('function '+name+'('); const start = html.slice(i-6,i)==='async '?i-6:i; return html.slice(start,html.indexOf('\n}\n',i)+3); }
test('immediate acceptance and attachments wait; final saved original record is ready', () => {
 const c={};vm.createContext(c);vm.runInContext(source('originalRecordPending'),c);
 expect(c.originalRecordPending({attachmentsPending:true})).toBe(true);
 expect(c.originalRecordPending({attachmentsPending:false,original:{appId:'123456789'}})).toBe(false);
});
function setup(reply={ok:true,status:200,body:{ok:true,url:'/api/bdris-original-dl/123456789?u=1&e=1&s=x'}}, receipt=true) {
 const calls=[]; const links=[]; const button={textContent:'PDF',disabled:false};
 const c={S:{ackNo:'123456789',_pdfTok:receipt?{'pdf-123456789':{tok:'paid-fixture',at:Date.now()}}:{}},
 canonicalAck:s=>String(s).replace(/\D/g,''),pdfChargeKey:s=>'pdf-'+s,$:()=>button,Date,String,encodeURIComponent,
 charge:async(kind,key)=>{calls.push(['charge',kind,key]);return 'paid-fixture';},getToken:()=> 'fixture-session',
 fetch:async(url,opts)=>{calls.push([url,opts.method,opts.headers]);return {ok:reply.ok,status:reply.status,json:async()=>reply.body};},
 document:{createElement:()=>{const a={click(){links.push(a.href);},remove(){}};return a;},body:{appendChild(){}}},
 note(){},reportOriginalAvailable(){}};
 vm.createContext(c);vm.runInContext(source('downloadOriginal'),c);return {c,calls,links,button};
}
test('paid receipt gets a signed link from the owner-only route and opens it once',async()=>{
 const x=setup();expect(await x.c.downloadOriginal('/x.pdf','123456789')).toBe(true);
 expect(x.calls[0]).toEqual(['/api/bdris-apply/applications/123456789/original-link','POST',{Authorization:'Bearer fixture-session','X-Charge-Token':'paid-fixture'}]);
 expect(x.links).toEqual(['/api/bdris-original-dl/123456789?u=1&e=1&s=x']);expect(x.button.disabled).toBe(false);
});
test('missing paid receipt charges the same canonical PDF key first',async()=>{
 const x=setup(undefined,false);await x.c.downloadOriginal('/x.pdf','123456789');
 expect(x.calls[0]).toEqual(['charge','pdf','pdf-123456789']);expect(x.links.length).toBe(1);
});
test('home button learns the server has no stored copy yet',async()=>{
 const x=setup({ok:false,status:404,body:{error:'FILE_MISSING'}});
 expect(await x.c.downloadOriginal('stored','123456789')).toBe('missing');expect(x.links.length).toBe(0);
});
test('a stored entitled copy opens directly without a charge request', async () => {
 const x = setup(undefined, false);
 expect(await x.c.downloadOriginal('stored', '123456789', { checkStoredEntitlement: true })).toBe(true);
 expect(x.calls).toEqual([['/api/bdris-apply/applications/123456789/original-link', 'POST', { Authorization: 'Bearer fixture-session' }]]);
 expect(x.links).toHaveLength(1);
});
test('an unpaid stored copy can proceed to the home charge flow without exposing a link', async () => {
 const x = setup({ ok: false, status: 404, body: { error: 'PDF_NOT_AVAILABLE' } }, false);
 expect(await x.c.downloadOriginal('stored', '123456789', { checkStoredEntitlement: true })).toBe('unpaid');
 expect(x.calls).toHaveLength(1);
 expect(x.links).toHaveLength(0);
});
test('a refused link never opens anything',async()=>{
 const x=setup({ok:false,status:403,body:{error:'X'}});
 expect(await x.c.downloadOriginal('/x.pdf','123456789')).toBe(false);expect(x.links.length).toBe(0);
});

test('pending, ready and retry are distinguished per application', () => {
  const local = { dataset: { orig: '123456789' } };
  const stored = { dataset: { srvorig: '456789012' } };
  const failed = { dataset: { srvorig: '789012345' } };
  const c = { S: {}, canonicalAck: s => s || '', els: () => [local, stored, failed] };
  vm.createContext(c);
  vm.runInContext('const originalRequests = new Map();' + source('paintOriginalButton') + source('originalButtonKey') + source('applyOriginalStatuses'), c);
  expect(c.applyOriginalStatuses([
    { ack_no: '123456789', original_pdf_status: 'pending' },
    { ack_no: '456789012', original_pdf_status: 'ready' },
    { ack_no: '789012345', original_pdf_status: 'retry' },
  ])).toBe(true);
  expect([local.disabled, stored.disabled, failed.disabled]).toEqual([true, false, false]);
  expect([local, stored, failed].map(b => b.dataset.form1Status)).toEqual(['pending', 'ready', 'retry']);
});

test('retry preparation for a stale ready label does not request a charge', async () => {
  const button = { dataset: { form1Status: 'ready' } };
  const downloadOriginal = jest.fn().mockResolvedValue('missing');
  const fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ prepareToken: 'prepare-only' }) });
  const c = {
    downloadOriginal, fetch, AbortSignal, canonicalAck: ack => ack, pdfChargeKey: ack => 'pdf-' + ack,
    curAccessToken: () => 'fixture-session', socket: { connected: true, emit: jest.fn() },
    armHomeOrigWatch() {}, pollOriginalStatuses() {}, note() {},
  };
  vm.createContext(c);
  vm.runInContext('const originalRequests = new Map();' + source('paintOriginalButton') + source('fetchHomeOriginal'), c);
  await c.fetchHomeOriginal(button, '123456789');
  expect(downloadOriginal).toHaveBeenCalledTimes(1);
  expect(downloadOriginal).toHaveBeenCalledWith('stored', '123456789', { checkStoredEntitlement: true });
  expect(fetch).toHaveBeenCalledWith('/api/bdris-apply/applications/123456789/original-prepare', expect.objectContaining({ method: 'POST' }));
  expect(c.socket.emit).toHaveBeenCalledWith('FETCH_ORIGINAL', { ack: '123456789', _chargeToken: 'prepare-only' });
  expect(button.dataset.form1Status).toBe('pending');
});

test('polling settles one application at a time when socket results are lost', () => {
  const first = { dataset: { orig: '123456789' } };
  const second = { dataset: { srvorig: '456789012' } };
  const c = { canonicalAck: ack => ack, els: () => [first, second] };
  vm.createContext(c);
  vm.runInContext(
    'const originalRequests = new Map([["123456789", {}], ["456789012", {}]]);'
    + source('paintOriginalButton') + source('originalButtonKey') + source('applyOriginalStatuses'), c,
  );
  expect(c.applyOriginalStatuses([
    { ack_no: '123456789', original_pdf_status: 'ready' },
    { ack_no: '456789012', original_pdf_status: 'pending' },
  ])).toBe(true);
  expect(first.dataset.form1Status).toBe('ready');
  expect(second.dataset.form1Status).toBe('pending');
  expect(c.applyOriginalStatuses([
    { ack_no: '123456789', original_pdf_status: 'ready' },
    { ack_no: '456789012', original_pdf_status: 'retry' },
  ])).toBe(false);
  expect(second.dataset.form1Status).toBe('retry');
});
