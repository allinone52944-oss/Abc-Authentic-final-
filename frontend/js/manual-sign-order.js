(function (root) {
  'use strict';
  const date = typeof module !== 'undefined' && module.exports
    ? require('./manual-birth-order') : root.ManualBirthOrder;
  const types = { auto: 'অটো শনাক্ত', nid: 'এনআইডি নম্বর', voter: 'ভোটার নম্বর', slip: 'ফরম বা স্লিপ নম্বর' };
  const fields = [
    { name: 'sign_number_type', label: 'নম্বরের ধরন' },
    { name: 'sign_number', label: 'নম্বর' },
    { name: 'sign_birth_date', label: 'জন্ম তারিখ' },
  ];

  function normalize(data) {
    if (data?.sign_mode === 'address' || (data?.sign_mode == null && typeof data?._manual_form === 'string')) {
      const details = typeof data._manual_form === 'string' ? data._manual_form.trim() : '';
      return details ? { data: { sign_mode: 'address', _manual_form: details } } : { error: 'SIGN_DETAILS_REQUIRED' };
    }
    if (data?.sign_mode !== 'number' || typeof data.sign_number_type !== 'string'
      || !Object.hasOwn(types, data.sign_number_type)) return { error: 'SIGN_TYPE_REQUIRED' };
    const number = typeof data.sign_number === 'string'
      ? data.sign_number.trim().replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6)).replace(/\s+/g, '')
      : '';
    const nid = /^(?:\d{10}|\d{13}|\d{17})$/.test(number);
    const type = data.sign_number_type;
    if (!number || number.length > 40 || (type === 'nid' && !nid)
      || (type === 'voter' && !/^\d+$/.test(number))
      || !/^(?=.*\d)[a-z0-9]+(?:[-/][a-z0-9]+)*$/i.test(number)) {
      return { error: 'SIGN_NUMBER_INVALID' };
    }
    if (data.sign_birth_date != null && typeof data.sign_birth_date !== 'string') return { error: 'SIGN_BIRTH_DATE_INVALID' };
    const birthDate = data.sign_birth_date?.trim() || '';
    if (birthDate && !date.birthYear(birthDate)) return { error: 'SIGN_BIRTH_DATE_INVALID' };
    return { data: {
      sign_mode: 'number',
      sign_number_type: type === 'auto' && nid ? 'nid' : type,
      sign_number: number,
      sign_birth_date: birthDate,
    } };
  }

  const api = { types, fields, normalize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ManualSignOrder = api;
})(typeof window !== 'undefined' ? window : null);
