'use strict';
/* New everify design: body shape, premium errors, report mapping.
   Run: node --test engines/birth-final/tests/new-verify.test.js */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { fetchAltchaChallenge, buildVerificationBody, isPdfBuffer, cleanVerifyError, mapReportText, extractPdfTextJs, extractPdfTextPdfjs, pdfStructureDiag } = require('../new-verify');

describe('buildVerificationBody', () => {
  it('new-design fields, date normalized', () => {
    assert.deepStrictEqual(
      buildVerificationBody({ brn: '20001112223334445', dob: '02-10-2022', nameEn: 'Test Child', mobileNo: '01000000000', altcha: 'PAYLOAD' }),
      { recordType: 'BIRTH', accountType: 'BANGLADESH', accountNo: '20001112223334445', date: '2022-10-02', nameEn: 'Test Child', mobileNo: '01000000000', altcha: 'PAYLOAD' });
  });
  it('slash date', () => {
    assert.strictEqual(buildVerificationBody({ dob: '02/10/2022' }).date, '2022-10-02');
  });
});

describe('cleanVerifyError', () => {
  it('no record -> one Bengali line', () => {
    const r = cleanVerifyError(400, { message: 'No record found' });
    assert.strictEqual(r.code, 'BDRIS_NO_RECORD');
    assert.ok(!/No record/.test(r.error));
  });
  it('altcha rejection -> retick line', () => {
    assert.strictEqual(cleanVerifyError(400, { message: 'Invalid altcha' }).code, 'ALTCHA_INVALID');
  });
  it('field error surfaces verbatim', () => {
    assert.strictEqual(cleanVerifyError(400, { fieldErrors: { mobileNo: 'Mobile Number is required.' } }).error,
      'Mobile Number is required.');
  });
});

describe('isPdfBuffer', () => {
  it('pdf magic only', () => {
    assert.ok(isPdfBuffer(Buffer.from('%PDF-1.7 x')));
    assert.ok(!isPdfBuffer(Buffer.from('{"message":"No record found"}')));
  });
});

describe('mapReportText', () => {
  it('bilingual table maps, entry floor kept', () => {
    const text = [
      'Birth Verification Report', 'Information (English)', 'Information (Bangla)',
      'Name', 'Test Child', 'টেস্ট শিশু',
      'Sex', 'Male', 'পুরুষ',
      "Father's Name", 'Father En', 'পিতা বাংলা',
      "Mother's Name", 'Mother En', 'মাতা বাংলা',
      'Place of Birth', 'Dhaka', 'ঢাকা',
      'Permanent Address', 'Address En', 'ঠিকানা বাংলা',
      'Date of Registration', '05-10-2022',
      'Registration Place', 'Office En', 'অফিস বাংলা',
    ].join('\n');
    const d = mapReportText(text, { brn: '20001112223334445', dob: '02-10-2022', nameEn: 'Test Child' });
    assert.strictEqual(d.brn, '20001112223334445');
    assert.strictEqual(d.nameBn, 'টেস্ট শিশু');
    assert.strictEqual(d.sex, 'Male');
    assert.strictEqual(d.fatherNameEn, 'Father En');
    assert.strictEqual(d.motherNameBn, 'মাতা বাংলা');
    assert.strictEqual(d.placeOfBirthEn, 'Dhaka');
    assert.strictEqual(d.permanentAddressBn, 'ঠিকানা বাংলা');
    assert.strictEqual(d.registrationDate, '05-10-2022');
    assert.strictEqual(d.office2, 'Office En');
  });
  it('empty text keeps entry values', () => {
    const d = mapReportText('', { brn: '1'.repeat(17), dob: '01-01-2000', nameEn: 'A B' });
    assert.strictEqual(d.nameEn, 'A B');
    assert.strictEqual(d.brn.length, 17);
  });

  it('inline label: value layout maps', () => {
    const text = ['Name: Test Child', 'Sex: Female', "Father's Name: Father En", 'Registration Place: Office En'].join('\n');
    const d = mapReportText(text, { brn: '2'.repeat(17), dob: '01-01-2020', nameEn: '' });
    assert.strictEqual(d.nameEn, 'Test Child');
    assert.strictEqual(d.sex, 'Female');
    assert.strictEqual(d.fatherNameEn, 'Father En');
    assert.strictEqual(d.office2, 'Office En');
  });
  it('pure-JS PDF fallback extracts Tj text', () => {
    const zlib = require('zlib');
    const content = 'BT (Name) Tj (Test Child) Tj (Sex) Tj (Male) Tj ET';
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj<</Length ' + content.length + '>>stream\n'),
      zlib.deflateSync(Buffer.from(content)), Buffer.from('\nendstream endobj %%EOF')]);
    const text = extractPdfTextJs(pdf);
    assert.ok(text.includes('Test Child'));
    const d = mapReportText(text, { brn: '2'.repeat(17), dob: '01-01-2020', nameEn: '' });
    assert.strictEqual(d.sex, 'Male');
  });
});

