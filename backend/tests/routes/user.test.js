// Route tests for backend/routes/user.js (user-scoped API).
jest.mock('../../db', () => require('../helpers/mockDb').createDbMock());

const express = require('express');
const request = require('supertest');
const db = require('../../db');
const auth = require('../../auth');
const userRouter = require('../../routes/user');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api', userRouter);
  return a;
}
const token = (id = 'u1') => auth.signAccess({ id, role: 'user' });
const withUser = (req, id) => req.set('Authorization', 'Bearer ' + token(id));

const SERVICE = {
  id: 's1', name: 'NID Service', name_bn: 'এনআইডি', type: 'manual',
  price: 100, serial: 0, status: 'active', documents_required: [], fields_required: [],
  schedule: null, rules_text: null, engine_id: null,
  cat_id: null, cat_name: null, cat_name_bn: null, cat_icon: null, cat_serial: null,
};

beforeEach(() => { db.__reset(); });

describe('auth gate', () => {
  test('all routes require auth → 401', async () => {
    await request(app()).get('/api/services').expect(401);
    await request(app()).get('/api/wallet').expect(401);
    await request(app()).post('/api/orders').send({}).expect(401);
  });
});

describe('GET /api/services', () => {
  test('ABC Engine requires an explicit grant even when a custom price exists', async () => {
    const service = { ...SERVICE, engine_id: 'abc-engine', custom_price: 60 };
    for (const access_enabled of [undefined, null, false, true]) {
      db.__routeQuery([['FROM services s', { rows: [{ ...service, access_enabled }] }]]);
      const result = await withUser(request(app()).get('/api/services')).expect(200);
      expect(result.body.services).toHaveLength(access_enabled === true ? 1 : 0);
    }
  });
  test.each([true,false])('QR servers share a catalog entry when primary access=%s',async access_enabled=>{
    db.__routeQuery([['FROM services s',{rows:[
      {id:1,engine_id:'qr-photo-verify',price:80,access_enabled},
      {id:2,engine_id:'qr-photo-verify-2',price:60,custom_price:42}
    ]}]]);
    const r=await withUser(request(app()).get('/api/services')).expect(200);
    expect(r.body.services).toHaveLength(1);
    expect(r.body.services[0]).toMatchObject({engine_id:'qr-photo-verify',price:access_enabled?80:42});
  });
  test('empty → { services: [] }', async () => {
    db.__routeQuery([['FROM services s', { rows: [] }]]);
    const r = await withUser(request(app()).get('/api/services')).expect(200);
    expect(r.body.services).toEqual([]);
  });

  test('the catalog uses one birth entry and prefers the open variant', async () => {
    const female = { ...SERVICE, id:'female', manual_birth_gender:'female', schedule:{order_intake_open:false} };
    const male = { ...SERVICE, id:'male', manual_birth_gender:'male' };
    db.__routeQuery([['FROM services s', {rows:[female, male, SERVICE]}]]);
    const result = await withUser(request(app()).get('/api/services')).expect(200);
    expect(result.body.services).toHaveLength(2);
    expect(result.body.services[1]).toMatchObject({id:'s1'});
    expect(result.body.services[0]).toMatchObject({id:'male', name_bn:'নতুন জন্ম নিবন্ধন', manual_birth_group:true, open:true});
  });

  test('returns services with effective price; access_enabled=false excluded', async () => {
    const s1 = { ...SERVICE, id: 's1' };
    const s2 = { ...SERVICE, id: 's2', price: 200 };
    db.__routeQuery([
      ['FROM services s', (sql, params) => {
        expect(params).toEqual(['u1']);
        expect(sql).toContain('us.service_id = s.id AND us.user_id = $1');
        return { rows: [{ ...s1, custom_price: 80 }, { ...s2, access_enabled: false }] };
      }],
    ]);
    const r = await withUser(request(app()).get('/api/services')).expect(200);
    expect(r.body.services).toHaveLength(1);
    expect(r.body.services[0]).toMatchObject({ id: 's1', price: 80 });
  });

  test('DB error → 500 FAILED', async () => {
    db.query.mockImplementation(async () => { throw new Error('x'); });
    const r = await withUser(request(app()).get('/api/services')).expect(500);
    expect(r.body.error).toBe('FAILED');
  });

  test('audit #49 — each service carries its charge rule (when the fee is cut)', async () => {
    const manual = { ...SERVICE, id: 's1', engine_id: null, type: 'manual' };
    const land = { ...SERVICE, id: 's2', engine_id: 'land-scan', type: 'automated' }; // audit #14 — land-search left the rule map with its route
    const unknown = { ...SERVICE, id: 's3', engine_id: 'something-new', type: 'automated' };
    db.__routeQuery([
      ['FROM services s', { rows: [manual, land, unknown] }],
      ['FROM user_services WHERE user_id', { rows: [] }],
    ]);
    const r = await withUser(request(app()).get('/api/services')).expect(200);
    expect(r.body.services).toHaveLength(3);
    expect(r.body.services[0].charge_rule).toEqual(
      { rule: 'upfront', label: 'আগে কাটবে', detail: 'অর্ডার কনফার্মের সাথে সাথে' });
    expect(r.body.services[1].charge_rule).toEqual(
      { rule: 'success', label: 'সফল হলেই কাটবে', detail: 'রেকর্ড পেলেই' });
    expect(r.body.services[2].charge_rule).toBeNull(); // never guessed
  });
});

describe('GET /api/services/:id', () => {
  test('not found → 404 NOT_FOUND', async () => {
    db.__routeQuery([['FROM services s', { rows: [] }]]);
    await withUser(request(app()).get('/api/services/nope')).expect(404);
  });
  test('access disabled → 403 NO_ACCESS', async () => {
    db.__routeQuery([
      ['FROM services s', { rows: [{ ...SERVICE }] }],
      ['FROM user_services WHERE user_id', { rows: [{ custom_price: null, access_enabled: false }] }],
    ]);
    const r = await withUser(request(app()).get('/api/services/s1')).expect(403);
    expect(r.body.error).toBe('NO_ACCESS');
  });

  test('an office-closed manual service stays in the catalog and detail with open false', async () => {
    const paused = { ...SERVICE, schedule: { order_intake_open: false } };
    db.__routeQuery([['FROM services s', { rows: [paused] }]]);
    const api = app();
    const list = await withUser(request(api).get('/api/services')).expect(200);
    const detail = await withUser(request(api).get('/api/services/s1')).expect(200);
    expect(list.body.services[0]).toMatchObject({ id: 's1', open: false });
    expect(detail.body.service).toMatchObject({ id: 's1', open: false });
  });
});

