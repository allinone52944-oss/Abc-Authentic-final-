const { safeLog } = require('../security');

const ORIGIN = 'https://api.bd-x.com';
const PATHS = new Map([
  ['backup', '/api-portal/api/s-v-becup.php'],
  ['premium', '/api-portal/api/of-sv-copy.php'],
  ['half', '/api-portal/api/sv-half.php'],
]);
const PREMIUM_FALLBACK_PATH = '/api-portal/api/sv-copy.php';
// A paid lookup can respond more slowly than a cached one. Keep the shared
// lookup budget plus the portrait fetch below the browser request budget.
const REQUEST_TIMEOUT_MS = 30_000;
const PREMIUM_TIMEOUT_MS = 65_000;
const PORTRAIT_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_PORTRAIT_BYTES = 1024 * 1024;
const PORTRAIT_ORIGINS = new Set([ORIGIN, 'https://apisheba.com']);
const PORTRAIT_PATH = /^\/api-portal\/images\/(?:[a-z0-9_-]{1,64}\/){0,3}[a-z0-9_-][a-z0-9._-]{0,159}\.(?:jpe?g|png)$/i;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PORTRAIT_TYPES = new Set(['image/jpeg', 'image/png', 'application/octet-stream']);
const NID_PATTERN = /^(?:[0-9]{10}|[0-9]{13}|[0-9]{17})$/;
const NO_RECORD_CODES = new Set(['not_found', 'record_not_found', 'no_record', 'no_data']);
const RESPONSE_STATUS_FIELDS = new Set(['status', 'code', 'message', 'error', 'success', 'data']);

function providerError(code = 'provider_unavailable', reason) {
  return Object.assign(new Error(code), { code, reason });
}

function recordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function providerDebitStatus(payload) {
  if (!recordObject(payload) || !Object.hasOwn(payload, 'response')) return undefined;
  const { charged, http_status: httpStatus, from_cache: fromCache, amount } = payload;
  if (typeof charged !== 'boolean' || !Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus > 599) {
    return undefined;
  }
  if (Object.hasOwn(payload, 'from_cache') && (typeof fromCache !== 'boolean' || (charged && fromCache))) {
    return undefined;
  }
  if (Object.hasOwn(payload, 'amount') && (!Number.isFinite(amount) || (charged ? amount <= 0 : amount !== 0))) {
    return undefined;
  }
  return charged;
}

function isEmptyRecordResponse(response) {
  const { data } = response;
  const emptyData = data == null || data === ''
    || ((recordObject(data) || Array.isArray(data)) && Object.keys(data).length === 0);
  return emptyData && Object.keys(response).every(field => RESPONSE_STATUS_FIELDS.has(field));
}

// Some 400/404 misses use a flat body or omit the proxy's http_status.
// Recognise only empty, explicitly free rejections. A transport status alone
// cannot establish billing, and this path must never trigger paid failover.
function freeRejection(http, payload) {
  if (![200, 400, 404, 422].includes(http) || !recordObject(payload)) return false;
  const { charged, amount, from_cache, http_status, response, ...flat } = payload;
  if (charged !== false || (amount !== undefined && amount !== 0)
      || (from_cache !== undefined && typeof from_cache !== 'boolean')
      || (http_status !== undefined && ![200, 400, 404, 422].includes(http_status))) return false;
  const empty = obj => recordObject(obj) && isEmptyRecordResponse(obj)
    && (obj.success === undefined || obj.success === false)
    && (obj.status === undefined || ['error', 'failed', 'failure', 'rejected', ...NO_RECORD_CODES]
      .includes(cleanText(obj.status).toLowerCase()));
  if (flat.not_found === true) delete flat.not_found;
  if (!empty(flat)) return false;
  if (response != null && !empty(response)) return false;
  return http >= 400 || http_status >= 400 || payload.not_found === true
    || [flat, response].some(obj => obj && (obj.success === false || obj.status
      || NO_RECORD_CODES.has(cleanText(obj.code).toLowerCase())));
}