describe('engine child lifecycle (orphan/diag fix)', () => {
  const fs = require('fs'); const path = require('path');
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const srv = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'backend', 'server.js'), 'utf8');
  it('adapter exports stop and forwards verify diag to journal', () => {
    assert.ok(/async function stop\(\)/.test(idx));
    assert.ok(idx.includes('birth-verify-(map|diag)'));
    assert.ok(/module\.exports = \{[^}]*stop/.test(idx));
  });
  it('backend shutdown stops birth engine child', () => {
    assert.ok(srv.includes('let bdrisEngine = null;'));
    assert.ok(srv.includes('bdrisEngine.stop()'));
  });
});

describe('pdf extraction robustness (textLen=0 live diag)', () => {
  const zlib = require('zlib');
  function synthPdf(content, dictExtra) {
    const stream = zlib.deflateSync(Buffer.from(content));
    return Buffer.concat([
      Buffer.from('%PDF-1.5\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
        '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n' +
        '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n' +
        '4 0 obj<</Length ' + stream.length + '/Filter/FlateDecode' + (dictExtra || '') + '>>stream\n'),
      stream, Buffer.from('\nendstream endobj\n%%EOF')]);
  }
  it('diag counts streams/tj/fonts/images, no values', () => {
    const pdf = synthPdf('BT /F1 12 Tf (Name) Tj (Test Child) Tj ET');
    const dg = pdfStructureDiag(pdf);
    assert.strictEqual(dg.streams, 1);
    assert.strictEqual(dg.inflated, 1);
    assert.strictEqual(dg.tj, 2);
    assert.strictEqual(dg.type1, 1);
    assert.strictEqual(dg.images, 0);
    assert.ok(dg.filters.includes('FlateDecode'));
    assert.ok(!JSON.stringify(dg).includes('Test Child'));
  });
  it('image-only shape: tj=0 images>=1 in diag', () => {
    const pdf = Buffer.from('%PDF-1.5\n1 0 obj<</Subtype/Image/Width 10/Height 10/Filter/DCTDecode/Length 4>>stream\nxxxx\nendstream endobj %%EOF');
    const dg = pdfStructureDiag(pdf);
    assert.strictEqual(dg.tj, 0);
    assert.strictEqual(dg.images, 1);
  });
  it('pdfjs extracts row-wise text when dep present', async (t) => {
    try { require.resolve('pdfjs-dist/package.json'); } catch (_) { t.skip('pdfjs-dist not installed'); return; }
    // Synthetic object-stream PDF (pdf-lib useObjectStreams): the
    // shape the hand-rolled JS extractor garbles/misses.
    const pdf = Buffer.from('JVBERi0xLjcKJYGBgYEKCjYgMCBvYmoKPDwKL0ZpbHRlciAvRmxhdGVEZWNvZGUKL0xlbmd0aCAxNjEKPj4Kc3RyZWFtCnicjZC9CsJQDIX3PEVmQcxN83dBHLQFBxfhvoBIFUWHivj8VsVFLJSsh+87OR0sCxC+7naE2bq9PNr7ab+bOuWQII+MibEcgAXLBtI7mlAJnQjLFeZillwsTJ3ZvWKSxpLVpgssZygTaApsoRsyZRe2YLX4a2IaUJGoNeMUPYOCNIcNPWP+MWjVs2NscSWxzOSDxb9YqftFVj+LPAHW+FOQCmVuZHN0cmVhbQplbmRvYmoKCjcgMCBvYmoKPDwKL0ZpbHRlciAvRmxhdGVEZWNvZGUKL1R5cGUgL09ialN0bQovTiA1Ci9GaXJzdCAyNgovTGVuZ3RoIDM5Mwo+PgpzdHJlYW0KeJzVUk1rGzEQvetXzLE9FM3K+gzG4NjeFkpoSAIpLT1sdoXZEqSyK4f033dm14kJaei5iEGaeW+kGc2rAEGB1rAA50GDWSgw4IKB5VLIm9+/IsjLZh9HIT/33QjfiYNwBT+E3ORDKlCJ1UqcuJumNPd5L+YkqJj8xLgccndo4wDLelfXiA4RrSaziGpL+4YskCnyCVOezmROH41iboG4WBNWz2bdnMP4xDXH/B3txLXM2c5c7Wf/+V1+azffof5VT1gJeZG7bVMivNueKVS2UkpXFk0Vvr2n7xhiU/L/29xUf5/Tmx2+mDOPl4c8RNbANGV5Fcd8GFoaO/PqTAgfPsX7h1j6tvngMHiq0/lAGptSTlhwWlmvjPWvMf4vjyZ4+7c8g9oGhe6IUZny65e7n7Gdnmd391g+Xhfuaw5w7CJ2fXOeH0nRSMuQ4r1WrOt1Srmw0ieNp0IdsmePun/xDdykkNeHuzK5HKyEPG/GOLV/qpOKSG3u+rQHedundRr7pwDf+AfeYdtqCmVuZHN0cmVhbQplbmRvYmoKCjggMCBvYmoKPDwKL1NpemUgOQovUm9vdCAyIDAgUgovSW5mbyAzIDAgUgovRmlsdGVyIC9GbGF0ZURlY29kZQovVHlwZSAvWFJlZgovTGVuZ3RoIDQxCi9XIFsgMSAyIDIgXQovSW5kZXggWyAwIDkgXQo+PgpzdHJlYW0KeJwVxLERACAMA7G3wx0t+2/ICjQJViGg22xISk6Vljgg3s8XBmQtBC4KZW5kc3RyZWFtCmVuZG9iagoKc3RhcnR4cmVmCjc0NQolJUVPRg==', 'base64');
    const text = await extractPdfTextPdfjs(pdf);
    assert.ok(text.includes("Father's Name"), text);
    assert.ok(text.includes('Father En'), text);
  });
});

