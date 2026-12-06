'use strict';

// KAX-ADR-0023 phase 2: the hub accepts KAX's hybrid Ed25519 + ML-DSA-65
// identity tokens, and EdDSA tokens keep working.
//
// test/fixtures/kax-hybrid-vector.json was minted by Agent-Kax's own
// lib/identity.ts (merged #964) with throwaway test keys, so this checks
// interop with the real issuer, not with a copy of our own assumptions.

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');

const V = require(path.join(__dirname, 'fixtures', 'kax-hybrid-vector.json'));
const SIG = 3309;

function withSig(token, mutate) {
  const [h, p, s] = token.split('.');
  return `${h}.${p}.${mutate(Buffer.from(s, 'base64url')).toString('base64url')}`;
}
function flip(at) {
  return (sig) => { const o = Buffer.from(sig); o[at] ^= 1; return o; };
}

async function main() {
  const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js');

  let fetches = 0;
  let failJwks = false;
  const server = http.createServer((req, res) => {
    fetches++;
    if (failJwks) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(V.jwks));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/jwks.json`;
  process.env.KAX_JWKS_URL = url;
  process.env.KAX_IDENTITY_ISSUER = V.issuer;

  const { verifyKaxToken, traderIdFromClaims, _resetJwksCache } = require('../server/kax-identity');
  const { createHybridVerifier, HYBRID_ALG } = require('../server/kax-hybrid');
  _resetJwksCache();
  assert.strictEqual(HYBRID_ALG, V.hybridAlg);

  const ok = async (t) => verifyKaxToken(`Bearer ${t}`);

  // 1. A classical EdDSA token from KAX still verifies with the hybrid key in the JWKS.
  {
    const v = await ok(V.classic);
    assert.strictEqual(v.ok, true, `classic should verify: ${v.error}`);
    assert.strictEqual(traderIdFromClaims(v.claims), 'kax:agent:bot-vector');
  }
  // 2. Hybrid agent and user tokens minted by KAX verify and map to the same principals.
  {
    const a = await ok(V.hybridAgent);
    assert.strictEqual(a.ok, true, `hybrid agent should verify: ${a.error}`);
    assert.strictEqual(traderIdFromClaims(a.claims), 'kax:agent:bot-vector');
    const u = await ok(V.hybridUser);
    assert.strictEqual(u.ok, true, `hybrid user should verify: ${u.error}`);
    assert.strictEqual(traderIdFromClaims(u.claims), 'kax:user:user-vector');
  }
  // 3. Expired hybrid token is refused.
  {
    const v = await ok(V.hybridExpired);
    assert.strictEqual(v.ok, false);
    assert.match(v.error, /exp/);
  }
  // 4. Tampering with either half, the payload, or the header fails.
  assert.strictEqual((await ok(withSig(V.hybridAgent, flip(7)))).ok, false, 'ML-DSA half tampered');
  assert.strictEqual((await ok(withSig(V.hybridAgent, flip(SIG - 1)))).ok, false, 'ML-DSA half tampered (end)');
  assert.strictEqual((await ok(withSig(V.hybridAgent, flip(SIG)))).ok, false, 'Ed25519 half tampered');
  assert.strictEqual((await ok(withSig(V.hybridAgent, flip(SIG + 63)))).ok, false, 'Ed25519 half tampered (end)');
  {
    const [h, p, s] = V.hybridAgent.split('.');
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    const evilP = Buffer.from(JSON.stringify({ ...claims, kind: 'service' })).toString('base64url');
    assert.strictEqual((await ok(`${h}.${evilP}.${s}`)).ok, false, 'payload tampered');
    const hdr = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    // Stripping to the Ed25519 half under alg=EdDSA is not a valid classical token.
    const asEd = Buffer.from(JSON.stringify({ ...hdr, alg: 'EdDSA' })).toString('base64url');
    const edOnly = Buffer.from(s, 'base64url').subarray(SIG).toString('base64url');
    assert.strictEqual((await ok(`${asEd}.${p}.${edOnly}`)).ok, false, 'stripped to EdDSA');
    assert.strictEqual((await ok(`${h}.${p}.${edOnly}`)).ok, false, 'hybrid alg with Ed25519 half only');
    assert.strictEqual((await ok(`${V.hybridAgent}=`)).ok, false, 'non-canonical base64url');
  }
  // 5. One valid half is never enough: the other half from an attacker's key fails.
  {
    const [h, p, s] = V.hybridUser.split('.');
    const real = Buffer.from(s, 'base64url');
    const msg = Buffer.from(`${h}.${p}`, 'ascii');
    const ctx = new TextEncoder().encode('kax-identity-jws-hybrid-v1');
    const atk = ml_dsa65.keygen(crypto.randomBytes(32));
    const fakePq = Buffer.from(ml_dsa65.sign(new Uint8Array(msg), atk.secretKey, { context: ctx }));
    const atkEd = crypto.generateKeyPairSync('ed25519').privateKey;
    const fakeEd = crypto.sign(null, Buffer.concat([Buffer.from('kax-identity-jws-hybrid-v1\0'), msg]), atkEd);
    assert.strictEqual((await ok(`${h}.${p}.${Buffer.concat([fakePq, real.subarray(SIG)]).toString('base64url')}`)).ok, false, 'real Ed25519 + attacker ML-DSA');
    assert.strictEqual((await ok(`${h}.${p}.${Buffer.concat([real.subarray(0, SIG), fakeEd]).toString('base64url')}`)).ok, false, 'real ML-DSA + attacker Ed25519');
  }
  // 6. Unknown kid is refused.
  {
    const [h, p, s] = V.hybridUser.split('.');
    const hdr = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const h2 = Buffer.from(JSON.stringify({ ...hdr, kid: 'nobody' })).toString('base64url');
    assert.strictEqual((await ok(`${h2}.${p}.${s}`)).ok, false, 'unknown kid');
  }
  // 7. Wrong issuer is refused even with good signatures.
  {
    const other = createHybridVerifier({ jwksUrl: url, issuer: 'https://evil.example' });
    await assert.rejects(other.verify(V.hybridUser), /iss/);
  }
  // 8. JWKS outage fails closed for a hybrid token (a fresh verifier has no keys cached).
  {
    failJwks = true;
    const cold = createHybridVerifier({ jwksUrl: url, issuer: V.issuer });
    await assert.rejects(cold.verify(V.hybridUser), /jwks 503/);
    failJwks = false;
  }
  // 9. Reuse: verifying the same token again does not refetch the JWKS, and still verifies.
  {
    const before = fetches;
    assert.strictEqual((await ok(V.hybridAgent)).ok, true);
    assert.strictEqual((await ok(V.hybridAgent)).ok, true);
    assert.strictEqual(fetches, before, 'no refetch for a known kid');
  }

  server.close();
  console.log('kax-hybrid.test.js: OK (KAX-minted hybrid tokens verify; EdDSA unaffected; either-half tamper, attacker half, strip, expiry, issuer, unknown kid, JWKS outage all rejected)');
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