// Premium also sends a direct JSON miss with HTTP 404 and no http_status.
// Accept only a structured no-record indication, never a bare 404, an
// infrastructure error, contradictory billing fields, or a partial record.
function premiumMiss(payload) {
  if (!recordObject(payload)) return false;
  const { http_status, charged, amount, from_cache, response, api_owner, timestamp, ...outer } = payload;
  if (http_status !== undefined && ![400, 404, '400', '404'].includes(http_status)) return false;
  if (charged !== undefined && charged !== false) return false;
  if (amount !== undefined && amount !== 0) return false;
  if (from_cache !== undefined && typeof from_cache !== 'boolean') return false;
  let miss = false;
  for (const part of [outer, response]) {
    if (part == null) continue;
    if (!recordObject(part)) return false;
    const { not_found, ...rest } = part;
    if (!isEmptyRecordResponse(rest) || (not_found !== undefined && not_found !== true)
        || (rest.success !== undefined && rest.success !== false)) return false;
    for (const value of [rest.status, rest.code]) {
      if (value == null) continue;
      const code = String(value).trim().toLowerCase();
      if (NO_RECORD_CODES.has(code)) miss = true;
      else if (!['error', 'fail', 'failed', 'failure', 'false', '400', '404'].includes(code)) return false;
    }
    if (not_found === true) miss = true;
    for (const text of [rest.error, rest.message]) {
      if (text == null || typeof text === 'boolean') continue;
      if (typeof text !== 'string') return false;
      if (NO_RECORD_CODES.has(text.trim().toLowerCase())) {
        miss = true;
        continue;
      }
      if (/^(?:no (?:matching )?(?:data|record|information)(?: found)?|(?:nid|data|record|information|voter) not found|(?:কোনো |কোন |কোনও )?তথ্য (?:পাওয়া যায়নি|পাওয়া যায় নি|নেই))[.!।]?$/iu.test(text.normalize('NFC').trim())) miss = true;
      else if (text.trim() && !/^error$/i.test(text.trim())) return false;
    }
  }
  return miss;
}

function cleanText(value, limit = 200) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit)
    : '';
}

function normalizeDigits(value) {
  return value.replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6));
}

function normalizeId(value) {
  const id = normalizeDigits(Number.isSafeInteger(value) ? String(value) : cleanText(value));
  return NID_PATTERN.test(id) ? id : '';
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(`${value}T`);
}

function normalizeDob(value) {
  const date = normalizeDigits(cleanText(value));
  const dayFirst = /^(\d{2})([/-])(\d{2})\2(\d{4})$/.exec(date);
  const namedMonth = /^(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})$/i.exec(date);
  let isoDate = dayFirst ? `${dayFirst[4]}-${dayFirst[3]}-${dayFirst[1]}` : date;
  if (namedMonth) {
    const [, day, month, year] = namedMonth;
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const monthNumber = String(months.indexOf(month.toLowerCase()) + 1).padStart(2, '0');
    isoDate = `${year}-${monthNumber}-${day.padStart(2, '0')}`;
  }
  return isIsoDate(isoDate) ? isoDate : '';
}

function normalizeAddress(value) {
  if (!recordObject(value)) return cleanText(value, 600);
  const addressLine = cleanText(value.addressLine, 600);
  if (addressLine) return addressLine;
  return [
    value.homeOrHoldingNo, value.villageOrRoad, value.unionOrWard,
    cleanText(value.upazila) || value.upozila, value.district, value.division,
  ].map(part => cleanText(part)).filter(Boolean).join(', ').slice(0, 600);
}

function availableText(value, limit) {
  const text = cleanText(value, limit);
  return /^(?:[-–—./,?\s]+|n\s*\/?\s*a|null|none|unknown|not available|অপ্রযোজ্য|নেই)$/i.test(text) ? '' : text;
}

function addressWords(value) {
  const words = normalizeDigits(value).normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  return words ? ' ' + words + ' ' : '';
}

function normalizeFullAddress(value) {
  if (!recordObject(value)) return availableText(value, 600);
  const addressLine = availableText(value.addressLine, 600);
  const parts = [
    value.homeOrHoldingNo, value.villageOrRoad, value.mouzaMoholla, value.unionOrWard,
    value.postOffice, value.postCode, availableText(value.upazila) || value.upozila,
    value.district, value.region, value.division,
  ];
  const result = addressLine ? [addressLine] : [];
  const lineWords = addressWords(addressLine);
  const added = new Set();
  for (const part of parts) {
    const text = availableText(part);
    const words = addressWords(text);
    if (!words || lineWords.includes(words) || added.has(words)) continue;
    result.push(text);
    added.add(words);
  }
  return result.join(', ').slice(0, 600);
}