describe('POST /api/orders', () => {
  function serviceHandlers(service = SERVICE) {
    return [
      ['FROM services WHERE id', { rows: [service] }],
      ['FROM user_services WHERE user_id', { rows: [] }],
      ['INSERT INTO orders', { rows: [{ id: 'o1', user_id: 'u1', service_id: service.id, status: 'new', price: service.price }] }],
      ['users WHERE id = $1 FOR UPDATE', { rows: [{ balance: 10000 }] }],
      ['wallet_apply', { rows: [{ new_balance: 9900, tx_id: 'tx9' }] }],
    ];
  }

  test('happy path → 201', async () => {
    db.__routeQuery(serviceHandlers());
    const r = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1', data: { a: 1 } }).expect(201);
    expect(r.body.order.id).toBe('o1');
    expect(db.withTransaction).toHaveBeenCalled();
  });

  test.each([
    ['male', '৩১/১২/২০১২', 1000],
    ['female', '01/01/2000', 1420],
    ['female', '2000-04-20', 1420],
    ['female', '31/12/2012', 1520],
    ['female', '01/01/2001', 1450],
    ['female', '29/02/2004', 1450],
    ['female', '31/12/1999', 1250],
    ['female', '01/01/2013', 1250],
  ])('uses the configured %s birth fee for %s', async (gender, birth_date, expected_payable) => {
    const service = { ...SERVICE, manual_birth_gender: 'male', manual_doc_count: 0, price: 1000 };
    const female = { ...service, id:'birth-female', manual_birth_gender: 'female', price: 1250, manual_birth_rates: { range: 1450, 2000: 1420, 2012: 1520 } };
    db.__routeQuery([
      ["WHERE manual_birth_gender IN", { rows: [{ ...service, manual_birth_rates: { 2012: 1100 } }, female] }],
      ...serviceHandlers(service),
    ]);
    const data = { gender, birth_date, child_name_bn: 'নমুনা', contact_phone: '01000000000',
      district: 'নমুনা জেলা', subdistrict: 'নমুনা উপজেলা', father_name_bn: 'নমুনা', mother_name_bn: 'নমুনা' };
    await withUser(request(app()).post('/api/orders')).send({ service_id: service.id, data, expected_payable }).expect(201);
    const insert = db.__client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO orders'));
    expect(insert[1][1]).toBe(gender === 'female' ? female.id : service.id);
    expect(insert[1][5]).toBe(expected_payable);
    expect(JSON.parse(insert[1][2]).gender).toBe(gender);
  });

  test('a stale birth order amount cannot debit the wallet', async () => {
    const service = { ...SERVICE, manual_birth_gender: 'female', manual_doc_count: 0, price: 1250 };
    db.__routeQuery([
      ["WHERE manual_birth_gender IN", { rows: [{ ...service, manual_birth_rates: { range: 1300 } }] }],
      ...serviceHandlers(service),
    ]);
    const data = { gender:'female', birth_date:'31/12/2012', child_name_bn:'নমুনা', contact_phone:'01000000000',
      district:'নমুনা', subdistrict:'নমুনা', father_name_bn:'নমুনা', mother_name_bn:'নমুনা' };
    const result = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: service.id, data, expected_payable: 1250 }).expect(409);
    expect(result.body.error).toBe('PRICE_CHANGED');
    expect(db.__client.query.mock.calls.some(([sql])=>/wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  test('the selected birth variant supplies its own document requirements', async () => {
    const service = { ...SERVICE, manual_birth_gender:'male', manual_doc_count:0, price:1000 };
    const female = { ...service, id:'birth-female', manual_birth_gender:'female',
      price:1250, manual_doc_count:1, documents_required:['Selected branch document'] };
    db.__routeQuery([['WHERE manual_birth_gender IN', {rows:[service, female]}], ...serviceHandlers(service)]);
    const data = { gender:'female', birth_date:'01/01/2008', child_name_bn:'নমুনা', contact_phone:'01000000000',
      district:'নমুনা', subdistrict:'নমুনা', father_name_bn:'নমুনা', mother_name_bn:'নমুনা' };
    const result = await withUser(request(app()).post('/api/orders'))
      .send({service_id:service.id, data, expected_payable:1250}).expect(400);
    expect(result.body).toEqual({error:'MISSING_DOCUMENTS', missing:['Selected branch document']});
    expect(db.__client.query.mock.calls.some(([sql])=>/wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  test('the unified birth catalog cannot charge for a closed option', async () => {
    const service = { ...SERVICE, manual_birth_gender:'male', manual_doc_count:0, price:1000 };
    const female = { ...service, id:'birth-female', manual_birth_gender:'female', schedule:{order_intake_open:false} };
    db.__routeQuery([['WHERE manual_birth_gender IN', {rows:[service, female]}], ...serviceHandlers(service)]);
    const result = await withUser(request(app()).post('/api/orders'))
      .send({service_id:service.id, data:{gender:'female',birth_date:'01/01/2008'}, expected_payable:1250}).expect(409);
    expect(result.body.error).toBe('BIRTH_RATE_UNAVAILABLE');
    expect(db.__client.query.mock.calls.some(([sql])=>/wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  test('sign copy recognizes a Bengali-digit NID and stores only the chosen form', async () => {
    const service = { ...SERVICE, manual_order_kind: 'nid_sign_copy', manual_doc_count: 0 };
    db.__routeQuery(serviceHandlers(service));
    const data = { sign_mode:'number', sign_number_type:'auto', sign_number:'০০০০০০০০০০', _manual_form:'old draft' };
    await withUser(request(app()).post('/api/orders')).send({ service_id: service.id, data }).expect(201);
    const insert = db.__client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO orders'));
    expect(JSON.parse(insert[1][2])).toEqual({
      sign_mode:'number', sign_number_type:'nid', sign_number:'0000000000', sign_birth_date:'',
    });
  });

  test('sign copy retains old name-and-address submissions', async () => {
    const service = { ...SERVICE, manual_order_kind: 'nid_sign_copy', manual_doc_count: 0 };
    db.__routeQuery(serviceHandlers(service));
    await withUser(request(app()).post('/api/orders'))
      .send({ service_id:service.id, data:{ _manual_form:'নমুনা নাম ও ঠিকানা' } }).expect(201);
    const insert = db.__client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO orders'));
    expect(JSON.parse(insert[1][2])).toEqual({ sign_mode:'address', _manual_form:'নমুনা নাম ও ঠিকানা' });
  });

  test('invalid sign copy input cannot debit the wallet', async () => {
    const service = { ...SERVICE, manual_order_kind: 'nid_sign_copy', manual_doc_count: 0 };
    db.__routeQuery(serviceHandlers(service));
    const data = { sign_mode:'number', sign_number_type:'nid', sign_number:'12345' };
    const result = await withUser(request(app()).post('/api/orders')).send({ service_id:service.id, data }).expect(400);
    expect(result.body.error).toBe('SIGN_NUMBER_INVALID');
    expect(db.__client.query.mock.calls.some(([sql])=>/wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  const signAddress = {
    sign_mode:'address',
    sign_applicant_name:'নমুনা নাম', sign_father_name:'নমুনা পিতা',
    sign_mother_name:'নমুনা মাতা', sign_birth_district:'নমুনা জন্ম জেলা',
    sign_voter_district:'নমুনা ভোটার জেলা', sign_voter_upazila:'নমুনা উপজেলা',
    sign_voter_union:'নমুনা ইউনিয়ন', sign_voter_ward:'৩', sign_voter_village:'নমুনা গ্রাম',
  };

  test('structured sign-copy address stores only submitted form fields and normalizes optional NIDs', async () => {
    const service = { ...SERVICE, manual_order_kind:'nid_sign_copy', manual_doc_count:0 };
    db.__routeQuery(serviceHandlers(service));
    await withUser(request(app()).post('/api/orders')).send({ service_id:service.id, data:{
      ...signAddress, sign_fellow_voter_nid:'০০০০ ০০০০০০', sign_spouse_name:' ', user_phone:'IGNORED',
    } }).expect(201);
    const insert = db.__client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO orders'));
    expect(JSON.parse(insert[1][2])).toEqual({ ...signAddress, sign_fellow_voter_nid:'0000000000' });
  });

  test.each([
    [{ sign_voter_village:'' }, 'SIGN_ADDRESS_REQUIRED'],
    [{ sign_mother_nid:'123' }, 'SIGN_ADDRESS_NID_INVALID'],
  ])('invalid sign-copy address is rejected before charging (%p)', async (patch, error) => {
    const service = { ...SERVICE, manual_order_kind:'nid_sign_copy', manual_doc_count:0 };
    db.__routeQuery(serviceHandlers(service));
    const result = await withUser(request(app()).post('/api/orders')).send({
      service_id:service.id, data:{ ...signAddress, ...patch, _manual_form:'old draft' },
    }).expect(400);
    expect(result.body.error).toBe(error);
    expect(db.__client.query.mock.calls.some(([sql]) => /wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  test('NID card orders accept the previous sample format and normalize the three fields', async () => {
    const service = { ...SERVICE, manual_order_kind:'nid_card' };
    db.__routeQuery(serviceHandlers(service));
    await withUser(request(app()).post('/api/orders')).send({service_id:service.id,
      data:{_manual_form:'Name- নমুনা নাম    nid no- ০০০০০০০০০০    dob- ৯/২/২০০৮'},
    }).expect(201);
    const insert=db.__client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO orders'));
    expect(JSON.parse(insert[1][2])).toEqual({
      cardholder_name:'নমুনা নাম',nid_number:'0000000000',nid_birth_date:'09/02/2008',
    });
  });

  test.each([
    ['auto', '০০০০০০০০০০', 'nid', '0000000000'],
    ['voter', '০০০০১২৩৪', 'voter', '00001234'],
    ['slip', 'TEST-০০১', 'slip', 'TEST-001'],
  ])('NID card checkout accepts %s with its chosen number and an optional date', async (type, number, savedType, savedNumber) => {
    const service = { ...SERVICE, manual_order_kind:'nid_card', manual_doc_count:0 };
    db.__routeQuery(serviceHandlers(service));
    await withUser(request(app()).post('/api/orders')).send({ service_id:service.id,
      data:{ card_number_type:type, card_number:number },
    }).expect(201);
    const insert = db.__client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO orders'));
    expect(JSON.parse(insert[1][2])).toEqual({
      card_number_type:savedType, card_number:savedNumber, card_birth_date:'',
    });
  });

  test.each([
    ['address', '0000000000', '', 'CARD_TYPE_REQUIRED'],
    ['nid', '12345', '', 'CARD_NUMBER_INVALID'],
    ['slip', 'TEST-001', '31/02/2008', 'CARD_DATE_INVALID'],
  ])('NID card checkout rejects invalid %s input without charging', async (type, number, date, error) => {
    const service = { ...SERVICE, manual_order_kind:'nid_card', manual_doc_count:0 };
    db.__routeQuery(serviceHandlers(service));
    const result = await withUser(request(app()).post('/api/orders')).send({ service_id:service.id,
      data:{ card_number_type:type, card_number:number, card_birth_date:date },
    }).expect(400);
    expect(result.body.error).toBe(error);
    expect(db.__client.query.mock.calls.some(([sql])=>/wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  test('NID card orders with invalid dates fail before any charge', async () => {
    const service = { ...SERVICE, manual_order_kind:'nid_card' };
    db.__routeQuery(serviceHandlers(service));
    const data={cardholder_name:'নমুনা',nid_number:'0000000000',nid_birth_date:'31/02/2008'};
    const result=await withUser(request(app()).post('/api/orders')).send({service_id:service.id,data}).expect(400);
    expect(result.body.error).toBe('CARD_DATE_INVALID');
    expect(db.__client.query.mock.calls.some(([sql])=>/wallet_apply|INSERT INTO orders/.test(sql))).toBe(false);
  });

  test('missing service_id → 400 MISSING_SERVICE', async () => {
    const r = await withUser(request(app()).post('/api/orders')).send({}).expect(400);
    expect(r.body.error).toBe('MISSING_SERVICE');
  });

  test('unknown service → 404 SERVICE_NOT_FOUND', async () => {
    db.__routeQuery([['FROM services WHERE id', { rows: [] }]]);
    const r = await withUser(request(app()).post('/api/orders')).send({ service_id: 'nope' }).expect(404);
    expect(r.body.error).toBe('SERVICE_NOT_FOUND');
  });

  test('closed service (schedule) → 403 SERVICE_CLOSED', async () => {
    const closed = { ...SERVICE, schedule: { days: [99], open: '00:00', close: '00:01' } };
    db.__routeQuery(serviceHandlers(closed));
    const r = await withUser(request(app()).post('/api/orders')).send({ service_id: 's1' }).expect(403);
    expect(r.body.error).toBe('SERVICE_CLOSED');
  });

  test('an office closure detected under the service lock blocks both the debit and the order', async () => {
    const schedule = { order_intake_open: false };
    db.__routeQuery([['FOR SHARE', { rows: [{ ...SERVICE, schedule }] }], ...serviceHandlers()]);
    const r = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1' }).expect(403);
    expect(r.body).toEqual({ error: 'SERVICE_CLOSED', schedule });
    const statements = db.__client.query.mock.calls.map(([sql]) => sql).join('\n');
    expect(statements).toContain('FOR SHARE');
    expect(statements).not.toMatch(/wallet_apply|INSERT INTO orders/);
  });

  test('a successful submission replays after the office closes', async () => {
    const paused = { ...SERVICE, schedule: { order_intake_open: false } };
    db.__routeQuery([
      ['FROM orders WHERE user_id', { rows: [{ id: 'saved-order', price: 100 }] }],
      ...serviceHandlers(paused),
    ]);
    const r = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1', idempotency_key: 'already-saved' }).expect(200);
    expect(r.body).toMatchObject({ order: { id: 'saved-order' }, duplicate: true });
    expect(db.__client.query.mock.calls.map(([sql]) => sql).join('\n')).not.toContain('wallet_apply');
  });

  test('an explicit open command resumes manual intake outside the legacy schedule', async () => {
    db.__routeQuery(serviceHandlers({ ...SERVICE, schedule: { open: '00:00', days: [99], order_intake_open: true } }));
    await withUser(request(app()).post('/api/orders')).send({ service_id: 's1' }).expect(201);
  });

  test('zero documents overrides outdated required names and keeps files out of new order metadata', async () => {
    const noDocs = { ...SERVICE, manual_doc_count: 0, documents_required: ['previous-file'] };
    db.__routeQuery(serviceHandlers(noDocs));
    await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1', documents: [{ type: 'previous-file' }] }).expect(201);
    const [, params] = db.__client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO orders'));
    expect(JSON.parse(params[3])).toEqual([]);
  });

  test('missing required documents → 400 MISSING_DOCUMENTS', async () => {
    const withDocs = { ...SERVICE, documents_required: ['nid_front', 'nid_back'] };
    db.__routeQuery(serviceHandlers(withDocs));
    const r = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1', documents: [{ type: 'nid_front' }] }).expect(400);
    expect(r.body.error).toBe('MISSING_DOCUMENTS');
    expect(r.body.missing).toEqual(['nid_back']);
  });

  test('B1#4/B2#9 — optional {name, required:false} doc missing does NOT block; required one still does', async () => {
    const withDocs = { ...SERVICE, documents_required: ['nid_front', { name: 'passport_copy', required: false }] };
    db.__routeQuery(serviceHandlers(withDocs));
    // Only the required doc uploaded; the optional one absent → order succeeds.
    const ok = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1', documents: [{ type: 'nid_front' }] }).expect(201);
    expect(ok.body.order.id).toBe('o1');

    // Required doc absent → still 400, and `missing` lists only the required name.
    db.__routeQuery(serviceHandlers(withDocs));
    const bad = await withUser(request(app()).post('/api/orders'))
      .send({ service_id: 's1', documents: [{ type: 'passport_copy' }] }).expect(400);
    expect(bad.body.error).toBe('MISSING_DOCUMENTS');
    expect(bad.body.missing).toEqual(['nid_front']);
  });

  test('insufficient balance → 402 INSUFFICIENT_BALANCE', async () => {
    db.__routeQuery([
      ['users WHERE id = $1 FOR UPDATE', { rows: [{ balance: 10 }] }],
      ...serviceHandlers(),
    ]);
    const r = await withUser(request(app()).post('/api/orders')).send({ service_id: 's1' }).expect(402);
    expect(r.body.error).toBe('INSUFFICIENT_BALANCE');
  });

  test("duplicate submit (DUPLICATE_TRANSACTION) returns existing order without clientKey scope crash", async () => {
    db.__routeQuery([
      ...serviceHandlers(),
      ["trxid IN", { rows: [{ "?column?": 1 }] }],
      ["SELECT * FROM orders WHERE user_id = $1 AND idempotency_key = $2", { rows: [{ id: "o_orig", idempotency_key: "test-key" }] }],
    ]);
    const r = await withUser(request(app()).post("/api/orders"))
      .send({ service_id: "s1", idempotency_key: "test-key" })
      .expect(200);
    expect(r.body.duplicate).toBe(true);
    expect(r.body.order.id).toBe("o_orig");
  });

});

describe('orders read + chat', () => {
  test('GET /api/orders paginates', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM orders o', { rows: [{ count: '3' }] }],
      ['FROM orders o JOIN services', { rows: [{ id: 'o1' }] }],
    ]);
    const r = await withUser(request(app()).get('/api/orders?page=2&limit=5')).expect(200);
    expect(r.body.total).toBe(3);
    expect(r.body.page).toBe(2);
    expect(r.body.limit).toBe(5);
  });

  test('a service filter constrains both the total and the paginated rows for the owner', async () => {
    const serviceId = 'da426b90-e01b-42a6-9393-90805221d0a1';
    const scopedCalls = [];
    db.__routeQuery([
      ['SELECT COUNT(*) FROM orders o', (sql, params) => {
        scopedCalls.push([sql, params]);
        return { rows: [{ count: '1' }] };
      }],
      ['FROM orders o JOIN services', (sql, params) => {
        scopedCalls.push([sql, params]);
        return { rows: [{ id: 'order-1', service_id: serviceId }] };
      }],
    ]);
    const result = await withUser(request(app()).get('/api/orders?service_id=' + serviceId + '&limit=5')).expect(200);
    expect(result.body.orders[0].service_id).toBe(serviceId);
    expect(scopedCalls).toHaveLength(2);
    for (const [sql, params] of scopedCalls) {
      expect(sql).toContain('o.user_id = $1');
      expect(sql).toContain('o.service_id = $2');
      expect(params.slice(0, 2)).toEqual(['u1', serviceId]);
    }
    expect(scopedCalls[1][1].slice(2)).toEqual([5, 0]);
  });

  test('an invalid service filter returns 400', async () => {
    const result = await withUser(request(app()).get('/api/orders?service_id=invalid')).expect(400);
    expect(result.body.error).toBe('INVALID_SERVICE');
  });

  test('the birth history joins both variants within the same owner and pagination', async () => {
    const primary = 'da426b90-e01b-42a6-9393-90805221d0a1';
    db.__routeQuery([
      ['SELECT COUNT(*) FROM orders o', {rows:[{count:'2'}]}],
      ['FROM orders o JOIN services', (sql, params) => {
        expect(sql).toContain('o.user_id = $1');
        expect(sql).toContain('requested.manual_birth_gender IS NOT NULL');
        expect(sql).toContain('s.manual_birth_gender IS NOT NULL');
        expect(params.slice(0,2)).toEqual(['u1', primary]);
        return {rows:[{id:'male-order',service_id:primary},{id:'female-order',service_id:'another-birth-id'}]};
      }],
    ]);
    const result = await withUser(request(app())
      .get('/api/orders?service_id=' + primary + '&scope=birth-registration&phase=past')).expect(200);
    expect(result.body.orders.map(order => order.id)).toEqual(['male-order','female-order']);
  });

  test('audit #52 — list rows carry service_type, and a refunded row carries delivered_before_refund', async () => {
    db.__routeQuery([
      ['SELECT COUNT(*) FROM orders o', { rows: [{ count: '2' }] }],
      ['FROM orders o JOIN services', { rows: [
        { id: 'o1', status: 'completed', service_type: 'manual' },
        { id: 'o2', status: 'refunded', service_type: 'automated' },
      ] }],
      ['FROM order_status_history', { rows: [{ '1': 1 }] }],
    ]);
    const r = await withUser(request(app()).get('/api/orders')).expect(200);
    expect(r.body.orders[0]).toMatchObject({ service_type: 'manual' });
    expect(r.body.orders[0].delivered_before_refund).toBeUndefined();
    expect(r.body.orders[1]).toMatchObject({ service_type: 'automated', delivered_before_refund: true });
  });

  test('GET /api/orders/:id of another user → 404 NOT_FOUND', async () => {
    db.__routeQuery([['WHERE o.id = $1 AND o.user_id = $2', { rows: [] }]]);
    await withUser(request(app()).get('/api/orders/other-id')).expect(404);
  });

  test('GET /api/orders/:id returns cancel_reason + refund split (audit #28)', async () => {
    db.__routeQuery([['WHERE o.id = $1 AND o.user_id = $2', { rows: [{
      id: 'o1', user_id: 'u1', service_id: 's1', status: 'cancelled', data: {}, documents: '[]',
      notes: null, price: 100, idempotency_key: 'k1', created_at: '2026-11-04T10:00:00.000Z',
      updated_at: '2026-11-04T10:00:00.000Z', cancel_reason: 'তথ্য ভুল ছিল',
      refund_balance: 60, refund_credit: 40, service_name: 'Test', service_name_bn: 'টেস্ট',
    }] }]]);
    const r = await withUser(request(app()).get('/api/orders/o1')).expect(200);
    expect(r.body.order).toMatchObject({
      status: 'cancelled', cancel_reason: 'তথ্য ভুল ছিল', refund_balance: 60, refund_credit: 40,
    });
    expect(r.body.order.admin_note).toBeUndefined();
  });

  test('POST /api/orders/:id/chat: empty/too-long → 400 INVALID_MESSAGE', async () => {
    const r1 = await withUser(request(app()).post('/api/orders/o1/chat')).send({ message: '  ' }).expect(400);
    expect(r1.body.error).toBe('INVALID_MESSAGE');
    const r2 = await withUser(request(app()).post('/api/orders/o1/chat')).send({ message: 'x'.repeat(2001) }).expect(400);
    expect(r2.body.error).toBe('INVALID_MESSAGE');
  });

  test('POST /api/orders/:id/chat happy → 201', async () => {
    db.__routeQuery([
      ['FROM orders WHERE id = $1 AND user_id', { rows: [{ id: 'o1' }] }],
      ['INSERT INTO chat_messages', { rows: [{ id: 'm1', sender: 'user', message: 'hi' }] }],
    ]);
    const r = await withUser(request(app()).post('/api/orders/o1/chat')).send({ message: 'hi' }).expect(201);
    expect(r.body.message.id).toBe('m1');
  });

  test('GET /api/orders/:id/messages → 200', async () => {
    db.__routeQuery([
      ['FROM orders WHERE id = $1 AND user_id', { rows: [{ id: 'o1' }] }],
      ['FROM order_support_messages m', { rows: [] }],
    ]);
    const r = await withUser(request(app()).get('/api/orders/o1/messages')).expect(200);
    expect(r.body.messages).toEqual([]);
  });
});

describe('wallet', () => {
  test('GET /api/wallet → balance + transactions', async () => {
    db.__routeQuery([
      ['SELECT balance FROM users WHERE id', { rows: [{ balance: '250.5' }] }],
      ['SELECT COUNT(*) FROM transactions WHERE user_id', { rows: [{ count: '1' }] }],
      ['FROM transactions WHERE user_id', { rows: [{ id: 't1' }] }],
    ]);
    const r = await withUser(request(app()).get('/api/wallet')).expect(200);
    expect(r.body.balance).toBe(250.5);
    expect(r.body.total).toBe(1);
  });

  test('GET /api/wallet?type=&status= filters server-side; pending rows carry sms_arrived (audit #35)', async () => {
    db.__routeQuery([
      ['SELECT balance FROM users WHERE id', { rows: [{ balance: '250.5' }] }],
      ['SELECT COUNT(*) FROM transactions WHERE user_id', { rows: [{ count: '1' }] }],
      ['FROM transactions WHERE user_id', { rows: [{
        id: 't1', type: 'recharge', amount: 500, method: 'bkash_payment', sender_no: '01712345678',
        trxid: 'TRX12345', status: 'pending', created_at: '2026-11-04T10:00:00.000Z', cancel_reason: null,
        coupon: null, sms_arrived: true,
      }] }],
    ]);
    const r = await withUser(request(app()).get('/api/wallet?type=recharge&status=pending')).expect(200);
    expect(r.body.transactions[0]).toMatchObject({ type: 'recharge', status: 'pending', sms_arrived: true });
    const countQ = db.query.mock.calls.find((c) => /SELECT COUNT\(\*\) FROM transactions/.test(c[0]));
    expect(countQ[0]).toContain('type = $2');
    expect(countQ[0]).toContain('status = $3');
    const rowsQ = db.query.mock.calls.find((c) => /SELECT id, type, amount, method/.test(c[0]));
    expect(rowsQ[0]).toContain('sms_arrived');
    expect(rowsQ[0]).toContain('type = $2');
    expect(rowsQ[0]).toContain('status = $3');
  });

  test('GET /api/wallet ignores unknown filter values (audit #35)', async () => {
    db.__routeQuery([
      ['SELECT balance FROM users WHERE id', { rows: [{ balance: '0' }] }],
      ['SELECT COUNT(*) FROM transactions WHERE user_id', { rows: [{ count: '0' }] }],
      ['FROM transactions WHERE user_id', { rows: [] }],
    ]);
    await withUser(request(app()).get('/api/wallet?type=nope&status=nope')).expect(200);
    const countQ = db.query.mock.calls.find((c) => /SELECT COUNT\(\*\) FROM transactions/.test(c[0]));
    expect(countQ[0]).not.toContain('type = $');
    expect(countQ[0]).not.toContain('status = $');
  });

  test('GET /api/wallet/recharge/:trxid → own transaction, case-insensitive (audit #38)', async () => {
    db.__routeQuery([
      ['UPPER(trxid) = UPPER($2)', { rows: [{
        id: 't1', type: 'recharge', amount: 500, method: 'bkash_payment', sender_no: '01712345678',
        trxid: 'TRX12345', status: 'approved', created_at: '2026-11-04T10:00:00.000Z', cancel_reason: null,
      }] }],
    ]);
    const r = await withUser(request(app()).get('/api/wallet/recharge/trx12345')).expect(200);
    expect(r.body.transaction).toMatchObject({ id: 't1', trxid: 'TRX12345', status: 'approved' });
    const q = db.query.mock.calls.find((c) => /UPPER\(trxid\) = UPPER\(\$2\)/.test(c[0]));
    expect(q[1]).toEqual(['u1', 'trx12345']); // own user only, case folded
  });

  test('GET /api/wallet/recharge/:trxid → 404 when absent (audit #38)', async () => {
    db.__routeQuery([['UPPER(trxid) = UPPER($2)', { rows: [] }]]);
    await withUser(request(app()).get('/api/wallet/recharge/NOPE123')).expect(404);
  });

  describe('POST /api/wallet/recharge validation', () => {
    const GOOD = { method: 'bkash_personal', sender_no: '01712345678', trxid: 'TRX12345', amount: 500 };
    test.each([
      ['bad method', { ...GOOD, method: 'paypal' }, 'INVALID_METHOD'],
      ['bad sender', { ...GOOD, sender_no: '123' }, 'INVALID_SENDER'],
      ['amount too small', { ...GOOD, amount: 5 }, 'INVALID_AMOUNT'],
      ['amount too big', { ...GOOD, amount: 100001 }, 'INVALID_AMOUNT'],
      ['amount NaN', { ...GOOD, amount: 'abc' }, 'INVALID_AMOUNT'],
      ['short trxid', { ...GOOD, trxid: 'ab' }, 'INVALID_TRXID'],
    ])('%s → 400 %s', async (_l, body, code) => {
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(body).expect(400);
      expect(r.body.error).toBe(code);
    });

    test('3 pending already → 400 TOO_MANY_PENDING', async () => {
      db.__routeQuery([['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '3' }] }]]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(GOOD).expect(400);
      expect(r.body.error).toBe('TOO_MANY_PENDING');
    });

    test('duplicate trxid → 409 DUP_TRXID', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [{ id: 't9' }] }],
      ]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(GOOD).expect(409);
      expect(r.body.error).toBe('DUP_TRXID');
    });

    test('duplicate trxid in different case → 409 DUP_TRXID (audit #23)', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        // the stored row is 'TRX12345'; the submit below sends 'trx12345'
        ['FROM transactions WHERE UPPER(trxid)', { rows: [{ id: 't9', user_id: 'u1', amount: 500, status: 'approved', created_at: '2026-11-04T10:00:00.000Z' }] }],
      ]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send({ ...GOOD, trxid: 'trx12345' }).expect(409);
      expect(r.body.error).toBe('DUP_TRXID');
      expect(r.body.existing_tx).toMatchObject({ amount: 500, status: 'approved' });
    });

    test('duplicate trxid + 3 pending → 409 DUP_TRXID, not TOO_MANY_PENDING (audit #31)', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '3' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [{ id: 't9', user_id: 'u1', amount: 500, status: 'pending', created_at: '2026-11-04T10:00:00.000Z' }] }],
      ]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(GOOD).expect(409);
      expect(r.body.error).toBe('DUP_TRXID');
      expect(r.body.existing_tx).toMatchObject({ amount: 500, status: 'pending' });
    });

    test('duplicate → user is told the original status, neutrally (audit #32)', async () => {
      // fresh TrxID: fraudAlertOnce throttles per user+trxid, and the
      // earlier DUP tests already consumed 'TRX12345'
      const push = require('../../utils/push');
      const wa = require('../../utils/whatsapp');
      const userSpy = jest.spyOn(push, 'notifyUser').mockResolvedValue({ ok: true });
      const waSpy = jest.spyOn(wa, 'notifyDuplicateTrxid').mockResolvedValue({ ok: true });
      const adminSpy = jest.spyOn(push, 'notifyDuplicateTrxid').mockResolvedValue({ ok: true });
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [{ id: 't9', user_id: 'u1', amount: 500, status: 'pending', created_at: '2026-11-04T10:00:00.000Z' }] }],
      ]);
      try {
        const r = await withUser(request(app()).post('/api/wallet/recharge')).send({ ...GOOD, trxid: 'TRX99999' }).expect(409);
        expect(r.body.error).toBe('DUP_TRXID');
        expect(userSpy).toHaveBeenCalledWith(expect.anything(), 'u1', 'ℹ️ এই TrxID-র রিচার্জ আগেই আছে',
          expect.stringContaining('অবস্থা: পেন্ডিং'), '/wallet.html');
        expect(userSpy.mock.calls[0][3]).not.toContain('সম্পন্ন হয়ে গেছে');
        expect(userSpy.mock.calls[0][3]).not.toContain('ব্লক');
        expect(waSpy).toHaveBeenCalledWith(expect.anything(), 'u1',
          expect.objectContaining({ status: 'pending', sameUser: true }));
        expect(adminSpy).toHaveBeenCalledWith(expect.anything(),
          expect.objectContaining({ status: 'pending' }), 'u1');
      } finally {
        userSpy.mockRestore(); waSpy.mockRestore(); adminSpy.mockRestore();
      }
    });

    test('SMS with same TrxID but different amount → 409 TRXID_AMOUNT_MISMATCH', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [] }],
        ['FROM incoming_sms', { rows: [{ amount: '50' }] }],
      ]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(GOOD).expect(409);
      expect(r.body).toMatchObject({ error: 'TRXID_AMOUNT_MISMATCH', sms_amount: 50 });
    });

    test('happy path → 201', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [] }],
        ['INSERT INTO transactions', { rows: [{ id: 't1', status: 'pending' }] }],
      ]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(GOOD).expect(201);
      expect(r.body.transaction.id).toBe('t1');
    });
    test('auto-match late-arriving form: amount > SMS_MAX_AUTO_APPROVE stays pending', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [] }],
        ['INSERT INTO transactions', { rows: [{ id: 't2', user_id: 'u1', amount: 60000, trxid: 'TRXBIG', status: 'pending' }] }],
        ['FROM incoming_sms', { rows: [{ id: 'sms2', amount: 60000, trxid: 'TRXBIG' }] }],
        ['INSERT INTO activity_log', { rows: [] }],
      ]);
      const BIG = { method: 'bkash_personal', sender_no: '01712345678', trxid: 'TRXBIG', amount: 60000 };
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(BIG).expect(201);
      expect(r.body.transaction.id).toBe('t2');
      expect(r.body.transaction.status).toBe('pending');
    });

    test('auto-match late-arriving form path → approved without double notification', async () => {
      db.__routeQuery([
        ['type = \'recharge\' AND status = \'pending\'', { rows: [{ count: '0' }] }],
        ['FROM transactions WHERE UPPER(trxid)', { rows: [] }],
        ['INSERT INTO transactions', { rows: [{ id: 't1', user_id: 'u1', amount: 500, method: 'bkash_personal', trxid: 'TRX12345', status: 'pending' }] }],
        ['SELECT id, trxid, matched_recharge_id FROM incoming_sms', { rows: [{ id: 'sms1', trxid: 'TRX12345', matched_recharge_id: null }] }],
        ['WHERE id <> $1', { rows: [] }],
        ['FROM incoming_sms', { rows: [{ id: 'sms1', amount: 500, trxid: 'TRX12345', raw_message: 'You have received Tk 500.00 from 01712345678. TrxID TRX12345.', raw_sender: 'bKash' }] }],
        ['WHERE id = $1 AND status = \'pending\' AND type = \'recharge\'', { rows: [{ id: 't1', user_id: 'u1', amount: 500, method: 'bkash_personal', trxid: 'TRX12345', status: 'pending' }] }],
        ['SELECT * FROM wallet_apply', { rows: [{ new_balance: '600', tx_id: 't1' }] }],
        ['UPDATE transactions SET admin_id = NULL', { rows: [] }],
        ['UPDATE incoming_sms SET matched_recharge_id', { rows: [{ id: 'sms1' }] }],
        ['INSERT INTO activity_log', { rows: [] }],
      ]);
      const r = await withUser(request(app()).post('/api/wallet/recharge')).send(GOOD).expect(201);
      expect(r.body.transaction.id).toBe('t1');
      expect(r.body.transaction.status).toBe('approved');
    });

  });
});

