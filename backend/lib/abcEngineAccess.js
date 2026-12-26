'use strict';

// One set per account/service. Only the authenticated proxy can add a response.
// Periodic reconnects repeat the normal DB gate for expiry and other workers.
const watchers = new Map();
const keyFor = (id, service) => JSON.stringify([String(id).toLowerCase(), String(service).toLowerCase()]);

function watchAccess(res, userId, serviceId) {
  if (res.destroyed || res.writableEnded) return;
  const key = keyFor(userId, serviceId);
  const group = watchers.get(key) || new Set();
  watchers.set(key, group);
  group.add(res);
  const timer = setTimeout(() => {
    cleanup();
    res.end('event: renew\ndata: 1\n\n');
  }, 24000);
  timer.unref();
  function cleanup() {
    clearTimeout(timer);
    group.delete(res);
    if (!group.size && watchers.get(key) === group) watchers.delete(key);
  }
  res.once('close', cleanup);
  res.set({
    'Content-Type': 'text/event-stream',
    'X-Accel-Buffering': 'no',
    'Cache-Control': 'private, no-store, no-transform',
  });
  res.write('event: allowed\ndata: 1\n\n');
}

function revokeAccess(userId, serviceId) {
  const key = keyFor(userId, serviceId);
  const group = watchers.get(key);
  if (!group) return;
  watchers.delete(key);
  for (const res of group) {
    if (!res.destroyed && !res.writableEnded) res.end('event: revoked\ndata: 1\n\n');
  }
}

module.exports = { watchAccess, revokeAccess };
