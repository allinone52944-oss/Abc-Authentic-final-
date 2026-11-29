const { isManualOrderService, serviceAcceptsNewWork } = require('./serviceAvailability');
const { birthYear, price } = require('../../frontend/js/manual-birth-order');

function applies(service) {
  return isManualOrderService(service) && ['male', 'female'].includes(service.manual_birth_gender);
}

const fields = [
  ['child_name_bn', 'নাম (বাংলা)', 'applicant', true],
  ['child_name_en', 'নাম (ইংরেজি)', 'applicant'],
  ['birth_date', 'জন্ম তারিখ', 'applicant', true, 'দিন/মাস/বছর'],
  ['gender', 'লিঙ্গ', 'applicant', true, '', 'birth-gender'],
  ['birth_order', 'বাবা-মায়ের কততম সন্তান', 'applicant'],
  ['contact_phone', 'যোগাযোগের মোবাইল নম্বর', 'applicant', true, '', 'tel'],
  ['division', 'বিভাগ', 'address'],
  ['district', 'জেলা', 'address', true],
  ['subdistrict', 'উপজেলা বা সিটি কর্পোরেশন', 'address', true],
  ['local_area', 'ইউনিয়ন, পৌরসভা বা ওয়ার্ড', 'address'],
  ['ward_number', 'ওয়ার্ড নম্বর', 'address'],
  ['post_office_bn', 'ডাকঘর (বাংলা)', 'address'],
  ['post_office_en', 'ডাকঘর (ইংরেজি)', 'address'],
  ['village_bn', 'গ্রাম বা এলাকা (বাংলা)', 'address'],
  ['village_en', 'গ্রাম বা এলাকা (ইংরেজি)', 'address'],
  ['holding_bn', 'বাসা বা হোল্ডিং (বাংলা)', 'address'],
  ['holding_en', 'বাসা বা হোল্ডিং (ইংরেজি)', 'address'],
  ['father_name_bn', 'পিতার নাম (বাংলা)', 'father', true],
  ['father_name_en', 'পিতার নাম (ইংরেজি)', 'father'],
  ['father_nid', 'পিতার এনআইডি নম্বর', 'father'],
  ['father_brn', 'পিতার জন্ম নিবন্ধন নম্বর', 'father'],
  ['mother_name_bn', 'মাতার নাম (বাংলা)', 'mother', true],
  ['mother_name_en', 'মাতার নাম (ইংরেজি)', 'mother'],
  ['mother_nid', 'মাতার এনআইডি নম্বর', 'mother'],
  ['mother_brn', 'মাতার জন্ম নিবন্ধন নম্বর', 'mother'],
].map(([name, label, section, required = false, placeholder = '', type = 'text']) =>
  ({ name, label, section, required, placeholder, type }));

async function feePlans(queryable, lock = false) {
  const result = await queryable.query(
    "SELECT manual_birth_gender, price, manual_birth_rates, type, engine_id, schedule FROM services WHERE manual_birth_gender IN ('male', 'female') AND status = 'active'" +
      (lock ? ' FOR SHARE' : '')
  );
  return Object.fromEntries(result.rows.filter(row => applies(row) && serviceAcceptsNewWork(row)).map(row => [row.manual_birth_gender, {
    base: Number(row.price), rates: row.manual_birth_rates,
  }]));
}

async function basePrice(queryable, service, effective, data, lock = false) {
  if (!applies(service)) return effective.price;
  if (!birthYear(data?.birth_date)) throw Object.assign(new Error('INVALID_BIRTH_DATE'), { statusCode: 400 });
  const gender = data?.gender;
  if (!['male', 'female'].includes(gender)) throw Object.assign(new Error('INVALID_BIRTH_GENDER'), { statusCode: 400 });
  const plan = (await feePlans(queryable, lock))[gender];
  if (!plan) throw Object.assign(new Error('BIRTH_RATE_UNAVAILABLE'), { statusCode: 409 });
  return effective.custom ? effective.price : price(plan.base, plan.rates, data.birth_date, gender);
}

// Lists keep the original service association, but show the gender entered on the order.
const displayNameSql = `CASE WHEN s.manual_birth_gender IS NOT NULL AND o.data->>'gender' IN ('male','female')
  THEN CASE o.data->>'gender' WHEN 'male' THEN 'নতুন জন্ম নিবন্ধন (ছেলে)' ELSE 'নতুন জন্ম নিবন্ধন (মেয়ে)' END
  ELSE s.name_bn END`;

module.exports = { applies, fields, feePlans, basePrice, displayNameSql };
