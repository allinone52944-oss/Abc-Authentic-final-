const {test} = require('node:test');
const assert = require('node:assert/strict');
const {BdrisNavigator} = require('../services/BdrisNavigator');
const {BdrisEngineV2} = require('../server');
const {isBdrisUnreachable} = require('../core/bdrisReachability');

for (const failure of ['reset', '503']) {
  test('startup skips DOM polling on ' + failure, async () => {
    let requests = 0, polls = 0;
    const nav = new BdrisNavigator({
      async goto() {
        requests++;
        if (failure === 'reset') throw new Error('net::ERR_CONNECTION_RESET');
        return { status: () => 503 };
      },
      async evaluate() { polls++; },
      async waitForSelector() { polls++; },
      async waitForTimeout() { polls++; }
    });
    await assert.rejects(nav.gotoForm(), isBdrisUnreachable);
    assert.equal(requests, 2);
    assert.equal(polls, 0);
  });
}
test('an empty pool coalesces recovery and shutdown cancels it', async () => {
  const engine = Object.assign(Object.create(BdrisEngineV2.prototype), {
    warmPoolTarget: 1, bdrisBreaker: {openMs: 60000}, log() {},
    browserManager: {warmPoolSize: () => 0, async close() {}},
    sessionManager: {async closeAll() {}}
  });
  engine.scheduleWarmRecovery();
  const timer = engine._warmRetry;
  assert.ok(timer);
  engine.scheduleWarmRecovery();
  assert.equal(engine._warmRetry, timer);
  await engine.shutdown();
  assert.equal(engine._closing, true);
});
