const fs = require('fs');
const vm = require('vm');
const path = require('path');
const read = file => fs.readFileSync(path.join(__dirname,'../../../frontend',file),'utf8');
async function page() {
  const data = {brn:'20000000000000001',dob:'15/08/2000', nameEn:'Fixture'};
  const nodes = {};
  const fields = [...read('birth-verify.html').matchAll(/data-key="(\w+)"/g)].map(m => ({dataset:{key:m[1]}}));
  const el = id => nodes[id] ||= {hidden:true,focus(){},removeAttribute(){},querySelectorAll:()=>fields,value:''};
  const api = jest.fn().mockResolvedValueOnce({ok:true,json:async()=>({services:[{engine_id:'birth-verify',price:10,open:true}]})});
  vm.runInNewContext(read('js/birth-verify.js'),{document:{getElementById:el},ABC:{api},crypto:{randomUUID:()=> 'fixture-nonce-1234'}});
  await new Promise(resolve=>setImmediate(resolve));
  el('reg').value=data.brn;
  el('dob').value='2000-08-15';
  async function send(body){
    api.mockResolvedValueOnce({ok:true,json:async()=>body});
    await el('lookup').onsubmit({preventDefault(){}});
  }
  return {el,fields,api,send,data};
}
test('manual captcha, one attempt and missing values remain unspecified',async()=>{
  const {el,fields,api,send,data}=await page();
  await send({challenge:'demo',image:'fixture'});
  expect(el('report').hidden).toBe(true);
  el('answer').value='ABCD';
  await send({success:true,data,idempotency_key:'fixture'});
  expect(api.mock.calls[2][0]).toBe('/birth-verify/api/sanad');
  expect(api.mock.calls[2][1].body).toMatchObject({nonce:api.mock.calls[1][1].body.nonce,challenge:'demo',captcha:'ABCD'});
  expect(el('report').hidden).toBe(false);
  expect(fields.find(n=>n.dataset.key==='sex').textContent).toBe('—');
  expect(fields.find(n=>n.dataset.key==='nameEn').textContent).toBe('Fixture');
});
test('unmatched BRN cannot open report',async()=>{
  const {el,send,data}=await page();
  await send({success:true,data:{...data,brn:'20000000000000002'},idempotency_key:'fixture'});
  expect(el('report').hidden).toBe(true);
  expect(el('save').hidden).toBe(true);
});
test.each([
  ['20010000000000001','2001-01-12','12/01/2001','Demo A','নমুনা ক'],
  ['20020000000000002','2002-11-23','23/11/2002','Demo B','নমুনা খ']
])('all fields come from the matched API response for %s',async(brn,iso,dob,nameEn,nameBn)=>{
  const {el,fields,send}=await page();
  el('reg').value=brn;
  el('dob').value=iso;
  const data={brn,dob,nameBn,nameEn,sex:'FEMALE',office1:'Test Office',registrationDate:'01/12/2002',issuanceDate:'12/12/2012',
    fatherNameBn:'বাবা',fatherNameEn:'Father',motherNameBn:'মা',motherNameEn:'Mother',
    fatherNationalityBn:'বাংলাদেশি',motherNationalityBn:'বাংলাদেশি',fatherNationalityEn:'Bangladeshi',motherNationalityEn:'Bangladeshi'};
  await send({success:true,idempotency_key:'mock',data});
  expect(fields).toHaveLength(16);
  for(const field of fields) expect(field.textContent).toBe(data[field.dataset.key]);
  expect(el('report').hidden).toBe(false);
});
test('wrong date of birth blocks the report',async()=>{
  const {el,send,data}=await page();
  await send({success:true,idempotency_key:'mock',data:{...data,dob:'16/08/2000'}});
  expect(el('report').hidden).toBe(true);
});
