(function (root) {
  'use strict';
  const birth = typeof module !== 'undefined' && module.exports
    ? require('./manual-birth-order') : root.ManualBirthOrder;

  const aliases = {
    child_name_bn: ['নাম', 'নাম (বাংলা)', 'বাংলা নাম', 'আবেদনকারীর নাম', 'শিশুর নাম'],
    child_name_en: ['name', 'name (english)', 'english name', 'নাম (ইংরেজি)', 'ইংরেজি নাম'],
    birth_date: ['জন্ম তারিখ', 'জন্মতারিখ', 'জন্ম তারিখ (dd/mm/yyyy)', 'date of birth', 'dob'],
    gender: ['লিঙ্গ', 'gender', 'sex'],
    birth_order: ['সন্তান নং', 'কততম সন্তান', 'বাবা-মায়ের কততম সন্তান', 'birth order'],
    contact_phone: ['মোবাইল নং', 'মোবাইল নম্বর', 'মোবাইল নাম্বার', 'যোগাযোগের মোবাইল নম্বর', 'mobile', 'phone'],
    division: ['বিভাগ', 'division'],
    district: ['জেলা', 'district'],
    subdistrict: ['উপজেলা', 'থানা', 'উপজেলা বা সিটি কর্পোরেশন', 'সিটি কর্পোরেশন/উপজেলা', 'upazila', 'subdistrict'],
    local_area: ['ইউনিয়ন', 'পৌরসভা', 'ইউনিয়ন, পৌরসভা বা ওয়ার্ড', 'ইউনিয়ন/পৌরসভা/ওয়ার্ড', 'union', 'municipality'],
    ward_number: ['ওয়ার্ড নম্বর', 'ওয়ার্ড নং', 'ward no', 'ward'],
    post_office_bn: ['ডাকঘর', 'ডাকঘর (বাংলা)'],
    post_office_en: ['post office', 'post offise', 'post office (english)', 'ডাকঘর (ইংরেজি)'],
    village_bn: ['গ্রাম', 'গ্রাম (বাংলা)', 'গ্রাম বা এলাকা (বাংলা)'],
    village_en: ['village', 'village (english)', 'গ্রাম বা এলাকা (ইংরেজি)'],
    holding_bn: ['বাসা/হোল্ডিং', 'বাসা/হোল্ডিং নং (বাংলা)', 'বাসা বা হোল্ডিং (বাংলা)'],
    holding_en: ['house/holding', 'house/holdin', 'house/holding no (english)', 'বাসা বা হোল্ডিং (ইংরেজি)'],
    father_name_bn: ['পিতার নাম', 'পিতার নাম (বাংলা)', 'বাবার নাম'],
    father_name_en: ["father's name", 'father name', "father's name (english)", 'পিতার নাম (ইংরেজি)'],
    father_nid: ['পিতার এনআইডি নম্বর', 'পিতার জাতীয় পরিচয়পত্রের নাম্বার', 'father nid'],
    father_brn: ['পিতার জন্ম নিবন্ধন নম্বর', 'পিতার জন্মনিবন্দ্বন নম্বার', 'father brn'],
    mother_name_bn: ['মাতার নাম', 'মাতার নাম (বাংলা)', 'মায়ের নাম'],
    mother_name_en: ["mother's name", 'mother name', "mother's name (english)", 'মাতার নাম (ইংরেজি)'],
    mother_nid: ['মাতার এনআইডি নম্বর', 'মাতার জাতীয় পরিচয়পত্রের নাম্বার', 'mother nid'],
    mother_brn: ['মাতার জন্ম নিবন্ধন নম্বর', 'মাতার জন্মনিবন্দ্বন নম্বার', 'mother brn'],
  };
  const key = value => value.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
  const lookup = new Map(Object.entries(aliases).flatMap(([field, labels]) => labels.map(label => [key(label), field])));
  const digits = value => value.replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6));

  function cleanValue(field, value) {
    if (field === 'gender') {
      const gender = key(value);
      if (['female','মহিলা','মেয়ে','নারী','মহিলাফিমেল','মহিলাfemale','মেয়েfemale'].map(key).includes(gender)) return 'female';
      if (['male','পুরুষ','ছেলে','পুরুষmale','ছেলেmale'].map(key).includes(gender)) return 'male';
      return '';
    }
    if (field === 'birth_date') {
      const parts = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(digits(value));
      const candidate = parts ? parts[1].padStart(2,'0') + '/' + parts[2].padStart(2,'0') + '/' + parts[3] : digits(value);
      return birth.birthYear(candidate) ? candidate : '';
    }
    if (field.endsWith('_brn') || field.endsWith('_nid') || field === 'contact_phone') return digits(value);
    return value;
  }

  function parse(text) {
    const values = {};
    const invalid = new Set();
    let unrecognized = 0;
    for (const raw of String(text || '').slice(0, 16000).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const delimiter = [...line.matchAll(/[:：ঃ-]/gu)]
        .find(({ index }) => index > 0 && index <= 80 && lookup.has(key(line.slice(0, index))));
      if (!delimiter) { unrecognized++; continue; }
      const field = lookup.get(key(line.slice(0, delimiter.index)));
      const rawValue = line.slice(delimiter.index + 1).trim();
      if (!rawValue || /^(?:n\/?a|[-—.]+)$/i.test(rawValue)) continue;
      const value = cleanValue(field, rawValue);
      if (!value || (Object.hasOwn(values, field) && values[field] !== value)) {
        invalid.add(field);
        delete values[field];
      } else if (!invalid.has(field)) {
        values[field] = value;
      }
    }
    return { values, invalid: [...invalid], unrecognized };
  }

  const api = { parse };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BirthInboxForm = api;
})(typeof window !== 'undefined' ? window : null);