describe('POST /api/wallet/recharge/auto — number-only Auto (late SMS)', () => {
  const BKASH_SMS = 'You have received Tk 500.00 from 01712345678. TrxID 9HXK2LQM4N. New balance Tk 1200.00.';
  const TX = { id: 'auto1', user_id: 'u1', type: 'recharge', amount: 500, method: 'bkash_personal', sender_no: '01712345678', trxid: null, status: 'pending' };
  const SMS = { id: 's1', amount: 500, sender: '01712345678', method: 'bkash', trxid: '9HXK2LQM4N', matched_recharge_id: null, parse_status: 'parsed', raw_message: BKASH_SMS, raw_sender: '16247' };

  test('late SMS (>30 min) still auto-matches by amount+sender: no time window', async () => {
    // The bug: tryAutoMatchBySender only looked at SMS from the last
    // 30 minutes, so a late SMS never matched a waiting Auto recharge
    // and no retry ever ran. The window is gone; the guards that stay
    // are exact amount + sender + method, an unmatched parsed SMS with
    // a real TrxID, direction 'in', and exactly one candidate.
    db.__routeQuery([
      ['SELECT * FROM transactions WHERE user_id', { rows: [] }],
      ['SELECT COUNT(*) FROM transactions WHERE user_id', { rows: [{ count: '0' }] }],
      ['INSERT INTO transactions', { rows: [TX] }],
      ['SELECT * FROM incoming_sms', { rows: [SMS] }],
      ['SELECT id, trxid, matched_recharge_id FROM incoming_sms', { rows: [{ id: 's1', trxid: '9HXK2LQM4N', matched_recharge_id: null }] }],
      ['WHERE id <> $1', { rows: [] }],
      ["status = 'approved' AND type = 'recharge'", { rows: [] }],
      ['WHERE id = $1 AND status = \'pending\' AND type = \'recharge\'', { rows: [TX] }],
      ['SELECT * FROM wallet_apply', { rows: [{ new_balance: '600', tx_id: 'auto1' }] }],
      ['UPDATE transactions SET admin_id = NULL', { rows: [] }],
      ['UPDATE incoming_sms SET matched_recharge_id', { rows: [{ id: 's1' }] }],
      ['INSERT INTO activity_log', { rows: [] }],
    ]);
    const r = await withUser(request(app()).post('/api/wallet/recharge/auto'))
      .send({ method: 'bkash_personal', sender_no: '01712345678', amount: 500 }).expect(201);
    expect(r.body.transaction.id).toBe('auto1');
    expect(r.body.transaction.status).toBe('approved');
    const wallet = db.__client.query.mock.calls.find((c) => /SELECT \* FROM wallet_apply/.test(c[0]));
    expect(wallet).toBeDefined();
    // The SMS lookup must carry NO time window — the regression
    // assertion: with the window present, this query contains it.
    const lookup = db.__client.query.mock.calls.find((c) => /SELECT \* FROM incoming_sms/.test(c[0]));
    expect(lookup).toBeDefined();
    expect(lookup[0]).not.toContain("INTERVAL '30 minutes'");
    // Exact values only — a wrong amount or sender can never match.
    expect(lookup[1]).toEqual([500, '01712345678', 'bkash']);
  });

  test('no matching SMS (wrong amount/sender) → stays pending, no credit', async () => {
    db.__routeQuery([
      ['SELECT * FROM transactions WHERE user_id', { rows: [] }],
      ['SELECT COUNT(*) FROM transactions WHERE user_id', { rows: [{ count: '0' }] }],
      ['INSERT INTO transactions', { rows: [TX] }],
      ['SELECT * FROM incoming_sms', { rows: [] }],
    ]);
    const r = await withUser(request(app()).post('/api/wallet/recharge/auto'))
      .send({ method: 'bkash_personal', sender_no: '01712345678', amount: 500 }).expect(201);
    expect(r.body.transaction.id).toBe('auto1');
    expect(r.body.transaction.status).toBe('pending');
    expect(db.__client.query.mock.calls.filter((c) => /SELECT \* FROM wallet_apply/.test(c[0]))).toHaveLength(0);
  });
});

