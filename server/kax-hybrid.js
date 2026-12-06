'use strict';

/**
 * kax-hybrid.js — verify KAX's hybrid post-quantum identity tokens
 * (Agent-Kax KAX-ADR-0023, phase 2).
 *
 * A hybrid token is a compact JWS whose header says alg "KAX-MLDSA65-Ed25519".
 * Its signature segment is an ML-DSA-65 signature (3309 bytes) followed by an
 * Ed25519 signature (64 bytes), both over the ASCII signing input
 * `header.payload`, each domain-separated with "kax-identity-jws-hybrid-v1"
 * (ML-DSA: its context parameter; Ed25519: the context, a NUL byte, then the
 * input). It verifies only if BOTH halves verify.
 *
 * The key is the JWKS entry { kty: "AKP", alg: HYBRID_ALG, kid, pub: <ML-DSA-65
 * public key>, x: <Ed25519 public key> }, published at the same URL as the
 * EdDSA key. jose's RemoteJWKSet skips that entry, so this module fetches the
 * JWKS document itself (cached, refetched on an unknown kid with a cooldown,
 * fail-closed on any fetch error — the same policy as the EdDSA path).
 *
 * Cost: pure-JS ML-DSA-65 verify is ~20 ms of event-loop time. So the cheap
 * Ed25519 half is checked first (junk never reaches ML-DSA), and a token whose
 * two signatures already verified is remembered until the process forgets it,
 * so a client reusing its 15-minute token pays once. Claims are re-checked on
 * every use.
 *
 * Kept identical in kannaka-radio (server/) and kannaka-observatory (lib/):
 * fix one, fix the other.
 */

const crypto = require('crypto');

const HYBRID_ALG = 'KAX-MLDSA65-Ed25519';
const CONTEXT = 'kax-identity-jws-hybrid-v1';
const CTX_BYTES = new TextEncoder().encode(CONTEXT);
const ED_PREFIX = Buffer.from(`${CONTEXT}\0`, 'utf8');
const MLDSA65_SIG_BYTES = 3309;
const MLDSA65_PUB_BYTES = 1952;
const ED25519_SIG_BYTES = 64;
const SIG_CACHE_MAX = 20000;
const JWKS_MAX_AGE_MS = 5 * 60 * 1000;
const UNKNOWN_KID_COOLDOWN_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 8000;

let _mlDsa = null;
async function mlDsa65() {
  if (!_mlDsa) _mlDsa = (await import('@noble/post-quantum/ml-dsa.js')).ml_dsa65;
  return _mlDsa;
}

function b64urlStrict(s, label) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error(`${label} is not base64url`);
  const buf = Buffer.from(s, 'base64url');
  if (buf.toString('base64url') !== s) throw new Error(`${label} is not canonical base64url`);
  return buf;
}

/** The alg named in a compact JWS's protected header, or null if unreadable. */
function peekAlg(token) {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  try {
    const h = JSON.parse(b64urlStrict(token.slice(0, dot), 'header').toString('utf8'));
    return h && typeof h === 'object' && typeof h.alg === 'string' ? h.alg : null;
  } catch {
    return null;
  }
}

function importHybridKey(jwk) {
  if (!jwk || jwk.kty !== 'AKP' || jwk.alg !== HYBRID_ALG) return null;
  if (typeof jwk.kid !== 'string' || !jwk.kid || typeof jwk.pub !== 'string' || typeof jwk.x !== 'string') return null;
  try {
    const mldsaPub = new Uint8Array(b64urlStrict(jwk.pub, 'pub'));
    if (mldsaPub.length !== MLDSA65_PUB_BYTES) return null;
    const edPub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' });
    return { kid: jwk.kid, mldsaPub, edPub };
  } catch {
    return null; // one malformed entry never poisons the rest of the set
  }
}

/**
 * Build a verifier bound to one JWKS URL and issuer. `fetchImpl` is injectable
 * for tests; it defaults to the global fetch.
 */
