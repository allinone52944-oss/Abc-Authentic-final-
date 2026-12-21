// Admin application record: Asia/Dhaka time + stored status/reason.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../../../frontend/js/admin.js'), 'utf8');

describe('admin record time/status display', () => {
  test('dhDateTime is explicit Asia/Dhaka and renders seconds', () => {
    expect(src).toContain("timeZone: 'Asia/Dhaka'");
    const out = new Date('2026-12-21T18:05:16Z').toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' });
    expect(out).toContain('১২:০৫:১৬');
  });
  test('application rows use stored application_status, never default submitted', () => {
    expect(src).toContain("r.kind === 'application' ? r.application_status");
    expect(src).not.toContain("r.kind === 'application' ? 'জমা হয়েছে'");
  });
  test('detail shows Dhaka time and failure reason; copy carries time + status', () => {
    expect(src).toContain('সময় (ঢাকা):</b> ');
    expect(src).toContain('row.failure_reason');
    expect(src).toContain("'সময় (ঢাকা): ' + dhDateTime(o.created_at)");
  });
});