describe('POST /api/wallet/coupon (security fix: transaction + CODE_TOO_LONG)', () => {
  function couponHandlers(coupon) {
    return [
      ['FROM coupons WHERE code', { rows: coupon ? [coupon] : [] }],
      ['SELECT COALESCE(SUM(ABS(amount)),0) AS s FROM transactions', { rows: [{ s: '1000' }] }],
      ['INSERT INTO daily_cashback_redemptions', { rows: [] }],
      ['SELECT balance FROM users WHERE id', { rows: [{ balance: '150' }] }],
      ['INSERT INTO service_credits', { rows: [{ id: 'sc1' }] }],
      ['name_bn, name FROM services', { rows: [{ name_bn: 'জন্ম নিবন্ধন', name: 'Birth Registration' }] }],
    ];
  }
  const post = (code) => withUser(request(app()).post('/api/wallet/coupon')).send(code === undefined ? {} : { code });

  test('missing code → 400 MISSING_CODE', async () => {
    const r = await post(undefined).expect(400);
    expect(r.body.error).toBe('MISSING_CODE');
  });

  test('overlong code → 400 CODE_TOO_LONG (no DB hit)', async () => {
    const r = await post('X'.repeat(41)).expect(400);
    expect(r.body.error).toBe('CODE_TOO_LONG');
    expect(db.withTransaction).not.toHaveBeenCalled();
  });

  test('unknown code → 404 INVALID_CODE', async () => {
    db.__routeQuery(couponHandlers(null));
    const r = await post('NOPE').expect(404);
    expect(r.body.error).toBe('INVALID_CODE');
  });

  test('expired code → 400 EXPIRED_CODE', async () => {
    db.__routeQuery(couponHandlers({
      id: 'c1', code: 'OLD', type: 'cashback', percent: 0, amount: 50,
      expires_at: new Date(Date.now() - 1000).toISOString(), user_id: null, status: 'active',
    }));
    const r = await post('OLD').expect(400);
    expect(r.body.error).toBe('EXPIRED_CODE');
  });

  test("another user's code → 403 NOT_YOUR_CODE", async () => {
    db.__routeQuery(couponHandlers({
      id: 'c1', code: 'THEIRS', type: 'cashback', percent: 0, amount: 50,
      expires_at: null, user_id: 'someone-else', status: 'active',
    }));
    const r = await post('THEIRS').expect(403);
    expect(r.body.error).toBe('NOT_YOUR_CODE');
  });

  test('zero-value coupon → 400 ZERO_VALUE', async () => {
    db.__routeQuery(couponHandlers({
      id: 'c1', code: 'ZERO', type: 'cashback', percent: 0, amount: 0,
      expires_at: null, user_id: null, status: 'active',
    }));
    const r = await post('ZERO').expect(400);
    expect(r.body.error).toBe('ZERO_VALUE');
  });

  test('fixed-amount coupon → 200 credited', async () => {
    db.__routeQuery(couponHandlers({
      id: 'c1', code: 'SAVE50', type: 'cashback', percent: 0, amount: 50,
      expires_at: null, user_id: null, status: 'active',
    }));
    const r = await post('save50').expect(200);
    expect(r.body).toMatchObject({ ok: true, credited: 50, balance: 150 });
    expect(db.withTransaction).toHaveBeenCalled(); // race-safe path
  });

  test('percent coupon computes from approved debits', async () => {
    db.__routeQuery(couponHandlers({
      id: 'c2', code: 'P10', type: 'cashback', percent: 10, amount: 0,
      expires_at: null, user_id: null, status: 'active',
    }));
    const r = await post('P10').expect(200);
    expect(r.body.credited).toBe(100); // 10% of 1000
  });

  const SVC = '11111111-1111-1111-1111-111111111111';
  const svcCoupon = { id: 'c9', code: 'CBSVC', type: 'cashback', percent: 0, amount: 40,
    service_id: SVC, expires_at: null, user_id: null, status: 'active' };

  // Strict service lock (owner rule, 2026-10-21): the old H-2
  // prior-order gate is retired. A scoped coupon redeems WITHOUT
  // any prior-order condition, but its value becomes a locked
  // service credit — the wallet balance is never credited.
  test('service cashback coupon redeems into a locked service credit (no prior order needed)', async () => {
    db.__routeQuery([...couponHandlers(svcCoupon)]);
    const r = await post('CBSVC').expect(200);
    expect(r.body).toMatchObject({ ok: true, credited: 40, service_locked: true, service_name: 'জন্ম নিবন্ধন' });
    const ins = db.__client.query.mock.calls.find((c) => /INSERT INTO service_credits/.test(c[0]));
    expect(ins).toBeTruthy();
    expect(ins[1]).toEqual(expect.arrayContaining([SVC, 40]));
    const credit = db.__client.query.mock.calls.find((c) => /wallet_apply/.test(c[0]));
    expect(credit).toBeFalsy(); // balance NOT credited for scoped coupons
  });

  test('scoped percent coupon computes from that service spend, still locked', async () => {
    db.__routeQuery([
      ['FROM orders', { rows: [{ s: '400' }] }], // SUM(price) FROM orders for the scoped service
      ...couponHandlers({ ...svcCoupon, id: 'c10', code: 'CBPCT', percent: 10, amount: 0 }),
    ]);
    const r = await post('CBPCT').expect(200);
    expect(r.body).toMatchObject({ credited: 40, service_locked: true });
  });

  test('recharge cashback coupon with both amount and percent credits fixed amount directly', async () => {
    db.__routeQuery(couponHandlers({
      id: 'c3', code: 'CB-1234', type: 'cashback', percent: 10, amount: 25,
      expires_at: null, user_id: null, status: 'active', recharge_id: 'r1',
    }));
    const r = await post('CB-1234').expect(200);
    expect(r.body).toMatchObject({ ok: true, credited: 25, balance: 150 });
  });

  test('DUPLICATE_TRANSACTION → 409 ALREADY_REDEEMED', async () => {
    db.__routeQuery([
      ['FROM coupons WHERE code', { rows: [{ id: 'c1', code: 'D', type: 'cashback', percent: 0, amount: 10, expires_at: null, user_id: null, status: 'active' }] }],
      ['wallet_apply', () => { throw new Error('DUPLICATE_TRANSACTION on ref'); }],
    ]);
    const r = await post('D').expect(409);
    expect(r.body.error).toBe('ALREADY_REDEEMED');
  });

  test('coupon SELECT uses FOR UPDATE row lock', async () => {
    db.__routeQuery(couponHandlers({
      id: 'c1', code: 'L', type: 'cashback', percent: 0, amount: 10,
      expires_at: null, user_id: null, status: 'active',
    }));
    await post('L').expect(200);
    const sel = db.__client.query.mock.calls.find((c) => /FROM coupons WHERE code/.test(c[0]));
    expect(sel[0]).toMatch(/FOR UPDATE/);
  });
});

