'use strict';

// Telegram notifier tests — mocked fetch only, never a real network
// call. The bot token here is a fake test value, never a real one.

const telegramNotify = require('../../lib/telegramNotify');
const { notifyOrder, notifyVerify, notifySuccess, notifyPaidFailure, notifyReportReady, maskName, maskPhone, dhakaTime } = telegramNotify;
const CHANNEL_ID = '-1009876543210';

const FAKE_TOKEN = 'TESTTOKEN';
const FAKE_STICKER = 'TEST-STICKER-FILE-ID';

function okFetch() {
  return jest.fn().mockResolvedValue({ ok: true });
}

describe('telegramNotify masking', () => {
  test('maskName shows only the first 2 characters + ***', () => {
    expect(maskName('জাগাতপ্রিয়া')).toBe('জা***');
    expect(maskName('Rahim')).toBe('Ra***');
    expect(maskName('A')).toBe('A***');
  });

  test('maskName never leaks a full name or HTML', () => {
    expect(maskName('')).toBe('***');
    expect(maskName(null)).toBe('***');
    expect(maskName('<b>Karim</b>')).not.toContain('<b>');
    expect(maskName('<b>Karim</b>')).toContain('***');
  });

  test('maskPhone shows first 2 + last 2, middle masked', () => {
    expect(maskPhone('01712345678')).toBe('01XXXXXXX78');
    expect(maskPhone('0123')).toBe('01XX');
    expect(maskPhone('')).toBe('***');
    expect(maskPhone(null)).toBe('***');
  });

  test('dhakaTime is "28 Nov 2026, 07:00 PM" shaped', () => {
    expect(dhakaTime(new Date('2026-11-28T13:00:00Z'))).toMatch(/^\d{2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} (AM|PM)$/);
    // 13:00 UTC = 19:00 Asia/Dhaka.
    expect(dhakaTime(new Date('2026-11-28T13:00:00Z'))).toContain('07:00 PM');
  });
});

