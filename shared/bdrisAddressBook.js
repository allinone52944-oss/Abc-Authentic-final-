'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function addressBookPath(userId) {
  const id = String(userId || 'anon').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64) || 'anon';
  return path.join(__dirname, '..', 'engines', 'bdris-apply', 'addresses_u_' + id + '.json');
}

function loadAddresses(userId) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(addressBookPath(userId), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  if (!Array.isArray(list)) throw new Error('Invalid address book');
  return list;
}

function saveAddresses(userId, list) {
  const target = addressBookPath(userId);
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(list, null, 1), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    try { fs.unlinkSync(temporary); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}


// AUDIT #15: saving the same named address again (double click,
// retry after a lost ack, re-adding what is already there) used to
// mint a new id every time — one entry appeared four times. An
// exact name+address match (whitespace/case-normalised) reuses the
// existing record; a different address or a different name is a
// different entry and is never merged or deleted.
const ADDRESS_IDENTITY_KEYS = ['name', 'division', 'district', 'cityCorpUpazila',
  'paurasavaUnion', 'ward', 'zone', 'postBn', 'postEn', 'vilBn', 'vilEn', 'houseBn', 'houseEn'];
function addressIdentity(a) {
  return JSON.stringify(ADDRESS_IDENTITY_KEYS.map((k) =>
    String((a && a[k]) || '').replace(/\s+/g, ' ').trim().toLowerCase()));
}
function upsertAddress(list, addr) {
  const out = Array.isArray(list) ? list.slice() : [];
  const byId = addr && addr.id ? out.findIndex((x) => String(x.id) === String(addr.id)) : -1;
  if (byId >= 0) { out[byId] = Object.assign({}, addr, { id: out[byId].id }); return { list: out, record: out[byId], deduped: false }; }
  const ident = addressIdentity(addr);
  const same = out.find((x) => addressIdentity(x) === ident);
  if (same) return { list: out, record: same, deduped: true };
  const rec = Object.assign({}, addr, { id: String((addr && addr.id) || ('addr-' + Date.now().toString(36) + randomUUID().slice(0, 8))) });
  out.push(rec);
  return { list: out, record: rec, deduped: false };
}

module.exports = { loadAddresses, saveAddresses, addressIdentity, upsertAddress };