async function readBoundedBody(response, maxBytes) {
  if (!response.body) throw providerError();
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel();
    throw providerError();
  }

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw providerError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, received);
}

function validatedPortrait(bytes) {
  const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
  return bytes.length <= MAX_PORTRAIT_BYTES && (jpeg || png) ? { bytes } : { reason: 'invalid_media_bytes' };
}

async function fetchPortrait(value, fetchImpl) {
  if (!value) return { reason: 'missing' };
  const dataUrl = /^data:/i.test(value);
  if (dataUrl || /^(?:\/9j\/|iVBORw0KGgo)/.test(value)) {
    if (value.length > 4 * Math.ceil(MAX_PORTRAIT_BYTES / 3) + 32) return { reason: 'inline_too_large' };
    const encoded = dataUrl ? /^data:image\/(?:jpeg|png);base64,(.+)$/i.exec(value)?.[1] : value;
    return encoded && encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
      ? validatedPortrait(Buffer.from(encoded, 'base64'))
      : { reason: 'unsupported_inline_format' };
  }
  if (value.length > 2048) return { reason: 'media_url_too_long' };
  let url;
  try {
    url = new URL(value, ORIGIN);
  } catch {
    return { reason: 'invalid_media_url' };
  }
  if (!url.port && url.protocol === 'http:') url.protocol = 'https:';
  if (!PORTRAIT_ORIGINS.has(url.origin) || url.username || url.password) return { reason: 'unsupported_media_origin' };
  if (!PORTRAIT_PATH.test(url.pathname)) return { reason: 'unsupported_media_path' };
  url.hash = '';

  const signal = AbortSignal.timeout(PORTRAIT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'image/jpeg, image/png', 'Cache-Control': 'no-store' },
      redirect: 'error',
      signal,
    });
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || (contentType && !PORTRAIT_TYPES.has(contentType))) {
      await response.body?.cancel();
      return { reason: response.ok ? 'unsupported_media_type' : 'media_http_error' };
    }
    const bytes = await readBoundedBody(response, MAX_PORTRAIT_BYTES);
    return validatedPortrait(bytes);
  } catch {
    return { reason: signal.aborted ? 'media_timeout' : 'media_download_failed' };
  }
}

function normalizeResult(payload, { type, nid, dob }) {
  if (!recordObject(payload) || !recordObject(payload.response)) throw providerError(undefined, 'invalid_envelope');
  const response = payload.response;
  const status = cleanText(response.status).toLowerCase();
  const code = cleanText(response.code).toLowerCase();
  if ((payload.http_status === 200 || payload.http_status === 404)
      && (NO_RECORD_CODES.has(status) || NO_RECORD_CODES.has(code))) {
    throw providerError('record_not_found', 'provider_no_record');
  }
  if (payload.http_status !== 200 || (status && status !== 'success')) throw providerError(undefined, 'provider_rejected');

  // The docs show both a nested response.data record and a flat response record.
  const data = response.data === undefined ? response : response.data;
  if (!recordObject(data) || (data !== response && status !== 'success')) throw providerError(undefined, 'invalid_record_format');
  const nationalId = normalizeId(data.nationalId);
  const pin = normalizeId(data.pin);
  const oldNid = normalizeId(data.oldNid);
  const dateOfBirth = normalizeDob(data.dateOfBirth);
  const nameBn = cleanText(data.nameBn) || cleanText(data.name);
  const nameEn = cleanText(data.nameEn);
  const matchesLegacyId = (nid.length === 13 || nid.length === 17) && oldNid === nid;
  const nidMatched = nationalId === nid || pin === nid || matchesLegacyId;
  const dobMatched = dateOfBirth === dob;
  if (!nidMatched || !dobMatched) {
    const error = providerError(undefined, 'identity_not_matched');
    error.identityCheck = 'nid_match=' + nidMatched + ' dob_match=' + dobMatched;
    throw error;
  }
  if (!nameBn && !nameEn) throw providerError(undefined, 'missing_name');

  const result = {
    nameBn,
    nameEn,
    fatherName: cleanText(data.fatherName) || cleanText(data.father),
    motherName: cleanText(data.motherName) || cleanText(data.mother),
    nationalId: nationalId || pin || oldNid,
    pin,
    dateOfBirth,
    gender: cleanText(data.gender, 40),
  };
  if (type === 'premium') {
    result.presentAddress = normalizeFullAddress(data.presentAddress);
    result.permanentAddress = normalizeFullAddress(data.permanentAddress);
    result.oldNid = oldNid;
    result.voterArea = availableText(data.voterArea);
    result.birthPlace = availableText(data.birthPlace);
    result.religion = availableText(data.religion);
    result.profession = availableText(data.profession) || availableText(data.occupation);
  } else if (type === 'backup') {
    result.presentAddress = normalizeAddress(data.presentAddress);
    result.permanentAddress = normalizeAddress(data.permanentAddress);
  }
  return result;
}