describe('fetchAltchaChallenge', () => {
  const resp = (status, body, ctype='application/json') => ({ ok: status<300, status, headers:{get:()=>ctype}, json: async()=>body });
  it('503 HTML twice -> BDRIS_DOWN one line + diag, no values', async () => {
    const logs=[]; let n=0;
    const out = await fetchAltchaChallenge({ base:'https://everify.bdris.gov.bd', ua:'x', sleep:async()=>{}, log:l=>logs.push(l),
      fetchImpl: async()=>{n++; return resp(503,null,'text/html');} });
    assert.strictEqual(n,2); assert.strictEqual(out.code,'BDRIS_DOWN');
    assert.ok(out.error.includes('down')); assert.ok(logs[0].includes('status=503'));
    assert.ok(logs[0].includes('host=everify.bdris.gov.bd'));
  });
  it('retry succeeds', async () => {
    let n=0;
    const out = await fetchAltchaChallenge({ base:'https://everify.bdris.gov.bd', ua:'x', sleep:async()=>{}, log:()=>{},
      fetchImpl: async()=> (++n===1 ? resp(503,null,'text/html') : resp(200,{challenge:'c',salt:'s',signature:'g'})) });
    assert.strictEqual(out.ok,true); assert.strictEqual(out.challenge.challenge,'c');
  });
  it('network fail -> unreachable diag err code only', async () => {
    const logs=[];
    const out = await fetchAltchaChallenge({ base:'https://everify.bdris.gov.bd', ua:'x', sleep:async()=>{}, log:l=>logs.push(l),
      fetchImpl: async()=>{ const e=new Error('x'); e.cause={code:'ECONNRESET'}; throw e; } });
    assert.strictEqual(out.code,'BDRIS_UNREACHABLE'); assert.ok(logs[0].includes('ECONNRESET'));
  });
});
