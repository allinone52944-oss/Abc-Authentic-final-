(() => {
  'use strict';
  const el=id=>document.getElementById(id);
  const dialog=el('sanadDialog'), answer=el('sanadAnswer'), send=el('sanadSend'), status=el('sanadStatus');
  let attempt,challenge='',pending=false;
  function clearChallenge(){
    challenge='';
    answer.value='';
    el('sanadChallenge').hidden=true;
    el('sanadImage').removeAttribute('src');
    send.textContent='তথ্য আনুন';
  }
  el('sanadOpen').addEventListener('click',()=>{
    if(pending||S.record||S.manual||S.captchaPending||S.verifyUnconfirmed||S.creating)return;
    const {brn,dob}=syncEntryToRecord();
    if(!/^\d{17}$/.test(brn)||!dob)return showErr('১৭ সংখ্যার জন্ম নিবন্ধন নম্বর ও সঠিক জন্মতারিখ দিন।');
    if(attempt?.brn!==brn||attempt?.dob!==dob){
      attempt={brn,dob,nonce:crypto.randomUUID()};
      clearChallenge();
    }
    clearResultMessage();
    el('sanadFee').textContent=el('priceText').textContent;
    el('sanadIdentity').textContent='নিবন্ধন •••• '+bn(brn.slice(-4));
    status.textContent='';
    status.className='';
    dialog.showModal();
  });
  el('sanadClose').onclick=()=>{if(!pending)dialog.close();};
  dialog.addEventListener('cancel',e=>{if(pending)e.preventDefault();});
  el('sanadRefresh').onclick=()=>{
    if(pending||!challenge)return;
    clearChallenge();
    el('sanadForm').requestSubmit(send);
  };
  el('sanadForm').addEventListener('submit',async e=>{
    e.preventDefault();
    if(pending||!dialog.open||S.record||!attempt)return;
    status.className='problem';
    const captcha=asciiDigits(answer.value.trim());
    if(challenge&&!/^[a-z0-9]{1,16}$/i.test(captcha)){
      status.textContent='ছবির অক্ষর ও সংখ্যা লিখুন।';answer.focus();return;
    }
    pending=true;
    dialog.dataset.busy='true';
    status.className='';
    el('sanadRefresh').disabled=true;
    send.disabled=answer.disabled=el('sanadClose').disabled=true;
    status.textContent='তথ্য আনা হচ্ছে…';
    try{
      const r=await ABC.api(API+'/api/sanad',{method:'POST',body:{...attempt,...(challenge?{captcha,challenge}:{})},
        skip503Retry:true,retryNetwork:false,timeout:55000});
      const j=await r.json();
      status.className='problem';
      clearChallenge();
      if(r.ok&&j.challenge&&j.image){
        challenge=j.challenge;
        el('sanadImage').src=j.image;
        el('sanadChallenge').hidden=false;
        send.textContent='যাচাই করুন';
        status.className=j.wrong?'problem':'';
        status.textContent=j.wrong?'ক্যাপচা মেলেনি। নতুন ছবিটি দেখে লিখুন।':'ক্যাপচা দেখে নিজে লিখুন।';
        return;
      }
      if(!r.ok||!j.success||!j.data||!j.idempotency_key){
        status.textContent=j.message||'তথ্য পাওয়া যায়নি। আবার চেষ্টা করুন।';return;
      }
      const manual=snapshotManualRecordValues();
      for(const field of recordFields)if((field[2]||[field[0]]).some(k=>j.data[k]))delete manual[field[0]];
      Object.assign(S,{brn:attempt.brn,dob:attempt.dob,nameEn:j.data.nameEn||'',record:j.data,
        attemptKey:j.idempotency_key,pdf:null,editingIdentity:false,createAfterVerify:false,verifyUnconfirmed:false});
      el('brn').value=S.brn;
      el('dob').value=S.dob;
      if(S.nameEn)el('nameEn').value=S.nameEn;
      fillRecordFields(S.record);
      restoreManualRecordValues(manual);
      syncVerificationControls();
      dialog.close();
      hideFailReceipt();
      showOk('BD-X থেকে তথ্য এসেছে। ফাঁকা ঘরগুলো পূরণ করে সনদ তৈরি করুন।');
      loadBirthRecent();
      ABC.api('/auth/me').then(r=>r.ok?r.json():null).then(d=>showWalletBalance(d?.user)).catch(()=>{});
    }catch{
      status.className='problem';
      clearChallenge();
      status.textContent='উত্তর নিশ্চিত করা যায়নি। আবার চেষ্টা করার আগে আমার কাজ ও ব্যালেন্স দেখুন।';
    }finally{
      pending=false;
      dialog.dataset.busy='false';
      el('sanadRefresh').disabled=false;
      send.disabled=answer.disabled=el('sanadClose').disabled=false;
      if(challenge)answer.focus();
    }
  });
})();
