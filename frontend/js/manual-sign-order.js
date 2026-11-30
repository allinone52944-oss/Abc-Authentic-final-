(function (root) {
  'use strict';
  const date = typeof module !== 'undefined' && module.exports
    ? require('./manual-birth-order') : root.ManualBirthOrder;
  const types = { auto: 'অটো শনাক্ত', nid: 'এনআইডি নম্বর', voter: 'ভোটার নম্বর', slip: 'ফরম বা স্লিপ নম্বর' };
  const normalizeNumber = text => text.replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6)).replace(/\s+/g, '');
  const fields = [
    { name: 'sign_number_type', label: 'নম্বরের ধরন' },
    { name: 'sign_number', label: 'নম্বর' },
    { name: 'sign_birth_date', label: 'জন্ম তারিখ' },
  ];
  const addressServiceName = 'নাম-ঠিকানা দিয়ে সাইন কপি';
  const addressFields = [
    { name:'sign_applicant_name', label:'নাম', group:'person', required:true },
    { name:'sign_father_name', label:'পিতার নাম', group:'person', required:true },
    { name:'sign_mother_name', label:'মাতার নাম', group:'person', required:true },
    { name:'sign_spouse_name', label:'স্বামী বা স্ত্রীর নাম', group:'person' },
    { name:'sign_birth_district', label:'জন্মস্থান যে জেলায়', group:'person', required:true },
    { name:'sign_voter_district', label:'জেলা', group:'voter', required:true },
    { name:'sign_voter_upazila', label:'উপজেলা', group:'voter', required:true },
    { name:'sign_voter_union', label:'ইউনিয়ন / পৌরসভা', group:'voter', required:true },
    { name:'sign_voter_ward', label:'ওয়ার্ড', group:'voter', required:true },
    { name:'sign_voter_village', label:'গ্রাম বা এলাকার নাম', group:'voter', required:true },
    { name:'sign_fellow_voter_nid', label:'একসঙ্গে ভোটার হওয়া ব্যক্তির এনআইডি নম্বর', group:'ids', nid:true },
    { name:'sign_father_nid', label:'পিতার এনআইডি নম্বর', group:'ids', nid:true },
    { name:'sign_mother_nid', label:'মাতার এনআইডি নম্বর', group:'ids', nid:true },
  ];
  const addressSample = [
    ...addressFields.filter(field => field.group === 'person').map(field => field.label + 'ঃ '),
    '', '◾ যে ঠিকানায় ভোটার',
    ...addressFields.filter(field => field.group === 'voter').map(field => field.label + 'ঃ '),
    '', '◾ সহায়ক এনআইডি নম্বর (যদি থাকে)',
    ...addressFields.filter(field => field.group === 'ids').map(field => field.label + 'ঃ '),
  ].join('\n');
  const labelKey = label => label.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]/gu, '');
  const addressLabels = new Map(addressFields.map(field => [labelKey(field.label), field]));
  const addressAliases = {
    sign_father_name:['পিতা', 'বাবার নাম'],
    sign_mother_name:['মাতা', 'মায়ের নাম'],
    sign_spouse_name:['স্বামী/স্ত্রী'],
    sign_birth_district:['জন্মস্থান কোন জেলায়'],
    sign_voter_union:['ইউনিয়ন', 'পৌরসভা'],
    sign_voter_village:['গ্রামের নাম', 'গ্রাম'],
    sign_fellow_voter_nid:['একই সাথে ভোটার হয়ে থাকলে কারো আইডি নাম্বার (যদি থাকে)'],
  };
  for (const field of addressFields) {
    for (const label of addressAliases[field.name] || []) addressLabels.set(labelKey(label), field);
  }

  function addressValue(field, text) {
    if (!field.nid) return text.length <= 160 ? text : '';
    const number = normalizeNumber(text);
    return /^(?:\d{10}|\d{13}|\d{17})$/.test(number) ? number : '';
  }

  function parseAddressSample(text) {
    const values = {};
    const invalid = new Set();
    for (const line of String(text || '').slice(0, 16000).split(/\r?\n/)) {
      const pair = /^\s*([^:ঃ：]+)[:ঃ：]\s*(.*?)\s*$/u.exec(line);
      const field = pair && addressLabels.get(labelKey(pair[1]));
      if (!field || !pair[2] || /^(?:n\/?a|[-—.]+)$/i.test(pair[2])) continue;
      const value = addressValue(field, pair[2]);
      if (!value || (Object.hasOwn(values, field.name) && values[field.name] !== value)) {
        invalid.add(field.name);
        delete values[field.name];
      } else if (!invalid.has(field.name)) {
        values[field.name] = value;
      }
    }
    return { values, invalid:[...invalid] };
  }

  function normalizeAddress(data) {
    const normalized = { sign_mode:'address' };
    for (const field of addressFields) {
      const raw = data[field.name];
      if (raw != null && typeof raw !== 'string') return { error:'SIGN_ADDRESS_VALUE_INVALID', field:field.name };
      const text = raw?.trim() || '';
      if (!text) {
        if (field.required) return { error:'SIGN_ADDRESS_REQUIRED', field:field.name };
        continue;
      }
      const value = addressValue(field, text);
      if (!value) return { error:field.nid ? 'SIGN_ADDRESS_NID_INVALID' : 'SIGN_ADDRESS_VALUE_INVALID', field:field.name };
      normalized[field.name] = value;
    }
    return { data:normalized };
  }

  function normalize(data) {
    if (data?.sign_mode === 'address' || (data?.sign_mode == null && typeof data?._manual_form === 'string')) {
      if (addressFields.some(field => Object.hasOwn(data, field.name))) return normalizeAddress(data);
      const details = typeof data._manual_form === 'string' ? data._manual_form.trim() : '';
      return details ? { data: { sign_mode: 'address', _manual_form: details } } : { error: 'SIGN_DETAILS_REQUIRED' };
    }
    if (data?.sign_mode !== 'number' || typeof data.sign_number_type !== 'string'
      || !Object.hasOwn(types, data.sign_number_type)) return { error: 'SIGN_TYPE_REQUIRED' };
    const number = typeof data.sign_number === 'string'
      ? normalizeNumber(data.sign_number)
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

  const api = { types, fields, addressFields, addressServiceName, addressSample, parseAddressSample, normalize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ManualSignOrder = api;
})(typeof window !== 'undefined' ? window : null);
