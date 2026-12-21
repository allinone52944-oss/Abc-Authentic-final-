(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const form = byId('lookupForm');
  let options = {};
  const radios = [...form.querySelectorAll('[name="product"]')];
  const selected = () => radios.find(radio => radio.checked)?.value || 'cell';
  const priceFor = type => options[type]?.price ?? null;
  if (new URLSearchParams(location.search).get('type') === 'cid') radios.find(radio => radio.value === 'cid').checked = true;
  let busy = false;
  let attempt = null;
  let copyText = '';
  let copyVersion = 0;

  function resetCopy() {
    copyVersion++;
    copyText = '';
    byId('copyLabel').textContent = 'সব তথ্য কপি করুন';
    byId('copyStatus').textContent = '';
  }

  byId('copyResult').addEventListener('click', async () => {
    if (!copyText || byId('result').hidden) return;
    const value = copyText;
    const version = copyVersion;
    try {
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        const field = document.createElement('textarea');
        field.value = value;
        field.style.position = 'fixed';
        field.style.opacity = '0';
        document.body.appendChild(field);
        try {
          field.select();
          if (!document.execCommand('copy')) throw new Error();
        } finally {
          field.remove();
          byId('copyResult').focus();
        }
      }
      if (version !== copyVersion) return;
      byId('copyLabel').textContent = 'কপি হয়েছে ✓';
      byId('copyStatus').textContent = 'সব তথ্য কপি হয়েছে।';
    } catch {
      if (version !== copyVersion) return;
      byId('copyLabel').textContent = 'আবার কপি করুন';
      byId('copyStatus').textContent = 'কপি করা যায়নি। আবার চেষ্টা করুন।';
    }
  });
  const messages = {
    SERVICE_UNAVAILABLE: 'সেবাটি বর্তমানে বন্ধ রয়েছে।',
    PRICE_CHANGED: 'সেবা চার্জ বদলেছে। নতুন মূল্য দেখে আবার চেষ্টা করুন।',
    INSUFFICIENT_BALANCE: 'পর্যাপ্ত ব্যালেন্স নেই।',
    NO_LOCATION: 'বৈধ টাওয়ার লোকেশন পাওয়া যায়নি। সাইটের চার্জ কাটেনি।',
    PROVIDER_RESPONSE_UNCONFIRMED: 'তথ্যদাতার উত্তর নিশ্চিত হয়নি। সাইটের চার্জ কাটেনি।',
    LOOKUP_BUSY: 'আগের অনুরোধ চলছে।',
    INVALID_INPUT: 'সেল টাওয়ারের পরিচিতি সঠিকভাবে লিখুন।',
  };
  const message = text => {
    byId('error').textContent = text;
    byId('error').hidden = !text;
  };
  function sync() {
    const price = priceFor(selected());
    byId('inputs').disabled = byId('lookup').disabled = busy || price === null;
    for (const radio of radios) {
      radio.disabled = busy;
      const quote = priceFor(radio.value);
      byId('quote-' + radio.value).textContent = quote === null ? 'বর্তমানে বন্ধ' : '৳' + new Intl.NumberFormat('bn-BD').format(quote);
    }
    byId('price').textContent = price === null ? '—' : '৳' + new Intl.NumberFormat('bn-BD').format(price);
    byId('lookup').textContent = busy ? 'অনুসন্ধান চলছে…' : 'টাওয়ার খুঁজুন';
  }
  async function load() {
    busy = true;
    sync();
    try {
      const response = await ABC.api('/cell-location/options');
      if (response.status === 401) {
        location.replace('/login.html?next=' + encodeURIComponent(location.pathname));
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.json();
      options = Object.fromEntries((data.options || []).filter(option => Number.isFinite(option.price) && option.price > 0).map(option => [option.type, option]));
      if (priceFor(selected()) === null) message(messages.SERVICE_UNAVAILABLE);
    } catch {
      options = {};
      message('সেবা চার্জ আনা যায়নি।');
    } finally {
      busy = false;
      sync();
    }
  }
  // Import a single, explicitly labelled cell record from the user's own device.
  function parseTower(text) {
    const fields = {};
    const aliases = { MCC: 'mcc', MNC: 'mnc', LAC: 'lac', TAC: 'lac', 'LAC/TAC': 'lac', CID: 'cid', CI: 'cid', ECI: 'cid', 'CELL ID': 'cid', RADIO: 'radio', NETWORK: 'radio' };
    for (const line of text.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = /^\s*([a-z /]+)\s*[:=]\s*(.+?)\s*$/i.exec(line);
      if (!match) return null;
      const field = aliases[match[1].trim().toUpperCase().replace(/\s*\/\s*/g, '/')];
      if (!field || Object.hasOwn(fields, field)) return null;
      fields[field] = match[2];
    }
    const radioNames = { GSM: 'gsm', '2G': 'gsm', UMTS: 'umts', WCDMA: 'umts', '3G': 'umts', LTE: 'lte', '4G': 'lte', CDMA: 'cdma' };
    const mnc = /^\d{1,2}$/.test(fields.mnc || '') ? fields.mnc.padStart(2, '0') : '';
    const radio = radioNames[fields.radio?.toUpperCase()];
    if (fields.mcc !== '470' || !['01', '02', '03', '04', '07'].includes(mnc)
        || !radio || !/^\d{1,5}$/.test(fields.lac || '') || Number(fields.lac) > 65535
        || !/^\d{1,10}$/.test(fields.cid || '') || Number(fields.cid) > 268435455) return null;
    return { mnc, radio, lac: String(Number(fields.lac)), cid: String(Number(fields.cid)) };
  }

  byId('applyTower').addEventListener('click', () => {
    if (busy || priceFor(selected()) === null) return;
    const input = parseTower(byId('towerImport').value);
    if (!input) {
      byId('towerImportStatus').textContent = 'একটি সেলের MCC 470, MNC, LAC/TAC, CID ও সমর্থিত Radio সঠিকভাবে লিখুন।';
      return;
    }
    for (const [id, value] of Object.entries(input)) byId(id).value = value;
    byId('towerImport').value = '';
    byId('towerImportStatus').textContent = 'তথ্য ফর্মে বসেছে। মিলিয়ে দেখে টাওয়ার খুঁজুন চাপুন।';
    form.dispatchEvent(new Event('input', { bubbles: true }));
  });

  form.addEventListener('input', event => {
    if (event.target === byId('towerImport')) {
      byId('towerImportStatus').textContent = '';
      return;
    }
    attempt = null;
    resetCopy();
    byId('result').hidden = true;
    message(priceFor(selected()) === null ? messages.SERVICE_UNAVAILABLE : '');
    sync();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const type = selected();
    const price = priceFor(type);
    if (busy || price === null) return;
    const input = Object.fromEntries(['mnc', 'lac', 'cid', 'radio'].map(id => [id, byId(id).value.trim()]));
    attempt ||= { idempotencyKey: crypto.randomUUID(), price };
    busy = true;
    sync();
    message('');
    resetCopy();
    byId('result').hidden = true;
    try {
      const response = await ABC.api('/cell-location/lookup', {
        method: 'POST', body: { ...input, type, ...attempt }, timeout: 35000, retryNetwork: false,
      });
      const data = await response.json();
      if (!response.ok) {
        message(messages[data.error] || 'অনুসন্ধান সম্পন্ন হয়নি। একই তথ্য দিয়ে আবার চেষ্টা করুন।');
        if (data.error === 'PRICE_CHANGED') {
          attempt = null;
          await load();
        }
        return;
      }
      const r = data.result;
      if (!Number.isFinite(r?.latitude) || !Number.isFinite(r?.longitude)) throw new Error();
      byId('operator').textContent = r.operator + ' · ' + r.radio.toUpperCase();
      byId('address').textContent = r.address || 'ঠিকানা পাওয়া যায়নি';
      byId('accuracy').textContent = r.accuracy === null ? 'মিটারে তথ্য পাওয়া যায়নি' : r.accuracy + ' মিটার';
      for (const [id, value] of [['area', r.area], ['level', r.addressLevel], ['detail', r.detail]]) {
        byId(id).textContent = value || '';
        byId(id).hidden = byId(id + '-label').hidden = !value;
      }
      byId('coordinates').textContent = r.latitude + ', ' + r.longitude;
      byId('google').href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(r.latitude + ',' + r.longitude);
      byId('osm').href = 'https://www.openstreetmap.org/?mlat=' + r.latitude + '&mlon=' + r.longitude + '#map=15/' + r.latitude + '/' + r.longitude;
      const details = [...byId('result').querySelectorAll('.cell-details dt')]
        .filter(label => !label.hidden && !label.nextElementSibling.hidden)
        .map(label => label.textContent + ': ' + label.nextElementSibling.textContent);
      copyText = [
        type === 'cid' ? 'CID Location Search' : 'Cell Location',
        byId('resultTitle').textContent,
        byId('operator').textContent,
        ...details,
        'Google Maps: ' + byId('google').href,
        'OpenStreetMap: ' + byId('osm').href,
      ].join('\n');
      byId('result').hidden = false;
      byId('result').focus();
    } catch {
      message('সংযোগে সমস্যা হয়েছে। একই তথ্য রেখে আবার চেষ্টা করুন।');
    } finally {
      busy = false;
      sync();
    }
  });
  load();
})();