describe('notices + banners', () => {
  test('GET /api/notices → 200', async () => {
    db.__routeQuery([['FROM notices', { rows: [{ id: 'n1' }] }]]);
    const r = await withUser(request(app()).get('/api/notices')).expect(200);
    expect(r.body.notices).toHaveLength(1);
  });
  test('GET /api/banners?type=banner filters; invalid type ignored', async () => {
    db.__routeQuery([['FROM banners', { rows: [] }]]);
    await withUser(request(app()).get('/api/banners?type=banner')).expect(200);
    const q = db.query.mock.calls.find((c) => /FROM banners/.test(c[0]));
    expect(q[0]).toContain('AND type = $1');
    db.__reset();
    db.__routeQuery([['FROM banners', { rows: [] }]]);
    await withUser(request(app()).get('/api/banners?type=evil')).expect(200);
    const q2 = db.query.mock.calls.find((c) => /FROM banners/.test(c[0]));
    expect(q2[0]).not.toContain('evil');
  });
});

describe('order document download (2026-10-15)', () => {
  const docsJson = JSON.stringify([
    { filename: 'delivery-abc123.pdf', originalname: 'certificate.pdf', uploaded_by: 'admin' },
    { filename: 'order-xyz789.jpg', originalname: 'nid.jpg', uploaded_by: 'customer' },
  ]);
  test('GET /orders/:id/documents/:filename → 404 when order not owned', async () => {
    db.__routeQuery([['FROM orders WHERE id=$1 AND user_id=$2', { rows: [] }]]);
    await withUser(request(app()).get('/api/orders/o1/documents/delivery-abc123.pdf')).expect(404);
    db.__reset();
  });
  test('GET /orders/:id/documents/:filename → 404 when filename not in order docs', async () => {
    db.__routeQuery([['FROM orders WHERE id=$1 AND user_id=$2', { rows: [{ documents: docsJson }] }]]);
    await withUser(request(app()).get('/api/orders/o1/documents/evil.pdf')).expect(404);
    db.__reset();
  });
  test('GET /orders/:id/documents/:filename → 404 when file missing on disk', async () => {
    // P2: admin files pass the delivery gate only on
    // completed/delivered/refunded orders — this row is delivered,
    // so the missing disk file (not the gate) produces the 404.
    db.__routeQuery([['FROM orders WHERE id=$1 AND user_id=$2', { rows: [{ status: 'delivered', documents: docsJson }] }]]);
    await withUser(request(app()).get('/api/orders/o1/documents/delivery-abc123.pdf')).expect(404);
    db.__reset();
  });
  test('GET /orders/:id/documents/:filename → 200 when documents is a JSONB array (production shape)', async () => {
    // Production regression: orders.documents is JSONB, so pg returns a
    // live array — a bare JSON.parse(array) throws and the handler used
    // to 404 DOCUMENT_NOT_FOUND even though History listed the file.
    const fs = require('fs');
    const path = require('path');
    const dir = '/opt/all-in-one-abc-authentic/uploads/orders';
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, 'delivery-abc123.pdf');
    fs.writeFileSync(fp, '%PDF-1.4 delivered');
    try {
      const docsArray = [
        { type: 'text', value: 'Order details' },
        { filename: 'delivery-abc123.pdf', originalname: 'certificate.pdf', uploaded_by: 'admin' },
        { filename: 'order-xyz789.jpg', originalname: 'nid.jpg', uploaded_by: 'customer' },
      ];
      db.__routeQuery([['FROM orders WHERE id=$1 AND user_id=$2', { rows: [{ status: 'delivered', documents: docsArray }] }]]);
      const r = await withUser(request(app()).get('/api/orders/o1/documents/delivery-abc123.pdf')).expect(200);
      expect(r.headers['content-type']).toContain('application/pdf');
      expect(r.text || (r.body && r.body.toString())).toContain('delivered');
    } finally {
      fs.unlinkSync(fp);
      db.__reset();
    }
  });
});
