(function (root) {
  'use strict';
  const years = Array.from({ length: 13 }, (_, index) => 2000 + index);
  const normalizeDigits = text => text.replace(/[০-৯]/g, digit => String(digit.charCodeAt(0) - 0x09e6));

  function birthYear(value) {
    if (typeof value !== 'string') return null;
    const date = normalizeDigits(value.trim());
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    const local = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(date);
    const normalized = iso ? date : local ? [local[3], local[2], local[1]].join('-') : '';
    if (!normalized || normalized.startsWith('0000')) return null;
    const time = new Date(normalized + 'T00:00:00Z');
    return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === normalized
      ? time.getUTCFullYear() : null;
  }

  function price(base, rates, date, gender) {
    const year = birthYear(date);
    if (gender !== 'female' || year < 2000 || year > 2012) return base;
    return rates?.[year] ?? rates?.range ?? base;
  }

  function validateRates(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const rates = {};
    for (const [year, amount] of Object.entries(input)) {
      if ((year !== 'range' && (!years.includes(Number(year)) || year !== String(Number(year)))) || typeof amount !== 'number'
        || !Number.isFinite(amount) || amount < 0 || amount > 9999999999.99
        || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.001) return null;
      rates[year] = amount;
    }
    return rates;
  }

  const api = { years, birthYear, price, validateRates };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ManualBirthOrder = api;
})(typeof window !== 'undefined' ? window : null);