describe('telegramNotify sending', () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_CHAT_ID = CHANNEL_ID;
    delete process.env.TELEGRAM_ANIMATED_STICKER_ID;
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  test('no-op when TELEGRAM_BOT_TOKEN is missing (never throws, no fetch)', async () => {
    const fetchImpl = okFetch();
    await expect(notifyOrder({
      userName: 'জাগাতপ্রিয়া', userPhone: '01712345678',
      serviceLabel: 'NID Server Copy (Premium)', fee: 150, orderId: 'abc-123',
    }, fetchImpl)).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('order posts masked HTML to the configured channel', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const fetchImpl = okFetch();
    await expect(notifyOrder({
      userName: 'জাগাতপ্রিয়া', userPhone: '01712345678',
      serviceLabel: 'NID Server Copy (Premium)', fee: 150, orderId: 'abc-123',
    }, fetchImpl)).resolves.toBe(true);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`);
    const body = JSON.parse(opts.body);
    expect(body.chat_id).toBe(CHANNEL_ID);
    expect(body.parse_mode).toBe('HTML');
    expect(body.reply_markup.inline_keyboard).toEqual([[{
      text: 'অর্ডার দেখুন ↗',
      url: 'https://abc-authentic.store/orders.html',
      style: 'success',
    }]]);
    expect(body.text).not.toContain('https://abc-authentic.store');
    expect(body.text).toContain('<b>নতুন অর্ডার গ্রহণ করা হয়েছে</b>');
    expect(body.text).toContain('<b>জা***</b>');
    expect(body.text).toContain('01XXXXXXX78');
    expect(body.text).toContain('NID Server Copy (Premium)');
    expect(body.text).toContain('৳১৫০');
    expect(body.text).toContain('#abc-123');
    const [heading, summary, details] = body.text.split('\n\n');
    expect(heading).toBe('<b>ALL IN ONE</b>\n🛍️ <b>নতুন অর্ডার গ্রহণ করা হয়েছে</b>');
    expect(summary).toContain('<blockquote>📌 <b>সেবা</b> · NID Server Copy (Premium)');
    expect(details).toContain('👤 <b>গ্রাহক</b> · <b>জা***</b> · 01XXXXXXX78');
    expect(details).toMatch(/🕒 <b>সময়<\/b> · <i>\d{2} [A-Za-z]+ \d{4}, .+ · ঢাকা<\/i>$/);
    // No full identifier ever leaves the server.
    expect(body.text).not.toContain('জাগাতপ্রিয়া');
    expect(body.text).not.toContain('01712345678');
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  test('the destination comes from TELEGRAM_CHAT_ID', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    process.env.TELEGRAM_CHAT_ID = '-999';
    const fetchImpl = okFetch();
    await notifyOrder({
      userName: 'Karim', userPhone: '01800000000',
      serviceLabel: 'TIN', fee: 0, orderId: 'x1',
    }, fetchImpl);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).chat_id).toBe('-999');
  });

  test('a missing destination does not send notifications to a previous group', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    const fetchImpl = okFetch();
    await expect(notifyOrder({}, fetchImpl)).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('verify posts the verify format', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const fetchImpl = okFetch();
    await notifyVerify({
      userName: 'Fatema', userPhone: '01633334444', type: 'TIN Certificate', fee: 50, orderId: 'verify-123456',
    }, fetchImpl);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.text).toContain('🛡️ <b>যাচাই সফল</b>');
    expect(body.text).toContain('<b>Fa***</b>');
    expect(body.text).toContain('TIN Certificate');
    expect(body.reply_markup.inline_keyboard[0][0].url).toBe('https://abc-authentic.store/history.html');
    expect(body.text).toContain('৳৫০');
    expect(body.text).toContain('<b>রেফারেন্স</b> · <code>#verify-1…</code>');
    expect(body.text).not.toContain('অর্ডার');
    expect(body.text).not.toContain('Fatema');
  });

  test('manual charge notice shows the fee and service history', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const fetchImpl = okFetch();
    await telegramNotify.notifyManualCharge({
      userName: 'Example', userPhone: '01000000000',
      serviceLabel: 'জন্ম সনদ', fee: 5, orderId: 'manual-fixture',
    }, fetchImpl);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.text).toContain('হাতে পূরণ করা সনদের চার্জ সম্পন্ন');
    expect(body.text).toContain('৳৫');
    expect(body.text).toContain('ঢাকা');
    expect(body.text).not.toContain('যাচাই সফল');
    expect(body.reply_markup.inline_keyboard[0][0].url).toBe('https://abc-authentic.store/history.html');
  });

  test('success posts the owner-approved headline, masked, with fee + order', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const fetchImpl = okFetch();
    await expect(notifySuccess({
      userName: 'জাগাতপ্রিয়া', userPhone: '01712345678',
      serviceLabel: 'NID Server Copy (Premium)', fee: 150, orderId: 'ord-9',
    }, fetchImpl)).resolves.toBe(true);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.reply_markup.inline_keyboard[0][0].url).toBe('https://abc-authentic.store/history.html');
    // Headline wording is owner-approved — exact, never reworded.
    expect(body.text).toContain('<b>অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে।</b>');
    expect(body.text).toMatch(/^✦ <b>ALL IN ONE<\/b> · স্বয়ংক্রিয় সেবা\n\n/);
    expect(body.text).toContain('👤 <b>গ্রাহক</b> · জা***');
    expect(body.text).not.toContain('01XXXXXXX78');
    expect(body.text).toContain('📄 <b>NID Server Copy (Premium)</b>\n✅ <b>অভিনন্দন!');
    expect(body.text).not.toContain('ফাইল ডাউনলোডের জন্য প্রস্তুত');
    expect(body.text).toContain('৳১৫০');
    expect(body.text).toContain('<b>রেফারেন্স</b> · <code>#ord-9</code>\n💳 <b>ফি</b> · <b>৳১৫০</b></blockquote>');
    expect(body.text).toMatch(/🕒 <b>সময়<\/b> · <i>\d{2} [A-Za-z]+ \d{4}, \d{2}:\d{2} (AM|PM) · ঢাকা<\/i>$/);
    expect(body.text).not.toContain('অর্ডার');
    expect(body.text).not.toContain('জাগাতপ্রিয়া');
    expect(body.text).not.toContain('01712345678');
  });

  test('ABC Engine unlock notice opens the wallet ledger', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const fetchImpl = okFetch();
    await expect(notifySuccess({
      userName: 'Fixture customer', serviceLabel: 'ABC Engine', fee: 60, transactionHistory: true,
    }, fetchImpl)).resolves.toBe(true);
    const notice = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(notice.text).toContain('<b>ABC Engine</b>');
    expect(notice.text).toContain('৳৬০');
    expect(notice.text).not.toContain('Fixture customer');
    expect(notice.reply_markup.inline_keyboard[0][0].url)
      .toBe('https://abc-authentic.store/wallet.html#walletHistory');
  });

  test('success is a no-op without a token and never throws on failure', async () => {
    const fetchImpl = okFetch();
    await expect(notifySuccess({
      userName: 'Karim', userPhone: '01700000000',
      serviceLabel: 'TIN', fee: 10, orderId: 'n1',
    }, fetchImpl)).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();

    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const failingFetch = jest.fn().mockRejectedValue(new Error('network down'));
    await expect(notifySuccess({
      userName: 'Karim', userPhone: '01700000000',
      serviceLabel: 'TIN', fee: 10, orderId: 'n2',
    }, failingFetch)).resolves.toBe(false);
  });

  test('sticker is sent after the text only when configured', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const fetchImpl = okFetch();
    await notifyOrder({
      userName: 'Karim', userPhone: '01700000000',
      serviceLabel: 'TIN', fee: 10, orderId: 's1',
    }, fetchImpl);
    // No sticker configured: text only.
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    process.env.TELEGRAM_ANIMATED_STICKER_ID = FAKE_STICKER;
    fetchImpl.mockClear();
    await notifyOrder({
      userName: 'Karim', userPhone: '01700000000',
      serviceLabel: 'TIN', fee: 10, orderId: 's2',
    }, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [stickerUrl, stickerOpts] = fetchImpl.mock.calls[1];
    expect(stickerUrl).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendSticker`);
    expect(JSON.parse(stickerOpts.body)).toMatchObject({
      chat_id: CHANNEL_ID,
      sticker: FAKE_STICKER,
    });
  });

  test('a Telegram failure never throws and never blocks', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    process.env.TELEGRAM_ANIMATED_STICKER_ID = FAKE_STICKER;
    const failingFetch = jest.fn().mockRejectedValue(new Error('network down'));
    await expect(notifyOrder({
      userName: 'Karim', userPhone: '01700000000',
      serviceLabel: 'TIN', fee: 10, orderId: 'f1',
    }, failingFetch)).resolves.toBe(false);

    expect(failingFetch).toHaveBeenCalledTimes(1);
    const notOkFetch = jest.fn().mockResolvedValue({ ok: false, status: 403 });
    await expect(notifyVerify({
      userName: 'Karim', userPhone: '01700000000', type: 'TIN',
    }, notOkFetch)).resolves.toBe(false);

    // A failing sticker send must not fail the text send either.
    process.env.TELEGRAM_ANIMATED_STICKER_ID = FAKE_STICKER;
    const flakyFetch = jest.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('sticker boom'));
    await expect(notifyVerify({
      userName: 'Karim', userPhone: '01700000000', type: 'TIN',
    }, flakyFetch)).resolves.toBe(true);
    expect(flakyFetch).toHaveBeenCalledTimes(2);
  });

  test('logs the Telegram rejection without logging the request URL or payload', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 429 });
    try {
      await expect(notifyVerify({ type: 'Sample' }, fetchImpl)).resolves.toBe(false);
      expect(warning.mock.calls).toEqual([['[telegram-notify] rejected', 'sendMessage', 429]]);
    } finally {
      warning.mockRestore();
    }
  });

  test('a paid miss explains the outcome without a celebratory sticker or the full reference', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    process.env.TELEGRAM_ANIMATED_STICKER_ID = FAKE_STICKER;
    const fetchImpl = okFetch();
    await expect(notifyPaidFailure({
      userName: 'Sample Person', userPhone: '01801234567', fee: 1234.5,
      serviceLabel: 'Test <Service>', orderId: 'deadbeef-1234-4567-a123-000000000001',
    }, fetchImpl)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.text).toContain('চার্জ হয়েছে, রিপোর্ট পাওয়া যায়নি');
    expect(body.text).toContain('💳 <b>কাটা হয়েছে</b> · <b>৳১,২৩৪.৫</b>');
    expect(body.text).toContain('Test &lt;Service&gt;');
    expect(body.text).toContain('<b>রেফারেন্স</b> · <code>#deadbeef…</code>');
    expect(body.text).not.toContain('deadbeef-1234');
    expect(body.link_preview_options).toEqual({ is_disabled: true });
  });

  test('a ready report sends once for the owning order and engine', async () => {
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    const originalFetch = global.fetch;
    const fetchImpl = okFetch();
    global.fetch = fetchImpl;
    const db = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ name: 'Sample Person', phone: '01801234567', price: '50' }] })
      .mockResolvedValueOnce({ rows: [] }) };
    const order = { userId: 'u1', orderId: 'report-id', engineId: 'nid-server-report', serviceLabel: 'Report' };
    try {
      await expect(Promise.all([notifyReportReady(db, order), notifyReportReady(db, order)])).resolves.toEqual([true, false]);
      expect(db.query).toHaveBeenCalledWith(expect.stringContaining("IS DISTINCT FROM 'true'"), ['report-id', 'u1', 'nid-server-report']);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
      expect(body.text).toContain('📄 <b>Report</b>\n✅ <b>অভিনন্দন! আপনার কাজটি সফলভাবে সম্পন্ন হয়েছে।</b>\nফাইল ডাউনলোডের জন্য প্রস্তুত');
    } finally {
      global.fetch = originalFetch;
    }
  });

});
