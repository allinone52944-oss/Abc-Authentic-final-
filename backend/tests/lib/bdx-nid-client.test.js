const { lookupBdxNid } = require('../../lib/bdxNidClient');
const { buildAutoNidReportPdf } = require('../../lib/autoNidReportPdf');

const input = { type: 'backup', nid: '0000000000', dob: '1901-02-03', apiKey: 'test-only-key' };
const identity = { name: 'পরীক্ষার রেকর্ড', nationalId: input.nid, dateOfBirth: input.dob };
const addresses = { presentAddress: 'Current Sample Address', permanentAddress: 'Permanent Sample Address' };

function reply(response, httpStatus = 200, status = 200, metadata = {}) {
  return new Response(JSON.stringify({ ...metadata, http_status: httpStatus, response }), { status });
}

describe('BD-X NID adapter', () => {
  test.each([
    ['backup', '/api-portal/api/s-v-becup.php'],
    ['premium', '/api-portal/api/of-sv-copy.php'],
    ['half', '/api-portal/api/sv-half.php'],
  ])('routes %s to the documented HTTPS endpoint', async (type, endpoint) => {
    const data = type === 'premium' ? { ...identity, ...addresses } : identity;
    const fetchImpl = jest.fn().mockResolvedValue(reply({ status: 'success', data }));
    await expect(lookupBdxNid({ ...input, type }, fetchImpl)).resolves.toMatchObject({
      nationalId: input.nid,
      dateOfBirth: input.dob,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [[url, opts]] = fetchImpl.mock.calls;
    expect(url.origin).toBe('https://api.bd-x.com');
    expect(url.pathname).toBe(endpoint);
    expect(Object.fromEntries(url.searchParams)).toEqual({ key: input.apiKey, nid: input.nid, dob: input.dob });
    expect(opts).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) });
  });

  test.each(['backup', 'half'])('%s accepts a direct success object only for the matching identity', async type => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: identity })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 'success', data: { ...identity, dateOfBirth: '1901-02-04' },
      })));
    await expect(lookupBdxNid({ ...input, type }, fetchImpl))
      .resolves.toMatchObject({ nationalId: identity.nationalId, dateOfBirth: identity.dateOfBirth });
    await expect(lookupBdxNid({ ...input, type }, fetchImpl))
      .rejects.toMatchObject({ code: 'provider_unavailable', reason: 'identity_not_matched' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test.each([
    { success: false, status: 'success', data: identity },
    { success: 'false', status: 'success', data: identity },
    { success: true, status: null, data: identity },
    { success: true, http_status: 400, data: identity },
    { success: true, data: identity, response: null },
  ])('rejects a contradictory direct Backup result %#', async data => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response(JSON.stringify(data)));
    await expect(lookupBdxNid(input, fetchImpl))
      .rejects.toMatchObject({ code: 'provider_unavailable', reason: 'invalid_envelope' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('a direct success does not broaden the Premium response contract', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: identity })));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl))
      .rejects.toMatchObject({ code: 'provider_unavailable', reason: 'invalid_envelope' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test.each(['backup', 'half'])('%s accepts an unwrapped matching record and rejects a different identity', async type => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(identity)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...identity, nationalId: '0000000001' })));
    await expect(lookupBdxNid({ ...input, type }, fetchImpl)).resolves.toMatchObject({
      nationalId: input.nid, dateOfBirth: input.dob,
    });
    await expect(lookupBdxNid({ ...input, type }, fetchImpl))
      .rejects.toMatchObject({ code: 'provider_unavailable', reason: 'identity_not_matched' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('matches an explicitly returned legacy NID and retains the current NID for the report', async () => {
    const oldNid = '0000000000123';
    const fetchImpl = jest.fn().mockResolvedValue(reply({ status: 'success', data: {
      ...identity, oldNid, presentAddress: { upazila: 'Sample Upazila' },
    } }));
    await expect(lookupBdxNid({ ...input, nid: oldNid }, fetchImpl)).resolves.toMatchObject({
      nationalId: input.nid, presentAddress: 'Sample Upazila',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test.each(['backup', 'half', 'premium'])('%s matches a 17-digit legacy NID without changing the request number', async type => {
    const oldNid = '19011234567890123';
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, oldNid } }))
      .mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, oldNid, dateOfBirth: '1901-02-04' } }));
    const lookup = { ...input, type, nid: oldNid };
    await expect(lookupBdxNid(lookup, fetchImpl)).resolves.toMatchObject({
      nationalId: identity.nationalId, dateOfBirth: identity.dateOfBirth,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0].searchParams.get('nid')).toBe(oldNid);
    await expect(lookupBdxNid(lookup, fetchImpl)).rejects.toMatchObject({
      code: 'provider_unavailable', reason: 'identity_not_matched',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('enriches the Premium address line with useful structured fields and keeps both addresses separate', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(reply({ status: 'success', data: {
      ...identity,
      presentAddress: {
        addressLine: 'Current Sample Road, Current Sample District',
        villageOrRoad: 'Current Sample Road',
        district: 'Current Sample District',
        upazila: 'Current Sample Upazila',
        postOffice: 'Current Sample Post Office',
        postCode: '0000',
        mouzaMoholla: 'Current Sample Mouza',
        region: 'Current Sample Region',
      },
      permanentAddress: {
        villageOrRoad: 'Permanent Sample Road',
        upozila: 'Permanent Sample Upazila',
        district: 'Permanent Sample District',
      },
      photo: 'https://example.invalid/photo',
      religion: 'Sample religion',
      occupation: 'Sample profession',
      birthDay: 'Monday',
      age: '55',
    } }));
    const record = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    expect(record.presentAddress).toContain('Current Sample Road, Current Sample District');
    expect(record.presentAddress.match(/Current Sample District/g)).toHaveLength(1);
    for (const part of ['Current Sample Upazila', 'Current Sample Post Office', '0000', 'Current Sample Mouza', 'Current Sample Region']) {
      expect(record.presentAddress).toContain(part);
    }
    for (const part of ['Permanent Sample Road', 'Permanent Sample Upazila', 'Permanent Sample District']) {
      expect(record.permanentAddress).toContain(part);
    }
    expect(record.presentAddress).not.toContain('Permanent Sample');
    expect(record.permanentAddress).not.toContain('Current Sample');
    expect(record).not.toHaveProperty('photo');
    expect(record.religion).toBe('Sample religion');
    expect(record.profession).toBe('Sample profession');
    expect(record).not.toHaveProperty('birthDay');
    expect(record).not.toHaveProperty('age');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('keeps a complete Premium address line without adding the same postal code in another script', async () => {
    const addressLine = 'Sample Road, Sample Post Office ০০০০, Sample District';
    const fetchImpl = async () => reply({ status: 'success', data: {
      ...identity,
      ...addresses,
      presentAddress: {
        addressLine, villageOrRoad: 'Sample Road', postOffice: 'Sample Post Office',
        postCode: '0000', district: 'Sample District',
      },
    } });
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl))
      .resolves.toMatchObject({ presentAddress: addressLine });
  });

  test.each(['premium', 'half', 'backup'])('downloads the %s portrait without passing the API key to the media host', async type => {
    const photo = 'https://apisheba.com/api-portal/images/sample-portrait.jpg';
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, photo } }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }));
    const record = await lookupBdxNid({ ...input, type }, fetchImpl);
    expect(record.portrait).toEqual(Buffer.from(bytes));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, options] = fetchImpl.mock.calls[1];
    expect(url.href).toBe(photo);
    expect(options).toMatchObject({ redirect: 'error', headers: { Accept: 'image/jpeg, image/png' } });
    expect(options.headers).not.toHaveProperty('Authorization');
  });

  test('embeds a Premium PNG returned next to data and served as generic binary', async () => {
    const photo = 'https://apisheba.com/api-portal/images/sample-portrait.png';
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAKCAIAAAAGpYjXAAAAFElEQVR4nGPcp+DFgA0wYRUdRhIAKgEBPLQA/HYAAAAASUVORK5CYII=', 'base64');
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'success', data: identity, photo }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));

    const record = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    const pdf = await buildAutoNidReportPdf({ type: 'premium', label: 'SV Copy Premium', record });
    expect(pdf.toString('latin1')).toMatch(/\/Subtype \/Image\b/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('rejects a non-image body served as generic binary', async () => {
    const photo = 'https://apisheba.com/api-portal/images/sample-portrait.jpg';
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, photo } }))
      .mockResolvedValueOnce(new Response('<html>error</html>', { headers: { 'Content-Type': 'application/octet-stream' } }));

    const record = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    expect(record).not.toHaveProperty('portrait');
  });

  test.each([
    ['/api-portal/images/full/sample-portrait.jpg?token=sample#photo', 'https://api.bd-x.com/api-portal/images/full/sample-portrait.jpg?token=sample'],
    ['http://apisheba.com/api-portal/images/sample-portrait.jpg', 'https://apisheba.com/api-portal/images/sample-portrait.jpg'],
  ])('downloads an allowed provider portrait using HTTPS for %s', async (photo, expectedUrl) => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ ...identity, photo }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }));
    const record = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    expect(record.portrait).toEqual(bytes);
    expect(fetchImpl.mock.calls[1][0].href).toBe(expectedUrl);
    expect(fetchImpl.mock.calls[1][1].redirect).toBe('error');
  });

  test.each([
    'https://api.bd-x.com/api-portal/api/sv-copy.php',
    'https://api.bd-x.com.evil.invalid/api-portal/images/sample-portrait.jpg',
    'https://api.bd-x.com:8443/api-portal/images/sample-portrait.jpg',
    'https://api.bd-x.com@evil.invalid/api-portal/images/sample-portrait.jpg',
  ])('does not fetch an unrestricted image URL', async photo => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(reply({ ...identity, photo }));
    const record = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    expect(record).not.toHaveProperty('portrait');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test.each(['data:image/jpeg;base64,', ''])('uses a valid inline portrait without a second HTTP request %#', async prefix => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetchImpl = jest.fn().mockResolvedValueOnce(reply({
      ...identity, photo: prefix + bytes.toString('base64'),
    }));
    const record = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    expect(record.portrait).toEqual(bytes);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('a photo request failure leaves the verified Premium report data available', async () => {
    const photo = 'https://apisheba.com/api-portal/images/sample-portrait.jpg';
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, photo } }))
      .mockRejectedValueOnce(new Error('Optional media request failed'));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl))
      .resolves.toMatchObject({ nameBn: identity.name, nationalId: identity.nationalId, dateOfBirth: identity.dateOfBirth });
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/api-portal/api/of-sv-copy.php', '/api-portal/images/sample-portrait.jpg',
    ]);
  });

  test('a confirmed free Premium miss embeds the portrait of the fallback record', async () => {
    const photo = 'https://apisheba.com/api-portal/images/sample-portrait.jpg';
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'not_found' }, 404, 404, { charged: false, amount: 0 }))
      .mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, photo } }, 200, 200, { charged: true, amount: 24 }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }));

    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).resolves.toHaveProperty('portrait', bytes);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/api-portal/api/of-sv-copy.php', '/api-portal/api/sv-copy.php', '/api-portal/images/sample-portrait.jpg',
    ]);
  });

  test('a slow first paid response can finish without a duplicate lookup', async () => {
    jest.useFakeTimers();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const fetchImpl = jest.fn((_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setTimeout(() => resolve(reply({ status: 'success', data: identity }, 200, 200,
        { charged: true, amount: 24 })), 45_000);
    }));
    try {
      const result = lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
      const delivery = expect(result).resolves.toMatchObject({ nationalId: identity.nationalId });
      await jest.advanceTimersByTimeAsync(45_000);
      await delivery;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
      jest.useRealTimers();
    }
  });

  test('a verified response near the lookup deadline still gets its own portrait download window', async () => {
    const lookup = new AbortController();
    const media = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      if (ms === 65_000) return lookup.signal;
      if (ms === 8_000) return media.signal;
      throw new Error('Unexpected timeout');
    });
    const photo = 'https://apisheba.com/api-portal/images/sample-portrait.jpg';
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetchImpl = jest.fn().mockResolvedValueOnce(reply({ status: 'success', data: { ...identity, photo } }))
      .mockImplementationOnce(async (url, { signal }) => {
        lookup.abort();
        signal.throwIfAborted();
        return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });
      });
    try {
      const result = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
      expect(result.portrait).toEqual(bytes);
      expect(fetchImpl.mock.calls[1][1].signal).toBe(media.signal);
    } finally {
      timeout.mockRestore();
    }
  });

  test.each([
    ['presentAddress', null],
    ['permanentAddress', {}],
    ['presentAddress', '-'],
    ['permanentAddress', { addressLine: '—', district: 'N/A' }],
  ])('keeps the other Premium address when %s is unavailable %#', async (field, value) => {
    const fetchImpl = jest.fn().mockResolvedValue(reply({ status: 'success', data: {
      ...identity, ...addresses, [field]: value,
    } }, 200, 200, { charged: false, amount: 0 }));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).resolves.toMatchObject({
      nationalId: input.nid, dateOfBirth: input.dob, ...addresses, [field]: '',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('returns verified Premium identity data from cache without any address', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(reply({ status: 'success', data: identity }, 200, 200, {
      charged: false, from_cache: true, amount: 0,
    }));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).resolves.toMatchObject({
      nationalId: input.nid, dateOfBirth: input.dob, presentAddress: '', permanentAddress: '',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('queries the previous Premium endpoint once after an explicitly free miss using the same deadline', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'not_found', data: null }, 404, 404, { charged: false, amount: 0 }))
      .mockResolvedValueOnce(reply({ status: 'success', data: {
        ...identity, presentAddress: { villageOrRoad: 'Fallback Sample Road', upazila: 'Fallback Sample Upazila' },
      } }, 200, 200, { charged: true, amount: 24 }));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).resolves.toMatchObject({
      nationalId: input.nid, presentAddress: 'Fallback Sample Road, Fallback Sample Upazila', permanentAddress: '',
    });
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/api-portal/api/of-sv-copy.php', '/api-portal/api/sv-copy.php',
    ]);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(url.origin).toBe('https://api.bd-x.com');
      expect(Object.fromEntries(url.searchParams)).toEqual({ key: input.apiKey, nid: input.nid, dob: input.dob });
      expect(options).toMatchObject({ method: 'GET', redirect: 'error', signal: fetchImpl.mock.calls[0][1].signal });
      expect(options.signal).toBe(fetchImpl.mock.calls[0][1].signal);
    }
  });

  test.each([true, false])('returns the fallback miss with its own debit status %s and makes no third call', async charged => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(reply({ status: 'not_found' }, 200, 200, { charged: false }))
      .mockResolvedValueOnce(reply({ status: 'not_found' }, 404, 404, { charged }));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).rejects.toMatchObject({
      code: 'record_not_found', providerCharged: charged,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test.each([
    [{ status: 'not_found' }, { charged: 'false' }, 200, 'record_not_found'],
    [{ status: 'not_found' }, { charged: false, amount: 24 }, 200, 'record_not_found'],
    [{ status: 'not_found', data: identity }, { charged: false }, 200, 'record_not_found'],
    [{ status: 'not_found', ...identity }, { charged: false }, 200, 'record_not_found'],
    [{ status: 'not_found', presentAddress: 'Partial Sample Address' }, { charged: false }, 200, 'record_not_found'],
    [{ status: 'error' }, { charged: false }, 503, 'provider_unavailable'],
    [{ status: 'success', data: { ...identity, nationalId: '0000000001' } }, { charged: false }, 200, 'provider_unavailable'],
  ])('does not fall back after an ambiguous or unavailable Premium result %#', async (response, metadata, status, code) => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(reply(response, status, status, metadata));
    const failed = lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    await expect(failed).rejects.toMatchObject({ code });
    await expect(failed).rejects.not.toHaveProperty('providerCharged');
    await expect(failed).rejects.not.toHaveProperty('confirmedEmptyResult');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('an empty Premium response without debit metadata permits a customer retry without automatic failover', async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(reply({ status: 'not_found' }, 200, 200));
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).rejects.toMatchObject({
      code: 'record_not_found', confirmedEmptyResult: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('separates transport and provider statuses without recording a private error body', async () => {
    const validEnvelope = jest.fn(async () => reply({ status: 'error', message: 'private provider detail' }, 400, 404));
    const unreadable = jest.fn(async () => new Response('private provider detail', { status: 404 }));

    await expect(lookupBdxNid({ ...input, type: 'premium' }, validEnvelope)).rejects.toMatchObject({
      reason: 'provider_http_error',
      shape: 'http_transport=404 provider_payload_status=400',
    });
    await expect(lookupBdxNid({ ...input, type: 'premium' }, unreadable)).rejects.toMatchObject({
      reason: 'invalid_response_body',
      shape: 'http_transport=404 provider_payload_status=unavailable body_read=complete',
    });
    expect(validEnvelope).toHaveBeenCalledTimes(1);
    expect(unreadable).toHaveBeenCalledTimes(1);
  });

  test('accepts a matching 6 June birth date and rejects a 6 January mismatch for a 17-digit Premium input', async () => {
    const nid = '19930000000000001';
    const record = { ...identity, pin: nid, dateOfBirth: '06 Jun 1993' };
    const fetchImpl = jest.fn(async () => reply({ status: 'success', data: record }));

    await expect(lookupBdxNid({ ...input, type: 'premium', nid, dob: '1993-06-06' }, fetchImpl))
      .resolves.toMatchObject({ dateOfBirth: '1993-06-06' });
    expect(fetchImpl.mock.calls[0][0].searchParams.get('dob')).toBe('1993-06-06');
    await expect(lookupBdxNid({ ...input, type: 'premium', nid, dob: '1993-01-06' }, fetchImpl))
      .rejects.toMatchObject({ reason: 'identity_not_matched' });
  });

  test.each([
    ['0000000001', input.dob, 'nid_match=false dob_match=true'],
    [input.nid, '1901-02-04', 'nid_match=true dob_match=false'],
    ['0000000001', '1901-02-04', 'nid_match=false dob_match=false'],
  ])('reports only identity match flags when Premium rejects a record %#', async (nationalId, dateOfBirth, flags) => {
    const fetchImpl = jest.fn(async () => reply({
      status: 'success', data: { ...identity, nationalId, dateOfBirth },
    }, 200, 200, { charged: true, amount: 24 }));

    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).rejects.toMatchObject({
      reason: 'identity_not_matched',
      providerCharged: true,
      shape: 'http_transport=200 provider_payload_status=200 ' + flags,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('checks Premium identity before returning the address result', async () => {
    const fetchImpl = async () => reply({ status: 'success', data: {
      ...identity, ...addresses, nationalId: '0000000001',
    } });
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  test.each([
    [200, 200, 'record_not_found'],
    [404, 404, 'record_not_found'],
    [502, 500, 'provider_unavailable'],
  ])('confirms Premium debit on HTTPS %s with provider status %s without leaking the response', async (status, httpStatus, code) => {
    const fetchImpl = jest.fn().mockResolvedValue(reply({
      status: 'not_found', message: 'Private response body',
    }, httpStatus, status, { charged: true, from_cache: false, amount: 24 }));
    const failed = lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    await expect(failed).rejects.toMatchObject({ message: code, code, providerCharged: true });
    await expect(failed).rejects.not.toHaveProperty('cause');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('confirms a Premium debit without returning an unmatched record', async () => {
    const fetchImpl = async () => reply({ status: 'success', data: {
      ...identity, ...addresses, nationalId: '0000000001',
    } }, 200, 200, { charged: true });
    await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl)).rejects.toMatchObject({
      message: 'provider_unavailable', code: 'provider_unavailable', providerCharged: true,
    });
  });

  test.each([
    { http_status: 502, response: {}, charged: false },
    { http_status: 502, response: {}, charged: 'true' },
    { http_status: 502, response: {}, charged: true, from_cache: true },
    { http_status: 502, response: {}, charged: true, amount: 0 },
    { http_status: '502', response: {}, charged: true },
    { http_status: 502, charged: true },
  ])('does not confirm a Premium debit from ambiguous or malformed envelopes %#', async payload => {
    const fetchImpl = async () => new Response(JSON.stringify(payload), { status: 502 });
    const failed = lookupBdxNid({ ...input, type: 'premium' }, fetchImpl);
    await expect(failed).rejects.toThrow(/^provider_unavailable$/);
    await expect(failed).rejects.not.toHaveProperty('providerCharged');
  });

  test('does not confirm a Premium debit from unreadable JSON or a failed connection', async () => {
    const malformed = lookupBdxNid({ ...input, type: 'premium' }, async () =>
      new Response('{"charged":true', { status: 502 }));
    const disconnected = lookupBdxNid({ ...input, type: 'premium' }, async url => {
      throw new Error('Connection failed: ' + url);
    });
    for (const failed of [malformed, disconnected]) {
      await expect(failed).rejects.toThrow(/^provider_unavailable$/);
      await expect(failed).rejects.not.toHaveProperty('providerCharged');
    }
  });

  test.each(['backup', 'half'])('retains the %s miss code and preserves a confirmed provider debit', async type => {
    const fetchImpl = async () => reply({ status: 'not_found' }, 404, 404, { charged: true });
    const failed = lookupBdxNid({ ...input, type }, fetchImpl);
    await expect(failed).rejects.toMatchObject({ code: 'record_not_found', providerCharged: true });
  });

  test.each(['backup', 'half', 'premium'])('%s exposes an explicit, uncharged rejection without silently repeating the call', async type => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(reply({ status: 'error' }, 400, 200, { charged: false, amount: 0 }));
    await expect(lookupBdxNid({ ...input, type }, fetchImpl)).rejects.toMatchObject({
      code: 'provider_unavailable', providerCharged: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('normalizes the nested record and exposes only the allowed fields', async () => {
    const fetchImpl = async () => reply({ status: 'success', data: {
      ...identity,
      nameEn: 'Example Record',
      father: 'Fictional Father',
      mother: 'Fictional Mother',
      dateOfBirth: '০৩-০২-১৯০১',
      presentAddress: { addressLine: 'Example Address', district: 'Unused' },
      permanentAddress: { villageOrRoad: 'Example Road', district: 'Example District' },
      photo: 'https://example.invalid/photo',
      religion: 'Private field',
    } });
    await expect(lookupBdxNid(input, fetchImpl)).resolves.toEqual({
      nameBn: identity.name,
      nameEn: 'Example Record',
      fatherName: 'Fictional Father',
      motherName: 'Fictional Mother',
      nationalId: input.nid,
      pin: '',
      dateOfBirth: input.dob,
      gender: '',
      presentAddress: 'Example Address',
      permanentAddress: 'Example Road, Example District',
    });
  });

  test('accepts the documented flat record matched by PIN and omits half-copy addresses', async () => {
    const fetchImpl = async () => reply({
      nameBn: identity.name, fatherName: 'Example', nationalId: '0000000001',
      pin: '00000000000000000', dateOfBirth: input.dob, presentAddress: 'Private address',
    });
    const result = await lookupBdxNid({ ...input, type: 'half', nid: '00000000000000000' }, fetchImpl);
    expect(result).toMatchObject({ nameBn: identity.name, pin: '00000000000000000' });
    expect(result).not.toHaveProperty('presentAddress');
    expect(result).not.toHaveProperty('permanentAddress');
  });

  test.each([
    { nationalId: '0000000001' },
    { dateOfBirth: '1901-02-04' },
    { name: '' },
  ])('rejects unmatched or incomplete data %#', async invalid => {
    const fetchImpl = async () => reply({ status: 'success', data: { ...identity, ...invalid } });
    await expect(lookupBdxNid(input, fetchImpl)).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  test('separates an explicit no-record response from unknown provider errors', async () => {
    await expect(lookupBdxNid(input, async () => reply({ status: 'not_found' }, 404, 404)))
      .rejects.toMatchObject({ code: 'record_not_found' });
    await expect(lookupBdxNid(input, async () => reply({ status: 'error' })))
      .rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  test('does not forward the credential or lookup values in failed request errors', async () => {
    const failure = lookupBdxNid(input, async url => { throw new Error(`Request failed ${url}`); });
    await expect(failure).rejects.toThrow(/^provider_unavailable$/);
    await expect(failure).rejects.not.toHaveProperty('cause');
  });

  test('rejects an over-limit body even when content-length is absent', async () => {
    const oversized = new Response(new Uint8Array(4 * 1024 * 1024 + 1));
    await expect(lookupBdxNid(input, async () => oversized))
      .rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  test('never calls the provider for an unrecognized product or invalid date', async () => {
    const fetchImpl = jest.fn();
    await expect(lookupBdxNid({ ...input, type: '__proto__' }, fetchImpl))
      .rejects.toMatchObject({ code: 'provider_unavailable' });
    await expect(lookupBdxNid({ ...input, dob: '1901-02-29' }, fetchImpl))
      .rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});


test.each([
  [404, { charged: false, amount: 0, not_found: true }],
  [404, { charged: false, http_status: 400, response: { status: 'error', data: [] } }],
  [400, { charged: false, response: null }],
  [200, { charged: false, success: false, data: null }],
])('empty free response permits manual retry only %#', async (status, payload) => {
  const fetchImpl = jest.fn(async () => Response.json(payload, { status }));
  await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl))
    .rejects.toMatchObject({ providerCharged: false, manualRetryOnly: true });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test.each([{}, { charged: false, amount: 24 }, { charged: true },
  { charged: false, data: identity }, { charged: false, response: { charged: true } },
  { charged: false, success: true }, { charged: false, response: { status: 'success' } },
])('ambiguous 404 retains duplicate protection %#', async payload => {
  const fetchImpl = jest.fn(async () => Response.json(payload, { status: 404 }));
  await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl))
    .rejects.not.toHaveProperty('providerCharged', false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test.each([
  { status: 'not_found' }, { success: false, message: 'No data found.' },
  { status: 'error', message: 'কোনো তথ্য পাওয়া যায়নি।' },
  { http_status: 400, response: { code: 'no_data', data: [] } },
  { not_found: true, data: null },
])('Premium direct 404 miss %# allows only a manual retry', async payload => {
  const fetchImpl = jest.fn(async () => Response.json(payload, { status: 404 }));
  await expect(lookupBdxNid({ ...input, type: 'premium' }, fetchImpl))
    .rejects.toMatchObject({ code: 'record_not_found', confirmedEmptyResult: true, manualRetryOnly: true });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test.each([{ charged: true }, { amount: 22 }, { success: true }, { data: identity },
  { response: { charged: true } }, { message: 'Route not found' }, { code: 'payment_required' },
])('Premium 404 with conflicting evidence %# stays protected', async extra => {
  const fetchImpl = jest.fn(async () => Response.json({ status: 'not_found', ...extra }, { status: 404 }));
  const failure = await lookupBdxNid({ ...input, type: 'premium' }, fetchImpl).catch(e => e);
  expect(failure.confirmedEmptyResult).not.toBe(true);
  expect(failure.providerCharged).not.toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
