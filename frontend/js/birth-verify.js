(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const digits = value => value.replace(/[০-৯]/g, c => String('০১২৩৪৫৬৭৮৯'.indexOf(c)));
  let attempt, challenge, fee, busy = false;
  const note = text => { el('notice').textContent = text; };
  const price = () => 'সফল হলে সেবা ফি ৳' + fee.toLocaleString('bn-BD');
  function resetCaptcha() {
    challenge = null;
    el('challenge').hidden = true;
    el('picture').removeAttribute('src');
    el('answer').value = '';
    el('answer').required = false;
  }
  function render(data) {
    for (const node of el('report').querySelectorAll('[data-key]')) {
      node.textContent = data[node.dataset.key] || '—';
    }
    el('save').hidden = el('report').hidden = false;
    el('get').hidden = true;
    note('রিপোর্ট তৈরি হয়েছে। PDF সেভের জন্য A4 বেছে নিয়ে Headers and footers বন্ধ রাখুন।');
    el('report').scrollIntoView?.({block:'start'});
  }
  el('save').onclick = async () => {
    if (el('report').hidden) return;
    if (document.fonts) await document.fonts.ready;
    const images = [...el('report').querySelectorAll('img')];
    try {
      await Promise.all(images.map(image => image.decode()));
    } catch {
      note('ছবি লোড হয়নি। সংযোগ দেখে আবার PDF সেভ করুন। নতুন করে তথ্য আনতে হবে না।');
      return;
    }
    window.print();
  };
  el('resetLookup').onclick = () => location.reload();
  el('lookup').onsubmit = async event => {
    event.preventDefault();
    if (!fee || busy || !el('report').hidden) return;
    const brn = digits(el('reg').value);
    const dob = el('dob').value;
    if (!attempt) attempt = {brn, dob, nonce: crypto.randomUUID()};
    busy = el('get').disabled = el('identity').disabled = el('resetLookup').disabled = true;
    const captcha = digits(el('answer').value.trim());
    const body = {...attempt, ...(challenge ? {challenge, captcha} : {})};
    resetCaptcha();
    note('তথ্য আনা হচ্ছে…');
    try {
      const response = await ABC.api('/birth-verify/api/sanad', {
        method:'POST', body, skip503Retry:true, retryNetwork:false, timeout:55000
      });
      const result = await response.json();
      if (response.ok && result.challenge && result.image) {
        challenge = result.challenge;
        el('picture').src = result.image;
        el('challenge').hidden = false;
        el('answer').required = true;
        el('answer').focus();
        note((result.wrong ? 'ক্যাপচা মেলেনি। ' : '') + 'ছবি দেখে ক্যাপচা লিখুন। ' + price());
      } else if (response.ok && result.success && result.idempotency_key &&
          result.data?.brn === brn && result.data.dob === dob.split('-').reverse().join('/')) {
        render(result.data);
      } else {
        note(result.message || 'মিলযুক্ত তথ্য পাওয়া যায়নি।');
      }
    } catch {
      note('ফলাফল নিশ্চিত হয়নি। নতুন অনুসন্ধানের আগে লেনদেন দেখুন।');
    } finally {
      busy = el('get').disabled = el('resetLookup').disabled = false;
      el('resetLookup').hidden = false;
    }
  };
  async function init() {
    try {
      const response = await ABC.api('/services');
      if (!response.ok) throw Error();
      const service = (await response.json()).services.find(s => s.engine_id === 'birth-verify' && s.open === true);
      fee = Number(service?.price);
      if (!(fee > 0)) { fee = 0; throw Error(); }
      note(price());
      el('get').disabled = false;
    } catch { note('সেবাটি বন্ধ অথবা ফি পাওয়া যায়নি।'); }
  }
  init();
})();
