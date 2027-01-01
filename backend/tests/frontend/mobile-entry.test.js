const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '../../../frontend', file), 'utf8');
const html = read('bdris-apply.html');
test.each(['home','flow'])('session startup in %s keeps background feedback passive', view => {
  const ctx = { S: { view }, note: jest.fn(), socket: { emit: jest.fn() }, armStartWatchdog: jest.fn() };
  vm.runInNewContext(html.slice(html.indexOf('function startSession()'), html.indexOf('function armStartWatchdog()')), ctx);
  ctx.startSession();
  expect(ctx.socket.emit).toHaveBeenCalledTimes(1);
  expect(ctx.armStartWatchdog).toHaveBeenCalledTimes(1);
  expect(ctx.note).toHaveBeenCalledTimes(view === 'home' ? 0 : 1);
  expect(html).toContain("if (S.view !== 'home') note(sameSession");
});
test('reserve space only until the ABC summary is mounted', () => {
  expect(read('css/abc-engine.css')).toMatch(/:has\(> h1:only-child\)::after\s*\{[^}]*height: 1rem/);
});
