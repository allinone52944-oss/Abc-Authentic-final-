(function (root) {
  'use strict';
  const birth = typeof module !== 'undefined' && module.exports
    ? require('./manual-birth-order') : root.ManualBirthOrder;
  const sign = typeof module !== 'undefined' && module.exports
    ? require('./manual-sign-order') : root.ManualSignOrder;
  const fields = [
    { name:'card_number_type', label:'নম্বরের ধরন' },
    { name:'card_number', label:'নম্বর', required:true },
    { name:'card_birth_date', label:'জন্ম তারিখ' },
  ];
  const legacyFields = [
    { name:'cardholder_name', label:'কার্ডধারীর পূর্ণ নাম', required:true },
    { name:'nid_number', label:'এনআইডি নম্বর', required:true, placeholder:'১০, ১৩ বা ১৭ সংখ্যা', inputmode:'numeric' },
    { name:'nid_birth_date', label:'জন্ম তারিখ', required:true, placeholder:'দিন/মাস/বছর' },
  ];
  const errorsBySignCode = {
    SIGN_TYPE_REQUIRED: { error:'CARD_TYPE_REQUIRED', field:'card_number_type' },
    SIGN_NUMBER_INVALID: { error:'CARD_NUMBER_INVALID', field:'card_number' },
    SIGN_BIRTH_DATE_INVALID: { error:'CARD_DATE_INVALID', field:'card_birth_date' },
  };
  const digits = value => value.replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6));
  const text = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : '';
  function normalizeDate(value) {
    if (typeof value !== 'string') return value;
    const written = digits(value.trim());
    const parts = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(written);
    return parts ? parts[1].padStart(2, '0') + '/' + parts[2].padStart(2, '0') + '/' + parts[3] : written;
  }
  const oldLabels = new Map([
    ['name','cardholder_name'], ['নাম','cardholder_name'],
    ['nid','nid_number'], ['nidno','nid_number'], ['nidnumber','nid_number'], ['এনআইডিনম্বর','nid_number'],
    ['dob','nid_birth_date'], ['dateofbirth','nid_birth_date'], ['জন্মতারিখ','nid_birth_date'],
  ]);

  function readDraft(raw) {
    const data = {};
    const split = /[ \t]{2,}(?=(?:name|nid(?:\s*(?:no|number))?|dob|date\s+of\s+birth|নাম|এনআইডি\s*নম্বর|জন্ম\s*তারিখ)\s*[:ঃ：-])/iu;
    for (const line of String(raw || '').split(/\r?\n/).flatMap(row => row.split(split))) {
      const pair = /^\s*([^:ঃ：-]{1,40})[:ঃ：-]\s*(.*?)\s*$/u.exec(line);
      const key = pair && oldLabels.get(pair[1].normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}]/gu, ''));
      if (key && pair[2]) data[key] = pair[2];
    }
    return data;
  }

  function normalize(input) {
    if (fields.some(field => input?.[field.name] !== undefined)) {
      const result = sign.normalize({
        sign_mode: 'number',
        sign_number_type: input.card_number_type,
        sign_number: input.card_number,
        sign_birth_date: normalizeDate(input.card_birth_date),
      });
      if (result.error) return errorsBySignCode[result.error];
      const { sign_number_type, sign_number, sign_birth_date } = result.data;
      return { data:{ card_number_type:sign_number_type, card_number:sign_number, card_birth_date:sign_birth_date } };
    }
    const data = typeof input?._manual_form === 'string' && !legacyFields.some(field => input[field.name] !== undefined)
      ? readDraft(input._manual_form) : input;
    const cardholder_name = text(data?.cardholder_name, 160);
    if (!cardholder_name) return { error:'CARD_NAME_REQUIRED', field:'cardholder_name' };
    const nid_number = digits(text(data?.nid_number, 24)).replace(/\s+/g, '');
    if (!/^(?:\d{10}|\d{13}|\d{17})$/.test(nid_number)) return { error:'CARD_NID_INVALID', field:'nid_number' };
    const nid_birth_date = normalizeDate(text(data?.nid_birth_date, 10));
    if (!birth.birthYear(nid_birth_date)) return { error:'CARD_DATE_INVALID', field:'nid_birth_date' };
    return { data:{ cardholder_name, nid_number, nid_birth_date } };
  }

  const api = { fields, legacyFields, types:sign.types, readDraft, normalize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ManualNidCardOrder = api;
})(typeof window !== 'undefined' ? window : null);
