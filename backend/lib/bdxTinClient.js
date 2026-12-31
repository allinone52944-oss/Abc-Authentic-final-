'use strict';

const ENDPOINT = 'https://api.bd-x.com/api-portal/api/tin2.php';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// Keep time for creating and storing the PDF within the 40 s browser deadline.
const TIN_REQUEST_TIMEOUT_MS = 28_000;
const TIN_PATTERN = /^\d{12}$/;
const NID_PATTERN = /^(?:\d{10}|[1-9]\d{12}|[1-9]\d{16})$/;
const MOBILE_PATTERN = /^01[3-9]\d{8}$/;
const PASSPORT_PATTERN = /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{6,12}$/;
const fields = [
  'fatherName', 'motherName', 'presentAddress', 'permanentAddress',
  'previousTIN', 'taxZone', 'taxCircle', 'status', 'date',
];

function normalizeDigits(value) {
  return typeof value === 'string'
    ? value.trim().replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6))
    : '';
}

function normalizeTinIdentifier(value) {
  if (typeof value !== 'string' || value.length > 32) return '';
  const compact = normalizeDigits(value).replace(/[\s-]/g, '').toUpperCase();
  const normalized = /^\+?8801[3-9]\d{8}$/.test(compact) ? compact.replace(/^\+?88/, '') : compact;
  return [TIN_PATTERN, NID_PATTERN, MOBILE_PATTERN, PASSPORT_PATTERN].some(pattern => pattern.test(normalized))
    ? normalized : '';
}

function normalizeReturnedIdentifier(value) {
  return normalizeDigits(Number.isSafeInteger(value) && value >= 0 ? String(value) : value);
}

function clean(value, limit = 180) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit)
    : '';
}