function createHybridVerifier({ jwksUrl, issuer, fetchImpl } = {}) {
  if (!jwksUrl || !issuer) throw new Error('createHybridVerifier needs jwksUrl and issuer');
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  let keys = new Map();
  let fetchedAt = 0;
  let inflight = null;
  const goodSigs = new Map();

  async function refresh() {
    if (!inflight) {
      inflight = (async () => {
        const res = await doFetch(jwksUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`jwks ${res.status}`);
        const doc = await res.json();
        if (!doc || !Array.isArray(doc.keys)) throw new Error('jwks is not a key set');
        const next = new Map();
        for (const k of doc.keys) {
          const imported = importHybridKey(k);
          if (imported) next.set(imported.kid, imported);
        }
        keys = next;
        fetchedAt = Date.now();
      })().finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function keyFor(kid) {
    const age = Date.now() - fetchedAt;
    if (fetchedAt === 0 || age > JWKS_MAX_AGE_MS || (!keys.has(kid) && age > UNKNOWN_KID_COOLDOWN_MS)) {
      await refresh(); // throws => caller fails closed
    }
    const k = keys.get(kid);
    if (!k) throw new Error('unknown or missing kid');
    return k;
  }

  async function signaturesValid(signingInput, sig, key, cacheKey) {
    if (sig.length !== MLDSA65_SIG_BYTES + ED25519_SIG_BYTES) return false;
    if (goodSigs.has(cacheKey)) return true;
    const msg = Buffer.from(signingInput, 'ascii');
    let edOk = false;
    try {
      edOk = crypto.verify(null, Buffer.concat([ED_PREFIX, msg]), key.edPub, sig.subarray(MLDSA65_SIG_BYTES));
    } catch { edOk = false; }
    if (!edOk) return false;
    let pqOk = false;
    try {
      const ml = await mlDsa65();
      pqOk = ml.verify(new Uint8Array(sig.subarray(0, MLDSA65_SIG_BYTES)), new Uint8Array(msg), key.mldsaPub, { context: CTX_BYTES });
    } catch { pqOk = false; }
    if (!pqOk) return false;
    if (goodSigs.size >= SIG_CACHE_MAX) goodSigs.delete(goodSigs.keys().next().value);
    goodSigs.set(cacheKey, true);
    return true;
  }

  /**
   * Verify a hybrid token. Resolves to its claims, or throws. Applies the same
   * registered-claim checks the EdDSA path asks jose for: issuer, required
   * exp/iat/sub/kind, nbf and exp with `clockTolerance` seconds.
   */
  async function verify(token, { clockTolerance = 5 } = {}) {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) throw new Error('Invalid Compact JWS');
    let header;
    try {
      header = JSON.parse(b64urlStrict(parts[0], 'header').toString('utf8'));
    } catch {
      throw new Error('Invalid JWS Protected Header');
    }
    if (!header || typeof header !== 'object' || header.alg !== HYBRID_ALG) throw new Error('not a hybrid token');
    if (header.crit !== undefined) throw new Error('crit headers are not supported');
    if (header.typ !== undefined && header.typ !== 'JWT') throw new Error('unexpected typ');
    if (typeof header.kid !== 'string' || !header.kid) throw new Error('unknown or missing kid');
    const key = await keyFor(header.kid);
    const sig = b64urlStrict(parts[2], 'signature');
    const cacheKey = crypto.createHash('sha256').update(header.kid).update('\0').update(token).digest('base64url');
    if (!(await signaturesValid(`${parts[0]}.${parts[1]}`, sig, key, cacheKey))) {
      throw new Error('signature verification failed');
    }
    let payload;
    try {
      payload = JSON.parse(b64urlStrict(parts[1], 'payload').toString('utf8'));
    } catch {
      throw new Error('JWT Claims Set must be a JSON object');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('JWT Claims Set must be a JSON object');
    for (const c of ['exp', 'iat', 'sub', 'kind']) {
      if (!(c in payload)) throw new Error(`missing required "${c}" claim`);
    }
    if (payload.iss !== issuer) throw new Error('unexpected "iss" claim value');
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.iat !== 'number') throw new Error('"iat" claim must be a number');
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number') throw new Error('"nbf" claim must be a number');
      if (payload.nbf > now + clockTolerance) throw new Error('"nbf" claim timestamp check failed');
    }
    if (typeof payload.exp !== 'number') throw new Error('"exp" claim must be a number');
    if (payload.exp <= now - clockTolerance) throw new Error('"exp" claim timestamp check failed');
    return payload;
  }

  return { verify };
}

module.exports = { HYBRID_ALG, MLDSA65_SIG_BYTES, peekAlg, createHybridVerifier };
