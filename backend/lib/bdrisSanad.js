'use strict';
const {randomUUID,createHash}=require('node:crypto');
const sessions=new Map(), busy=new Set();
function date(value){
  if(typeof value!=='string'||!/^(?:\d{4}[./-]\d{1,2}[./-]\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})$/.test(value.trim()))return '';
  const parts=value.trim().split(/[./-]/);
  if(parts.length!==3)return '';
  if(parts[0].length===4)parts.reverse();
  const [d,m,y]=parts.map(Number);
  if(![d,m,y].every(Number.isInteger)||y<1900||y>2100)return '';
  const t=new Date(Date.UTC(y,m-1,d));
  if(t.getUTCDate()!==d||t.getUTCMonth()!==m-1)return '';
  return [String(d).padStart(2,'0'),String(m).padStart(2,'0'),y].join('/');
}
function mapRecord(raw,brn,dob){
  if(!raw||raw.brnNo!==brn||!dob||date(raw.dateOfBirth)!==dob)return null;
  const data={brn,dob,registrationDate:date(raw.registrationDate),issuanceDate:date(raw.issuanceDate)};
  const aliases={office1:'registrationOffice',office2:'registrationOfficeAddress',sex:'gender',dobWords:'dateOfBirthWord'};
  for(const field of ['nameBn','nameEn','office1','office2','sex','dobWords','fatherNameBn','fatherNameEn',
    'motherNameBn','motherNameEn','fatherNationalityBn','fatherNationalityEn','motherNationalityBn','motherNationalityEn',
    'placeOfBirthBn','placeOfBirthEn','permanentAddressBn','permanentAddressEn','verificationCode']){
    const sources=field==='office2'?['registrationOfficeAddress','upazilaCityCorp']:[aliases[field]||field];
    for(const source of sources){
      const v=raw[source];
      if(typeof v!=='string'||v.length>500||/[<>\x00]/.test(v)||!v.trim())continue;
      const text=v.trim();
      data[field]=field==='fatherNameBn'||field==='fatherNameEn'?text.replace(/[\x60\s]+$/u,''):text;
      break;
    }
  }
  return data.nameBn||data.nameEn?data:null;
}
// Bind a charge to one account, identity and UI attempt. Do not put a BRN in wallet references.
function attempt(user,body){
  const {brn,dob,nonce}=body||{};
  if(typeof brn!=='string'||!/^\d{17}$/.test(brn)||typeof dob!=='string'||!date(dob)||
     typeof nonce!=='string'||!/^[a-zA-Z0-9-]{16,64}$/.test(nonce))return null;
  return 'sanad-'+createHash('sha256').update(JSON.stringify([user,brn,date(dob),nonce])).digest('hex').slice(0,40);
}
async function handle(req,res,next){
  if(req.method!=='POST'||req.path!=='/api/sanad')return next();
  res.set('Cache-Control','private, no-store');
  const fail=(status,message)=>res.status(status).json({success:false,message});
  const id=attempt(req.user.id,req.body);
  if(!id)return fail(400,'সঠিক নিবন্ধন নম্বর ও জন্মতারিখ দিন।');
  const key=process.env.BDX_BIRTH2_API_KEY?.trim()||process.env.BDX_NID_API_KEY?.trim();
  if(!key)return fail(503,'BD-X সেবা কনফিগার করা হয়নি।');
  const {brn,challenge,captcha}=req.body,dob=date(req.body.dob);
  if(busy.has(id))return fail(409,'আগের অনুরোধটি চলছে।');
  const url=new URL('https://api.bd-x.com/api-portal/api/birth2.php');
  url.search=new URLSearchParams({key,brn,dob:dob.split('/').reverse().join('-')});
  if(challenge||captcha){
    const saved=sessions.get(id);
    if(!saved||saved.token!==challenge||saved.until<Date.now())return fail(410,'ক্যাপচার মেয়াদ শেষ। আবার তথ্য আনুন।');
    if(typeof captcha!=='string'||!/^[a-zA-Z0-9]{1,16}$/.test(captcha))return fail(400,'ছবির অক্ষর ও সংখ্যা লিখুন।');
    sessions.delete(id);
    url.searchParams.set('captcha_key',saved.key);
    url.searchParams.set('captcha',captcha);
  }
  busy.add(id);
  try{
    const response=await fetch(url,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(45000)});
    const body=await response.json();
    const payload=body?.response||body;
    if(['captcha_required','captcha_wrong'].includes(payload?.status)){
      const image=String(payload.captcha_image||'').replace(/^data:image\/png;base64,/,'');
      if(!/^iVBORw0KGgo[A-Za-z0-9+/=]*$/.test(image)||image.length>500000||
        typeof payload.captcha_key!=='string'||!payload.captcha_key||payload.captcha_key.length>2048)
        return fail(502,'ক্যাপচা পাওয়া যায়নি। আবার চেষ্টা করুন।');
      const token=randomUUID();
      if(sessions.size>=1000)sessions.delete(sessions.keys().next().value);
      sessions.set(id,{token,key:payload.captcha_key,until:Date.now()+180000});
      setTimeout(()=>{if(sessions.get(id)?.token===token)sessions.delete(id);},180000).unref();
      return res.json({success:false,challenge:token,image:'data:image/png;base64,'+image,wrong:payload.status==='captcha_wrong'});
    }
    const data=response.ok && (!body.http_status||Number(body.http_status)===200) &&
      body.success!==false && payload?.success!==false && mapRecord(payload,brn,dob);
    if(!data)return fail(422,'BD-X থেকে মিলযুক্ত সনদের তথ্য পাওয়া যায়নি। নম্বর ও জন্মতারিখ যাচাই করুন।');
    sessions.delete(id);
    return res.json({success:true,data,idempotency_key:id});
  }catch{
    return fail(502,'BD-X থেকে উত্তর পাওয়া যায়নি।');
  }finally{busy.delete(id);}
}
module.exports={handle,attempt,mapRecord,date};
