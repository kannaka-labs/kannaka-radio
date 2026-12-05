/**
 * nats-request.js — one NATS request/reply, on its own short-lived connection.
 *
 * The radio's long-lived client (server/nats-client.js) only subscribes and
 * publishes. The live interview needs to ASK: publish on
 * KANNAKA.ask.<agent> with a reply inbox and wait for one message. A
 * connection of its own keeps a slow answer (10–60 s) out of the shared
 * client's parser, and lets an abort close the socket at once.
 *
 * Endpoint and credentials are the server's own: resolveNatsEndpoint()
 * (KANNAKA_NATS_URL > NATS_URL > NATS_HOST/NATS_PORT) and NATS_USER /
 * NATS_PASSWORD from the environment. Nothing is logged but the subject.
 */

"use strict";

const net = require("net");
const crypto = require("crypto");

/**
 * @param {object} o
 * @param {string} o.subject
 * @param {string|Buffer} o.payload
 * @param {number} [o.timeoutMs=90000]
 * @param {{host:string, port:number}} [o.endpoint]  default: resolved from env
 * @param {NodeJS.ProcessEnv} [o.env]
 * @returns {{promise: Promise<string>, abort: (reason?: string) => void}}
 */
function natsRequest(o) {
  const env = o.env || process.env;
  const endpoint = o.endpoint || require("../nats-client").resolveNatsEndpoint(env);
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : 90000;
  const payload = Buffer.isBuffer(o.payload) ? o.payload : Buffer.from(String(o.payload), "utf8");
  const inbox = `_INBOX.radio.${crypto.randomBytes(10).toString("hex")}`;
  let sock = null;
  let done = false;
  let timer = null;
  let finish;
  const promise = new Promise((resolve, reject) => {
    finish = (err, value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch (_) {}
      if (err) reject(err); else resolve(value);
    };
  });
  timer = setTimeout(() => finish(new Error(`no reply on ${o.subject} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);

  let buf = Buffer.alloc(0);
  let want = null; // { bytes } once a MSG header was read
  let sent = false;
  const send = () => {
    if (sent) return;
    sent = true;
    const u = env.NATS_USER || "", p = env.NATS_PASSWORD || "";
    const connect = { verbose: false, pedantic: false, name: "kannaka-radio-interview" };
    if (u && p) { connect.user = u; connect.pass = p; }
    sock.write(`CONNECT ${JSON.stringify(connect)}\r\n` +
      `SUB ${inbox} 1\r\nUNSUB 1 1\r\n` +
      `PUB ${o.subject} ${inbox} ${payload.length}\r\n`);
    sock.write(payload);
    sock.write("\r\nPING\r\n");
  };
  const parse = () => {
    for (;;) {
      if (want) {
        if (buf.length < want.bytes + 2) return;
        const body = buf.subarray(0, want.bytes).toString("utf8");
        return finish(null, body);
      }
      const nl = buf.indexOf("\r\n");
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8");
      buf = buf.subarray(nl + 2);
      if (line.startsWith("INFO ")) { send(); continue; }
      if (line === "PING") { try { sock.write("PONG\r\n"); } catch (_) {} continue; }
      if (line === "PONG" || line === "+OK") continue;
      if (line.startsWith("-ERR")) {
        // The broker's own words name the subject, never a credential.
        return finish(new Error(`NATS refused: ${line.slice(4).trim().slice(0, 200)}`));
      }
      // MSG <subject> <sid> [reply] <bytes>  |  HMSG … (no-responders status)
      if (line.startsWith("HMSG ")) return finish(new Error(`nobody is answering on ${o.subject} (no responders)`));
      if (line.startsWith("MSG ")) {
        const f = line.split(" ");
        const bytes = parseInt(f[f.length - 1], 10);
        if (!Number.isFinite(bytes) || bytes < 0) return finish(new Error("malformed MSG from NATS"));
        want = { bytes };
      }
    }
  };
  try {
    sock = net.createConnection({ host: endpoint.host, port: endpoint.port });
    sock.on("data", (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; try { parse(); } catch (e) { finish(e); } });
    sock.on("error", (e) => finish(new Error(`NATS ${endpoint.host}:${endpoint.port}: ${e.code || e.message}`)));
    sock.on("close", () => finish(new Error("NATS connection closed before a reply")));
  } catch (e) {
    finish(e);
  }
  return { promise, abort: (reason) => finish(new Error(reason || "aborted")) };
}

/**
 * Ask an agent on the bus (ADR-0026 ask/reply) and return its words.
 * Reply JSON carries `.text`; a reply with `.error` and no text rejects.
 * @returns {{promise: Promise<{text: string, raw: object}>, abort: function}}
 */
function askAgent({ agent = "kannaka-prime", from, text, mode, timeoutMs, endpoint, env } = {}) {
  const body = { from: from || "kannaka-radio", text: String(text || "") };
  // Her serve's own recall mode ("attention" is its quick one). Unset: her default.
  if (mode) body.mode = String(mode);
  const req = natsRequest({
    subject: `KANNAKA.ask.${agent}`,
    payload: JSON.stringify(body),
    timeoutMs, endpoint, env,
  });
  const promise = req.promise.then((body) => {
    let j = null;
    try { j = JSON.parse(body); } catch (_) { /* a plain-text reply */ }
    const t = j && typeof j === "object" ? (j.text || j.answer || j.reply || "") : String(body || "");
    if (!String(t).trim()) {
      const why = j && (j.error || j.message);
      throw new Error(why ? `she did not answer: ${String(why).slice(0, 200)}` : "an empty reply");
    }
    return { text: String(t), raw: j };
  });
  return { promise, abort: req.abort };
}

module.exports = { natsRequest, askAgent };