async function readBody(response) {
  if (!response.body) throw new Error('EMPTY_RESPONSE');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function validPdf(bytes) {
  if (!bytes || bytes.length > MAX_RESPONSE_BYTES || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      !bytes.subarray(-1024).includes('%%EOF')) return false;
  try {
    const { PDFDocument } = require('pdf-lib');
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    return pdf.getPageCount() > 0;
  } catch {
    return false;
  }
}

function embeddedPdf(data) {
  const field = typeof data === 'string' ? data :
    data?.pdf_base64 ?? data?.pdfBase64 ?? data?.pdf ?? data?.base64;
  if (typeof field !== 'string') return null;
  const encoded = field.replace(/^data:application\/pdf;base64,/i, '').replace(/\s/g, '');
  // Never follow provider-supplied links or load arbitrary remote files.
  return /^JVBERi[A-Za-z0-9+/]*={0,2}$/.test(encoded) ? Buffer.from(encoded, 'base64') : null;
}

async function lookupBdxTin({ tin, apiKey }, fetchImpl = globalThis.fetch) {
  const startedAt = Date.now();
  const unavailable = (reason, { charged = false, httpStatus, providerStatus } = {}) => {
    let error = 'PROVIDER_UNAVAILABLE';
    if (reason === 'UPSTREAM_INVALID_ENVELOPE' && httpStatus === 200) error = 'PROVIDER_FORMAT_CHANGED';
    if (reason === 'UPSTREAM_TIMEOUT') error = 'PROVIDER_TIMEOUT';
    if (!charged && (httpStatus === 402 || providerStatus === 402)) error = 'PROVIDER_PAYMENT_REQUIRED';
    return { error, charged, reason, httpStatus, providerStatus, elapsedMs: Date.now() - startedAt };
  };
  if (normalizeTinIdentifier(tin) !== tin || !tin || !apiKey) return unavailable('INVALID_CONFIGURATION_OR_INPUT');

  let reply;
  try {
    const url = new URL(ENDPOINT);
    url.search = new URLSearchParams({ key: apiKey, q: tin });
    reply = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIN_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return unavailable(error?.name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_CONNECTION');
  }

  let payload;
  try {
    const bytes = await readBody(reply);
    if (reply.status === 200 && await validPdf(bytes)) return { pdf: bytes };
    payload = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    return unavailable(error?.name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREADABLE_BODY',
      { httpStatus: reply.status });
  }

  const invalid = () => unavailable('UPSTREAM_INVALID_ENVELOPE', { httpStatus: reply.status });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return invalid();
  const status = Number(payload.http_status ?? reply.status);
  if (!Number.isInteger(status) || status < 200 || status > 599) return invalid();
  const charged = payload.charged === true && payload.from_cache !== true &&
    Number.isFinite(payload.amount) && payload.amount > 0;
  if (status === 404 && (reply.ok || reply.status === 404)) {
    return { error: 'RECORD_NOT_FOUND', charged };
  }
  const diagnostic = { httpStatus: reply.status, providerStatus: status };
  if (reply.status !== 200 || status !== 200 || payload.success === false || payload.error ||
      /^(error|failed|failure|false)$/i.test(String(payload.status))) {
    return unavailable('UPSTREAM_HTTP_ERROR', diagnostic);
  }
  const container = payload.response ?? payload;
  if (container?.error || container?.success === false || container?.status === 'error') return invalid();
  const data = container?.data ?? container;
  const returnedTin = normalizeReturnedIdentifier(data?.TIN ?? data?.tin ?? data?.tin_number ?? payload.tin);
  const name = clean(data?.nameEn) || clean(data?.name);
  const echoed = NID_PATTERN.test(tin) ? data?.nationalId ?? data?.nid ?? data?.NID :
    MOBILE_PATTERN.test(tin) ? data?.mobile ?? data?.mobileNo :
    PASSPORT_PATTERN.test(tin) ? data?.passport ?? data?.passportNo : null;
  if (echoed != null && normalizeTinIdentifier(normalizeReturnedIdentifier(echoed)) !== tin) {
    return unavailable('UPSTREAM_IDENTIFIER_MISMATCH', diagnostic);
  }
  if (returnedTin && TIN_PATTERN.test(tin) && returnedTin !== tin) {
    return unavailable('UPSTREAM_TIN_MISMATCH', diagnostic);
  }
  const pdf = embeddedPdf(data) || embeddedPdf(container) || embeddedPdf(payload);
  if (pdf && !await validPdf(pdf)) return invalid();
  if (!returnedTin && !name) {
    return pdf ? { pdf, charged } : invalid();
  }
  if (!TIN_PATTERN.test(returnedTin)) {
    return pdf
      ? { pdf, charged, verifiedTin: undefined }
      : unavailable('UPSTREAM_MISSING_OR_INVALID_TIN', diagnostic);
  }
  if (!name) {
    return pdf
      ? { pdf, charged, verifiedTin: returnedTin }
      : unavailable('UPSTREAM_MISSING_NAME', diagnostic);
  }
  // Prefer the record over the provider's own PDF: the provider layout
  // is dense (11-12pt line spacing, oversized QR, off-centre watermark),
  // while our generator reproduces the sample certificate layout. The
  // provider PDF stays as a fallback if generation ever fails.
  const aliases = {
    fatherName: ['fatherName', 'father_name', 'father'],
    motherName: ['motherName', 'mother_name', 'mother'],
    presentAddress: ['presentAddress', 'present_address', 'currentAddress', 'current_address', 'address'],
    permanentAddress: ['permanentAddress', 'permanent_address'],
    previousTIN: ['previousTIN', 'previous_tin', 'previousTin'],
    taxZone: ['taxZone', 'tax_zone', 'zone'],
    taxCircle: ['taxCircle', 'tax_circle', 'circle'],
    status: ['status', 'taxpayerStatus', 'type'],
    date: ['date', 'issueDate', 'issue_date', 'registrationDate', 'registration_date'],
  };
  const record = { tin: returnedTin, name };
  for (const field of fields) {
    const value = aliases[field].map(key => clean(data[key], field.endsWith('Address') ? 600 : 180)).find(Boolean);
    record[field] = value || '';
  }
  // The certificate QR carries the date of birth (sample QR line 2).
  // The provider may name it dob / dateOfBirth / birthDate; pick it up
  // when present so the QR matches the sample, otherwise omit the line.
  const dob = clean(data?.dob) || clean(data?.dateOfBirth) || clean(data?.birthDate) ||
    clean(data?.date_of_birth);
  if (dob) record.dateOfBirth = dob;
  return pdf ? { record, pdf, charged } : { record, charged };
}

module.exports = { lookupBdxTin, normalizeTinIdentifier };
