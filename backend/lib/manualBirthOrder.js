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

const catalogName = 'নতুন জন্ম নিবন্ধন';

async function services(queryable, userId, lock = false) {
  const result = await queryable.query(
    `SELECT s.*, us.custom_price, us.access_enabled,
       (SELECT COALESCE(SUM(c.remaining),0) FROM service_credits c
         WHERE c.user_id=$1 AND c.service_id=s.id AND c.remaining>0
           AND (c.expires_at IS NULL OR c.expires_at>NOW())) AS service_credit
       FROM services s
       LEFT JOIN user_services us ON us.service_id=s.id AND us.user_id=$1
       WHERE manual_birth_gender IN ('male', 'female') ORDER BY s.id` +
       (lock ? ' FOR SHARE OF s' : ''), [userId]
  );
  return result.rows.filter(applies);
}

function available(row) {
  return row?.status === 'active' && row.access_enabled !== false && serviceAcceptsNewWork(row);
}

function variant(rows, data) {
  if (!birthYear(data?.birth_date)) throw Object.assign(new Error('INVALID_BIRTH_DATE'), { statusCode: 400 });
  const gender = data?.gender;
  if (!['male', 'female'].includes(gender)) throw Object.assign(new Error('INVALID_BIRTH_GENDER'), { statusCode: 400 });
  const row = rows.find(item => item.manual_birth_gender === gender);
  if (!available(row)) throw Object.assign(new Error('BIRTH_RATE_UNAVAILABLE'), { statusCode: 409 });
  return row;
}

function rate(row, birthDate) {
  return row.custom_price != null ? Number(row.custom_price)
    : price(Number(row.price), row.manual_birth_rates, birthDate, row.manual_birth_gender);
}

// Lists keep the original service association, but show the gender entered on the order.
const displayNameSql = `CASE WHEN s.manual_birth_gender IS NOT NULL AND o.data->>'gender' IN ('male','female')
  THEN CASE o.data->>'gender' WHEN 'male' THEN 'নতুন জন্ম নিবন্ধন (ছেলে)' ELSE 'নতুন জন্ম নিবন্ধন (মেয়ে)' END
  ELSE s.name_bn END`;

module.exports = { applies, fields, services, available, variant, rate, catalogName, displayNameSql };