function responseStatusLog(response, payload) {
  const status = payload?.http_status;
  const reported = Number.isInteger(status) && status >= 200 && status <= 599 ? status : 'unavailable';
  return 'http_transport=' + response.status + ' provider_payload_status=' + reported;
}

async function lookupEndpoint(path, { type, nid, dob, apiKey }, fetchImpl, signal) {
  let response;
  let payload;
  try {
    const url = new URL(path, ORIGIN);
    url.search = new URLSearchParams({ key: apiKey.trim(), nid, dob }).toString();
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
      redirect: 'error',
      signal,
    });
  } catch {
    throw providerError(undefined, signal.aborted ? 'timeout' : 'connection_error');
  }
  let body;
  try {
    body = await readBoundedBody(response, MAX_RESPONSE_BYTES);
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    // Log fixed metadata without including the response body or request URL.
    const error = providerError(undefined, signal.aborted ? 'timeout' : 'invalid_response_body');
    error.shape = responseStatusLog(response, payload) + ' body_read=' + (body ? 'complete' : 'failed');
    throw error;
  }

  try {
    if (type === 'premium' && response.status === 404 && payload?.http_status !== 404
        && premiumMiss(payload)) {
      throw providerError('record_not_found', 'premium_empty_404');
    }
    if (!response.ok && (response.status !== 404 || payload?.http_status !== 404)) throw providerError(undefined, 'provider_http_error');
    // Backup/Half can return a direct success object or an unwrapped record.
    // An unwrapped record still has to pass the name, identity and DOB checks.
    // Keep the original envelope for deciding provider charges and fallbacks.
    const unwrappedRecord = recordObject(payload) &&
      !['status', 'success', 'code', 'error', 'data'].some(field => Object.hasOwn(payload, field)) &&
      (Object.hasOwn(payload, 'nationalId') || Object.hasOwn(payload, 'pin') || Object.hasOwn(payload, 'oldNid')) &&
      Object.hasOwn(payload, 'dateOfBirth');
    const directSuccess = type !== 'premium' && response.status === 200 &&
      recordObject(payload) && !Object.hasOwn(payload, 'response') &&
      (!Object.hasOwn(payload, 'http_status') || payload.http_status === 200) &&
      (Object.hasOwn(payload, 'status')
        ? cleanText(payload.status).toLowerCase() === 'success' &&
          (!Object.hasOwn(payload, 'success') || payload.success === true)
        : payload.success === true || unwrappedRecord);
    const envelope = directSuccess
      ? { http_status: 200, response: { ...payload, status: 'success' } }
      : payload;
    const record = normalizeResult(envelope, { type, nid, dob });
    const { response: result } = envelope;
    const data = result.data ?? result;
    // A verified result can arrive at the end of the lookup budget.
    const photo = [data.photo, result.photo].find(value => typeof value === 'string' && value.trim());
    const portrait = await fetchPortrait(photo?.trim(), fetchImpl);
    if (portrait.bytes) record.portrait = portrait.bytes;
    else safeLog('[nid-auto-server-copy] portrait unavailable', type,
      path === PREMIUM_FALLBACK_PATH ? 'fallback' : 'primary', portrait.reason);
    return record;
  } catch (e) {
    const error = providerError(e.code === 'record_not_found' ? 'record_not_found' : undefined, e.reason);
    error.shape = responseStatusLog(response, payload);
    if (e.identityCheck) error.shape += ' ' + e.identityCheck;
    if (e.reason === 'invalid_envelope') {
      // Fixed type names and flags only. Never log any provider field values.
      const kind = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
      error.shape = [
        error.shape, 'body=' + kind(payload),
        'response=' + kind(payload?.response), 'data=' + kind(payload?.data),
        'status=' + kind(payload?.status), 'success_flag=' + (typeof payload?.success === 'boolean' ? 'present' : 'missing'),
        'identity_fields=' + (recordObject(payload) &&
          ['nationalId', 'pin', 'oldNid', 'dateOfBirth'].some(field => Object.hasOwn(payload, field)) ? 'present' : 'missing'),
        'debit_flag=' + (typeof payload?.charged === 'boolean' ? 'present' : 'missing'),
      ].join(' ');
    }
    if (e.reason === 'premium_empty_404') {
      if (payload.charged === false) error.providerCharged = false;
      error.confirmedEmptyResult = true;
      error.manualRetryOnly = true;
      throw error;
    }
    const charged = providerDebitStatus(payload);
    if (charged === true) {
      error.providerCharged = true;
    } else if (recordObject(payload?.response) && (response.ok || response.status === payload.http_status)
        && payload.http_status < 500 && isEmptyRecordResponse(payload.response)) {
      const status = cleanText(payload.response.status).toLowerCase();
      const explicitFailure = ['error', 'failed', 'failure', 'rejected'].includes(status);
      if (charged === false && (error.code === 'record_not_found' || explicitFailure)) {
        error.providerCharged = false;
      }
      // A complete, empty no-record response can be retried by the customer.
      // Automatic Premium failover still requires an explicit zero debit.
      if (error.code === 'record_not_found' && payload.response.success !== true
          && (charged === false || (!Object.hasOwn(payload, 'charged')
          && !Object.hasOwn(payload, 'amount') && !Object.hasOwn(payload, 'from_cache')))) {
        error.confirmedEmptyResult = true;
      }
    }
    if (type === 'premium' && response.status === 404 && payload?.http_status == null && error.reason === 'provider_http_error') {
      error.shape += ' envelope=' + (recordObject(payload?.response) ? 'nested' : 'direct')
        + ' billing=' + (Object.hasOwn(payload || {}, 'charged') ? 'present' : 'absent');
    }
    if (error.providerCharged === undefined && freeRejection(response.status, payload)) {
      error.providerCharged = false;
      error.manualRetryOnly = true;
    }
    throw error;
  }
}

