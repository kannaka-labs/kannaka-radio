"use strict";
// A publish made while the TCP connect is still in progress must not reach
// the server ahead of CONNECT (2026-12-11).
//
// After the radio restarted, its first RADIO.events.now_playing was refused
// with "Publish Violation" 3 ms after connect. Every later publish on the same
// connection was allowed. The cause was Node's write ordering: a write on a
// socket that is still connecting is held and flushed on 'connect' ahead of
// anything written after it, CONNECT included. The server saw PUB, then
// CONNECT, and judged the PUB with the no-auth user's permissions. This test
// uses a real socket and checks which line the server receives first.
const assert = require("assert");
const net = require("net");

let passed = 0;
let failed = 0;

(async () => {
  const received = [];
  const server = net.createServer((s) => {
    s.write('INFO {"server_id":"t","max_payload":1048576}\r\n');
    s.on("data", (d) => received.push(d.toString("utf8")));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  process.env.NATS_HOST = "127.0.0.1";
  process.env.NATS_PORT = String(port);
  const orig = net.createConnection;
  net.createConnection = (opts, cb) => orig.call(net, { host: "127.0.0.1", port }, cb);
  const { NATSClient } = require("../server/nats-client");
  const c = new NATSClient({ onEvent() {}, onSwarmUpdate() {}, onConsciousness() {}, onReaction() {} });

  try {
    c.connect();
    const sock = c._client;
    assert.ok(sock && sock.connecting, "the socket is still connecting right after connect()");
    const ok = c.publish("RADIO.events.now_playing", "{}");
    await new Promise((r) => setTimeout(r, 300));
    const text = received.join("");

    try {
      assert.ok(text.length > 0, "the server received something");
      assert.ok(text.startsWith("CONNECT "), `the first thing the server reads must be CONNECT, got ${JSON.stringify(text.slice(0, 40))}`);
      console.log("  ok  the server reads CONNECT before any PUB"); passed++;
    } catch (e) { console.log(`  FAIL ${e.message}`); failed++; }

    try {
      assert.strictEqual(ok, false, "a publish while connecting is refused (counted), not sent ahead of CONNECT");
      assert.ok(!/PUB RADIO\.events\.now_playing/.test(text), "nothing was sent");
      assert.strictEqual(c._droppedPublishes, 1);
      console.log("  ok  a publish while connecting is refused and counted"); passed++;
    } catch (e) { console.log(`  FAIL ${e.message}`); failed++; }

    try {
      assert.strictEqual(c.publish("RADIO.events.now_playing", "{}"), true);
      await new Promise((r) => setTimeout(r, 100));
      const all = received.join("");
      assert.ok(all.indexOf("CONNECT ") < all.indexOf("PUB RADIO.events.now_playing"), "once connected, PUB follows CONNECT");
      console.log("  ok  once connected, a publish goes out after CONNECT"); passed++;
    } catch (e) { console.log(`  FAIL ${e.message}`); failed++; }
  } finally {
    net.createConnection = orig;
    try { c._intentionalClose = true; c.disconnect && c.disconnect(); } catch {}
    try { c._client && c._client.destroy(); } catch {}
    server.close();
  }

  console.log(`\n  nats publish before connect: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
