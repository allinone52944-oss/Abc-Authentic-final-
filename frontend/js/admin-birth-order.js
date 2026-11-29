(function () {
'use strict';

window.openBirthOrderSettings = function(service, helpers) {
  const { esc, documentCountField, fld, modal, parseDocsInput, v, show, closeModal, docLabel, birthRateFields } = helpers;

  function edit() {
    const sections = ['male','female'].map(key => {
      const option = service.birth_options[key];
      const label = key === 'male' ? 'ছেলে' : 'মেয়ে';
      const prefix = 'birth_' + key;
      return '<fieldset style="border:1px solid #d4e4dc;border-radius:12px;margin:0 0 12px;padding:12px;">' +
        '<legend style="font-weight:700;padding:0 5px;">' + label + '</legend>' +
        '<div class="field"><label for="' + prefix + '_price">সাধারণ ফি (৳)</label>' +
        '<input id="' + prefix + '_price" type="number" min="0" max="9999999999.99" step="0.01" value="' + esc(String(option.price)) + '"></div>' +
        '<label style="display:flex;gap:8px;margin-bottom:12px;"><input type="checkbox" id="' + prefix + '_open" data-current="' +
        option.orders_open + '"' + (option.orders_open ? ' checked' : '') + '> অর্ডার গ্রহণ চালু</label>' +
        (key === 'female' ? birthRateFields(option) : '') +
        '<details><summary>ডকুমেন্ট সেটিং</summary>' +
        documentCountField(prefix + '_count', option.manual_doc_count) +
        fld('প্রয়োজনীয় ফাইলের নাম (কমা দিয়ে)', 'text', prefix + '_docs', (option.documents_required || []).map(docLabel).join(', ')) +
        '</details></fieldset>';
    }).join('');
    modal('নতুন জন্ম নিবন্ধন · ফি ও অর্ডার সেটিং', sections +
      '<button type="button" class="btn" id="birthOptionsSave" style="width:100%;">পরিবর্তন সংরক্ষণ করুন</button>');
    const button = document.getElementById('birthOptionsSave');
    button.addEventListener('click', () => save(service.id, button));
  }

  async function save(id, button) {
    const options = {};
    for (const key of ['male','female']) {
      const prefix = 'birth_' + key;
      const price = document.getElementById(prefix + '_price');
      const count = document.getElementById(prefix + '_count');
      if (price.value === '' || !price.validity.valid || count.value === '' || !count.validity.valid) {
        alert('সাধারণ ফি ও ডকুমেন্ট সংখ্যা সঠিকভাবে লিখুন।');
        return;
      }
      const open = document.getElementById(prefix + '_open');
      options[key] = { price:Number(price.value), doc_count:Number(count.value),
        open:open.checked === (open.dataset.current === 'true') ? null : open.checked,
        documents:parseDocsInput(v(prefix + '_docs')) };
    }
    const rateFields = [...document.querySelectorAll('[data-birth-rate-year]')];
    const rates = Object.fromEntries(rateFields.filter(field => field.value !== '').map(field =>
      [field.dataset.birthRateYear, Number(field.value)]));
    if (!rateFields.every(field => field.validity.valid) || !ManualBirthOrder.validateRates(rates)) {
      alert('জন্মসালের ফি সঠিকভাবে লিখুন।');
      return;
    }
    options.female.rates = rates;
    button.disabled = true;
    try {
      const result = await ABC.api('/admin/services/' + encodeURIComponent(id) + '/birth-options', {
        method:'PUT', body:{options},
      });
      if (!result.ok) { alert('ফি সংরক্ষণ হয়নি। আবার চেষ্টা করুন।'); return; }
      closeModal(); show('services');
    } catch (_) {
      alert('সংযোগে সমস্যা হয়েছে। ফি আবার যাচাই করুন।');
    } finally {
      button.disabled = false;
    }
  }

  edit();
};
})();