async function lookupBdxNid(input, fetchImpl = globalThis.fetch) {
  const { type, nid, dob, apiKey } = input;
  const path = PATHS.get(type);
  if (!path || typeof apiKey !== 'string' || !apiKey.trim() || typeof nid !== 'string'
      || !NID_PATTERN.test(nid) || !isIsoDate(dob)) {
    throw providerError();
  }

  const startedAt = Date.now();
  const signal = AbortSignal.timeout(type === 'premium' ? PREMIUM_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
  try {
    try {
      return await lookupEndpoint(path, input, fetchImpl, signal);
    } catch (e) {
      // A second call can incur a fee, so it needs an explicit free miss from the primary.
      if (e.manualRetryOnly || type !== 'premium' || e.code !== 'record_not_found' || e.providerCharged !== false || signal.aborted) throw e;
    }
    return await lookupEndpoint(PREMIUM_FALLBACK_PATH, input, fetchImpl, signal);
  } catch (e) {
    if (e.code === 'provider_unavailable') {
      safeLog('[nid-auto-server-copy] provider lookup failed', type, e.reason || 'unclassified',
        e.providerCharged === true ? 'debit_confirmed' : e.providerCharged === false ? 'debit_not_taken' : 'debit_unknown',
        'nid_digits=' + nid.length, 'elapsed_ms=' + (Date.now() - startedAt), ...(e.shape ? [e.shape] : []));
    }
    throw e;
  }
}

module.exports = { lookupBdxNid };
