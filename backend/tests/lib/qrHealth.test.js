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
