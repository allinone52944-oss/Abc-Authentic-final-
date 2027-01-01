const {parsePrimary,createMonitor}=require('../../lib/qrHealth');
const now=Date.parse('2027-01-01T05:23:00Z');
const page=label=>'<article><h2>NID Secure Gateway</h2><small>Checked 2027-01-01 05:21:01 UTC</small><span>'+label+'</span></article>';
test('reads only a fresh QR status, never a different service',()=>{
  expect(parsePrimary(page('Gateway reachable'),now).up).toBe(true);
  expect(parsePrimary(page('Disabled'),now).up).toBe(false);
  expect(parsePrimary(page('Connection unavailable'),now+600000)).toBeNull();
  expect(parsePrimary(page('Connection unavailable').replace('NID Secure Gateway','Other'),now)).toBeNull();
});
test('concurrent checks coalesce and provider recovery reopens only primary',async()=>{
  let time=now;
  const probe=jest.fn().mockResolvedValueOnce({checked:time,up:false}).mockResolvedValueOnce({checked:time+60000,up:true});
  const h=createMonitor(probe,()=>time);
  await Promise.all([h.refresh(),h.refresh(),h.refresh()]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(h.status('primary')).toBe('down');
  expect(h.status('bdx')).toBe('ready');
  time+=60000;
  await h.refresh();
  expect(h.status('primary')).toBe('ready');
});
test.each(['primary','bdx'])('real outage, retry window, recovery for %s',key=>{
  let time=now;
  const h=createMonitor(null,()=>time);
  h.observe(key,{ok:false,upstreamStatus:400});
  expect(h.status(key)).toBe('ready');
  h.observe(key,{ok:false,upstreamStatus:503});
  expect(h.status(key)).toBe('down');
  time+=121000;
  expect(h.status(key)).toBe('retry');
  h.observe(key,{ok:true,verified:true});
  expect(h.status(key)).toBe('ready');
});

test('BDX connection request carries no credentials, query, or payload',async()=>{
  const {checkBdxConnection}=require('../../lib/qrHealth');
  const request=jest.fn(async()=>({status:401,headers:{get:()=> 'application/json; charset=utf-8'}}));
  expect(await checkBdxConnection(request)).toBe(true);
  const [url,opts]=request.mock.calls[0];
  expect(new URL(url).search).toBe('');
  expect(opts).toMatchObject({method:'HEAD',credentials:'omit',redirect:'error'});
  expect(opts.headers).toBeUndefined();
  expect(opts.body).toBeUndefined();
});
test('BDX outages and recovery require consecutive observations and share probes',async()=>{
  let t=now;
  const check=jest.fn().mockResolvedValue(false);
  const h=createMonitor(null,()=>t,check);
  async function step(){t+=60000;await Promise.all([h.refreshBdx(),h.refreshBdx()]);return h.status('bdx');}
  expect(await step()).toBe('ready');
  expect(check).toHaveBeenCalledTimes(1);
  expect(await step()).toBe('down');
  check.mockResolvedValue(true);
  expect(await step()).toBe('down');
  expect(await step()).toBe('ready');
  h.observe('bdx',{ok:false,error:'GATEWAY_UNREACHABLE'});
  expect(h.status('bdx')).toBe('down');
  expect(await step()).toBe('down');
  expect(await step()).toBe('ready');
  expect(h.status('primary')).toBe('ready');
});
test.each([401,403,429,503])('anonymous probe cannot clear authenticated error %i',async upstreamStatus=>{
  let t=now;
  const h=createMonitor(null,()=>t,async()=>true);
  h.observe('bdx',{ok:false,error:'BDX_UNAVAILABLE',upstreamStatus});
  await h.refreshBdx();t+=60000;await h.refreshBdx();
  expect(h.status('bdx')).toBe('down');
  t+=60000;await h.refreshBdx();
  expect(h.status('bdx')).toBe('retry');
});
