'use strict';

const ENDPOINT = 'https://api.bd-x.com/api-portal/api/tin-download.php';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// Keep time for creating and storing the PDF within the 40 s browser deadline.
const TIN_REQUEST_TIMEOUT_MS = 28_000;
const TIN_PATTERN = /^\d{12}$/;
const SHORT_NID_PATTERN = /^\d{10}$/;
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
  const normalized = normalizeDigits(value);
  return TIN_PATTERN.test(normalized) || SHORT_NID_PATTERN.test(normalized) ? normalized : '';
}

function normalizeReturnedIdentifier(value) {
  return normalizeDigits(Number.isSafeInteger(value) && value >= 0 ? String(value) : value);
}

function clean(value, limit = 180) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit)
    : '';
}

async function readJson(response) {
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
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

async function lookupBdxTin({ tin, apiKey }, fetchImpl = globalThis.fetch) {
  const startedAt = Date.now();
  const unavailable = (reason, { charged = false, httpStatus, providerStatus } = {}) => {
    let error = 'PROVIDER_UNAVAILABLE';
    if (reason === 'UPSTREAM_TIMEOUT') error = 'PROVIDER_TIMEOUT';
    if (!charged && (httpStatus === 402 || providerStatus === 402)) error = 'PROVIDER_PAYMENT_REQUIRED';
    return { error, charged, reason, httpStatus, providerStatus, elapsedMs: Date.now() - startedAt };
  };
  if (normalizeTinIdentifier(tin) !== tin || !tin || !apiKey) return unavailable('INVALID_CONFIGURATION_OR_INPUT');

  let reply;
  try {
    const url = new URL(ENDPOINT);
    url.search = new URLSearchParams({ key: apiKey, tin });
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
    payload = await readJson(reply);
  } catch (error) {
    return unavailable(error?.name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREADABLE_BODY',
      { httpStatus: reply.status });
  }

  if (!Number.isInteger(payload?.http_status) || payload.http_status < 200 || payload.http_status > 599 ||
      !Object.hasOwn(payload, 'response')) return unavailable('UPSTREAM_INVALID_ENVELOPE', { httpStatus: reply.status });
  const charged = payload.charged === true && payload.from_cache !== true &&
    Number.isFinite(payload.amount) && payload.amount > 0;
  if (payload.http_status === 404 && (reply.ok || reply.status === 404)) {
    return { error: 'RECORD_NOT_FOUND', charged };
  }
  const diagnostic = { charged, httpStatus: reply.status, providerStatus: payload.http_status };
  if (!reply.ok || payload.http_status !== 200) return unavailable('UPSTREAM_HTTP_ERROR', diagnostic);

  const data = payload.response?.data ?? payload.response;
  const returnedTin = normalizeReturnedIdentifier(data?.TIN ?? data?.tin);
  const name = clean(data?.nameEn) || clean(data?.name);
  if (!TIN_PATTERN.test(returnedTin)) return unavailable('UPSTREAM_MISSING_OR_INVALID_TIN', diagnostic);
  if (!name) return unavailable('UPSTREAM_MISSING_NAME', diagnostic);
  if (SHORT_NID_PATTERN.test(tin)) {
    const returnedNid = data.nationalId ?? data.nid ?? data.NID;
    if (returnedNid != null && normalizeReturnedIdentifier(returnedNid) !== tin) {
      return unavailable('UPSTREAM_NID_MISMATCH', diagnostic);
    }
  } else if (returnedTin !== tin) {
    return unavailable('UPSTREAM_TIN_MISMATCH', diagnostic);
  }
  const record = { tin: returnedTin, name };
  for (const field of fields) record[field] = clean(data[field], field.endsWith('Address') ? 600 : 180);
  // The certificate QR carries the date of birth (sample QR line 2).
  // The provider may name it dob / dateOfBirth / birthDate; pick it up
  // when present so the QR matches the sample, otherwise omit the line.
  const dob = clean(data?.dob) || clean(data?.dateOfBirth) || clean(data?.birthDate) ||
    clean(data?.date_of_birth);
  if (dob) record.dateOfBirth = dob;
  return { record, charged };
}

module.exports = { lookupBdxTin, normalizeTinIdentifier };
