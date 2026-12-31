'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

test('all TIN2 search modes use the authorized single-submit flow', async () => {
  const base = path.join(__dirname, '../../frontend');
  const html = fs.readFileSync(path.join(base, 'auto-tin.html'), 'utf8');
  const elements = {}, listeners = {}, calls = [];
  const id = '00000000-0000-4000-8000-000000000000';
  for (const [,name] of html.matchAll(/\bid="([^"]+)"/g)) {
    elements[name] = {
      setAttribute(){}, focus(){}, reset(){},
      setCustomValidity(value){ this.invalid = value; },
      reportValidity(){},
      addEventListener(event,fn){ listeners[name+event] = fn; },
    };
  }
  elements.lookupKind.value = 'auto';
  const ABC = {api:async (url, options) => {
    if (url === '/auto-tin/options') return Response.json({price:95});
    calls.push({url,...options});
    return Response.json({orderId:id,downloadUrl:'/api/orders/'+id+'/documents/tin-certificate.pdf'});
  }};
  vm.runInNewContext(fs.readFileSync(path.join(base,'js/auto-tin.js'),'utf8'), {
    document:{getElementById:name=>elements[name]}, crypto, ABC,
  });
  await new Promise(resolve=>setImmediate(resolve));
  const submit = () => listeners.lookupFormsubmit({preventDefault(){}});
  for (const [kind, raw, expected] of [
    ['nid','২২২২২২২২২২','2222222222'], ['tin','000000000000','000000000000'],
    ['mobile','+880 1700-000000','01700000000'], ['passport','ab0000000','AB0000000'],
    ['auto','০১৭০০০০০০০০','01700000000'],
  ]) {
    assert.ok(html.includes('value="'+kind+'"'));
    elements.lookupKind.value = kind;
    listeners.lookupKindchange();
    assert.equal(elements.result.hidden,true);
    elements.tin.value = raw;
    const count = calls.length;
    await submit();
    assert.equal(calls.length,count);
    elements.authorized.checked = true;
    await Promise.all([submit(),submit()]);
    assert.equal(calls.length,count+1);
    assert.equal(calls[count].body.tin,expected);
    assert.equal(calls[count].url,'/auto-tin/lookup');
    assert.equal(calls[count].retryNetwork,false);
    assert.equal(elements.result.hidden,false);
  }
  elements.lookupKind.value = 'tin';
  listeners.lookupKindchange();
  elements.tin.value = '01700000000';
  elements.authorized.checked = true;
  await submit();
  assert.equal(calls.length,5);
  assert.ok(elements.tin.invalid);
});
