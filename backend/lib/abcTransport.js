'use strict';
const { Agent } = require('undici');

// Keep idle TLS sockets available while the user selects an area and types.
// Only connection state is pooled. Signed POST responses are never stored.
module.exports = new Agent({
  connections: 16,
  pipelining: 1,
  keepAliveTimeout: 45000,
  keepAliveMaxTimeout: 60000
});
