'use strict';
// AUDIT GROUP A (2026-12-18) #7 #12 #13 #18 #19 — synthetic only.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto'); const fs = require('node:fs');
const os = require('node:os'); const path = require('node:path');
const { consumeSubmitToken, isSubmitTokenConsumed, _setConsumedTokensFile, _clearConsumedTokensMemory } = require('../services/StepHandler');
const { OriginalFetcher } = require('../services/OriginalFetcher');
const { isHttpPathEnabled } = require('../services/HttpPathRunner');
const mint=(u,ref,ts=Date.now())=>{const h=`v1.${u}.submit.${ref}.${ts}`;return h+'.'+crypto.createHmac('sha256','s').update(h).digest('hex');};
const root=path.join(__dirname,'..','..','..','..');
const fe=fs.readFileSync(path.join(root,'frontend/bdris-apply.html'),'utf8');
const be=fs.readFileSync(path.join(root,'backend/routes/bdris-apply.js'),'utf8');

describe('#7 one payment cannot submit twice',()=>{
  it('re-issued token (new ts/mac, same ref) reads consumed; other payment free',()=>{
    const ref='bdris-apply-submit-draft-A-'+Date.now()+'-u1';
    assert.equal(consumeSubmitToken(mint('u1',ref)),true);
    assert.equal(isSubmitTokenConsumed(mint('u1',ref,Date.now()+31*60*1000)),true,'re-issue after window still blocked');
    assert.equal(consumeSubmitToken(mint('u1',ref,Date.now()+1000)),false);
    assert.equal(isSubmitTokenConsumed(mint('u1',ref+'-other')),false);
    assert.equal(isSubmitTokenConsumed(mint('u2',ref)),false,'uid is part of identity');
  });
  it('legacy full-token file keys migrate to payment identity',()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ga-')); const f=path.join(dir,'t.json');
    const ref='legacy-'+Date.now(); const tok=mint('u9',ref);
    fs.writeFileSync(f,JSON.stringify({[tok]:Date.now()+86400000}));
    _clearConsumedTokensMemory(); _setConsumedTokensFile(f);
    assert.equal(isSubmitTokenConsumed(mint('u9',ref,Date.now()+5000)),true);
    _setConsumedTokensFile(null); fs.rmSync(dir,{recursive:true,force:true});
  });
  it('failure record wired to the real ack; server dedups + supersedes; free ref per key',()=>{
    assert.match(fe,/op === 'SUBMIT_S4_OTP' && !S\._failReported[\s\S]{0,300}reportApplicationFailure/);
    assert.doesNotMatch(fe,/otpStage === 'submitting' && !\/OTP/);
    assert.match(be,/function failureMarker/); assert.match(be,/ON CONFLICT \(user_id, ack_no\) DO UPDATE SET failure_reason/);
    assert.match(be,/superseded/); assert.match(be,/'free-' \+ clientKey/);
    assert.match(be,/refundFailedFilingOrder/); // owner decided 2026-12-18: proven failure refunds (see failed-filing-refund tests)
  });
});
describe('#12 phone',()=>{
  it('+880/00880/Bengali fold exact, different stays different',()=>{
    const m=fe.match(/function normalizePhoneBd\(v\) \{[\s\S]*?\n\}/); assert.ok(m);
    const bnDigits=s=>String(s||'').replace(/[০-৯]/g,d=>String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
    const f=eval('('+m[0].replace('function normalizePhoneBd','function')+')');
    for(const v of ['01712345678','+8801712345678','8801712345678','008801712345678','+880 1712-345678','০১৭১২৩৪৫৬৭৮','+৮৮০১৭১২৩৪৫৬৭৮','88001712345678'])
      assert.equal(f(v),'01712345678',v);
    assert.notEqual(f('+8801812345678'),'01712345678');
    assert.equal(/^01\d{9}$/.test(f('0171234567')),false);
    assert.equal((fe.match(/normalizePhoneBd\(/g)||[]).length>=7,true,'all collection sites');
  });
});
describe('#13 Form-1 index',()=>{
  it('corrupt backed up not lost; atomic; history kept',()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ga13-'));
    const idx=path.join(dir,'originals-index.json');
    const o=new OriginalFetcher({browserManager:{},solve2:{},indexFile:idx,originalsDir:dir,archiveDir:dir});
    assert.equal(o.saveRec('111',{appId:'111'}),true);
    assert.equal(o.saveRec('222',{appId:'222'}),true);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(idx,'utf8'))).sort(),['111','222']);
    fs.writeFileSync(idx,'{corrupt history 111 222');
    assert.equal(o.saveRec('333',{appId:'333'}),true);
    const bak=fs.readdirSync(dir).filter(x=>x.includes('.corrupt-'));
    assert.equal(bak.length,1); assert.match(fs.readFileSync(path.join(dir,bak[0]),'utf8'),/111 222/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(idx,'utf8'))),['333']);
    assert.equal(fs.readdirSync(dir).some(x=>x.includes('.tmp-')),false);
    fs.rmSync(dir,{recursive:true,force:true});
  });
});
describe('#18/#19',()=>{
  it('no parent names in log; generic env cannot enable direct path',()=>{
    const sh=fs.readFileSync(path.join(__dirname,'..','services/StepHandler.js'),'utf8');
    assert.doesNotMatch(sh,/S3-FATHER-VALUES/); assert.match(sh,/S3-PARENT-VALUES/);
    for(const v of ['on','1','true','yes','enabled','ON','']) assert.equal(isHttpPathEnabled({BDRIS_HTTP_PATH:v}),false,v);
    assert.equal(isHttpPathEnabled({}),false);
    assert.equal(isHttpPathEnabled({BDRIS_HTTP_PATH:'enable-broken-direct-path-i-accept-the-risk'}),true);
  });
});
