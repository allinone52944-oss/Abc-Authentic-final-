'use strict';

const { verify } = require('../../../engines/qr-photo-verify/adapter');

const fixture = { buffer: Buffer.from('synthetic fixture'), mime: 'image/png' };
const request = { apiKey: 'test-key', photo: fixture, qr: fixture };

afterEach(() => jest.restoreAllMocks());

test.each([200, 503])('gateway maintenance at HTTP %i is a dependency failure', async (status) => {
  const message = 'Service temporarily unavailable. Please try again later.';
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ success: false, message }), { status })
  );
  await expect(verify(request)).resolves.toEqual({ ok: false, error: message, upstreamStatus: status });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('a real no-match still returns an unverified result', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ success: false, message: 'Record not found', charged: 0 }))
  );
  await expect(verify(request)).resolves.toMatchObject({ ok: true, verified: false, charged: 0 });
});

test('an interrupted body is a gateway error without leaking transport details', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue({
    status: 200,
    text: async () => { throw new Error('transport detail'); },
  });
  await expect(verify(request)).resolves.toEqual({
    ok: false, error: 'GATEWAY_RESPONSE_INTERRUPTED', upstreamStatus: 200,
  });
});

test.each([
  [200,{success:true,result:{success:true},http_status:200,charged:true},{ok:true,verified:true,charged:15}],
  [200,{success:true,result:{success:true},http_status:200,charged:false},{ok:true,verified:true,charged:0}],
  [400,{success:false,message:'Verification request failed'},{ok:true,verified:false}],
  [200,{success:true,result:{success:false},http_status:200},{ok:false}],
  [502,{success:false,message:'Service unavailable'},{ok:false}]
])('BD-X validates photo verification response %i %#',async(status,body,result)=>{
  const f=jest.spyOn(globalThis,'fetch').mockResolvedValue(Response.json(body,{status}));
  await expect(verify({...request,bdx:true})).resolves.toMatchObject(result);
  const [url,init]=f.mock.calls[0];
  expect(url).toBe('https://api.bd-x.com/api-portal/api/nid-secure-gateway.php?key=test-key');
  expect(init.redirect).toBe('error');
  expect([...init.body.keys()]).toEqual(['photo_file','qr_file']);
  expect(f).toHaveBeenCalledTimes(1);
});
