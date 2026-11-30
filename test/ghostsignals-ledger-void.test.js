'use strict';

// A market paid in KAX credits can be voided, can stop trading before it is
// settled, and can refuse named traders. Runs the hub's REAL ledger path
// against an in-memory KAX ledger that enforces balance, overdraft and
// idempotency, so a void that minted, paid twice or under-paid would fail here.

const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

process.env.KAX_LEDGER_BASE = 'http://kax.test';
process.env.KAX_LEDGER_MINT_TOKEN = 'mint-tok';
process.env.KAX_LEDGER_TRADE_TOKEN = 'trade-tok';
process.env.KAX_SERVICE_TOKEN = 'read-tok';
process.env.KAX_RECONCILE_GRACE_MS = '0';

require('./lib/sqlite3-guard')('ghostsignals-ledger-void');
const { GhostSignalsHub } = require('../server/ghostsignals-hub');
const kax = require('../server/kax-ledger');

let n = 0;
function tmpDbPath() {
  const dir = path.join(os.tmpdir(), 'gshub-void-' + process.pid + '-' + Date.now() + '-' + (n++));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'ghostsignals.db');
}

function makeFakeLedger() {
  const balances = new Map();
  const txs = new Map();
  const led = { mode: 'normal', balances, txs, posts: [] };
  const bal = (a) => balances.get(a) || 0n;
  led.bal = bal;
  function apply(txId, postings) {
    const body = JSON.stringify(postings.map((p) => [p.account, p.amount.toString()]));
    if (txs.has(txId)) {
      // Same id, different postings is a conflict on the real ledger.
      if (txs.get(txId).body !== body) { const e = new Error('idempotency conflict'); e.status = 409; throw e; }
      return { replay: true };
    }
    for (const p of postings) {
      if (p.amount < 0n && p.account !== 'house' && bal(p.account) + p.amount < 0n) { const e = new Error('insufficient'); e.status = 409; throw e; }
    }
    if (postings.reduce((a, p) => a + p.amount, 0n) !== 0n) { const e = new Error('unbalanced'); e.status = 400; throw e; }
    for (const p of postings) balances.set(p.account, bal(p.account) + p.amount);
    txs.set(txId, { body });
    return { replay: false };
  }
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const S = (v) => BigInt(v);
    if ((opts.method || 'GET') === 'GET') {
      if (u.pathname.startsWith('/api/ledger/tx/')) {
        const txId = decodeURIComponent(u.pathname.slice('/api/ledger/tx/'.length));
        return { ok: true, status: 200, json: async () => ({ found: txs.has(txId), txId }) };
      }
      if (u.pathname === '/api/ledger/balance') {
        const acct = u.searchParams.get('account');
        return { ok: true, status: 200, json: async () => ({ account: acct, asset: 'play_credit', balance: bal(acct).toString() }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'no route' }) };
    }
    const body = JSON.parse(opts.body);
    led.posts.push({ path: u.pathname, txId: body.txId });
    let postings = null;
    if (u.pathname === '/api/ledger/escrow') postings = [{ account: 'house', amount: -S(body.amount) }, { account: `amm:${body.marketId}`, amount: S(body.amount) }];
    else if (u.pathname === '/api/ledger/grant') postings = [{ account: 'house', amount: -S(body.amount) }, { account: `trader:${body.principal}`, amount: S(body.amount) }];
    else if (u.pathname === '/api/ledger/trade') {
      postings = body.side === 'sell'
        ? [{ account: `amm:${body.marketId}`, amount: -S(body.amount) }, { account: `trader:${body.principal}`, amount: S(body.amount) }]
        : [{ account: `trader:${body.principal}`, amount: -S(body.amount) }, { account: `amm:${body.marketId}`, amount: S(body.amount) }];
    } else if (u.pathname === '/api/ledger/payout') {
      const total = (body.winners || []).reduce((a, w) => a + S(w.amount), 0n) + S(body.residual || '0');
      postings = [{ account: `amm:${body.marketId}`, amount: -total }];
      for (const w of (body.winners || [])) postings.push({ account: `trader:${w.principal}`, amount: S(w.amount) });
      if (S(body.residual || '0') > 0n) postings.push({ account: 'house', amount: S(body.residual) });
    }
    if (led.mode === 'refuse' && u.pathname === '/api/ledger/payout') return { ok: false, status: 503, json: async () => ({ ok: false, error: 'simulated outage, nothing applied' }) };
    try {
      const r = apply(body.txId, postings);
      if (led.mode === 'applyThenFail' && u.pathname === '/api/ledger/payout') return { ok: false, status: 500, json: async () => ({ ok: false, error: 'simulated 5xx after apply' }) };
      return { ok: true, status: r.replay ? 200 : 201, json: async () => ({ ok: true, idempotentReplay: r.replay }) };
    } catch (e) {
      return { ok: false, status: e.status || 500, json: async () => ({ ok: false, error: e.message }) };
    }
  };
  return led;
}

const GRANT = 100000000n;
async function setup() {
  const led = makeFakeLedger();
  const hub = new GhostSignalsHub({ dbPath: tmpDbPath(), defaultLiquidity: 10 });
  await hub.init();
  const who = ['kax:agent:alice', 'kax:agent:bob', 'kax:user:nick'];
  for (const t of who) {
    await hub.registerTrader({ id: t, display_name: t, kind: 'ai' });
    await kax.grant({ principal: t, amountMinor: GRANT.toString(), txId: 'grant:register:' + t });
  }
  return { led, hub, alice: who[0], bob: who[1], nick: who[2] };
}
const labs = (extra = {}) => ({ question: 'will the week settle above the strike', outcomes: ['Yes', 'No'], tag: 'labs', source: 'kannaka-labs', ...extra });
const ok = (msg) => console.log('ok  ' + msg);

async function run() {
  // ── A) A void returns every stake and the whole subsidy, exactly. ─────────
  {
    const { led, hub, alice, bob } = await setup();
    const m = await hub.createMarket(labs());
    assert.strictEqual(m.ledger_backed, true, 'the test must be on the ledger path');
    assert.strictEqual(m.state, 'open');
    const houseAfterEscrow = led.bal('house');
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 5 });
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 1, shares: 2 });
    await hub.placeTrade({ market_id: m.id, trader_id: bob, outcome: 1, shares: 7 });
    assert.ok(led.bal('trader:' + alice) < GRANT && led.bal('trader:' + bob) < GRANT, 'the trades cost something');
    const r = await hub.voidMarket({ market_id: m.id, reason: 'thin-week' });
    assert.deepStrictEqual({ voided: r.voided, settled: r.settled, traders: r.traders, method: r.method }, { voided: true, settled: true, traders: 2, method: 'void:thin-week' });
    assert.strictEqual(led.bal('trader:' + alice), GRANT, 'alice has back exactly what she paid');
    assert.strictEqual(led.bal('trader:' + bob), GRANT, 'bob has back exactly what he paid');
    assert.strictEqual(led.bal('amm:' + m.id), 0n, 'the pool is empty');
    assert.strictEqual(led.bal('house') - houseAfterEscrow, BigInt(m.subsidy_minor), 'the house has its subsidy back');
    const after = await hub.getMarket(m.id);
    assert.deepStrictEqual({ resolved: after.resolved, outcome: after.resolved_outcome, state: after.state }, { resolved: true, outcome: null, state: 'voided' });
    assert.ok(led.txs.has('void:' + m.id) && !led.txs.has('resolve:' + m.id), 'paid under the void id, not the resolve id');
    ok('a void returns every stake and the subsidy, to the minor unit');

    // Nothing after it pays again.
    await assert.rejects(() => hub.voidMarket({ market_id: m.id, reason: 'again' }), /already resolved/);
    await assert.rejects(() => hub.resolveMarket({ market_id: m.id, winning_outcome: 0 }), /already resolved/);
    await assert.rejects(() => hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 1 }), /resolved/);
    const posts = led.posts.length;
    await hub.reconcile();
    assert.strictEqual(led.posts.length, posts, 'the reconciler posts nothing for a voided market');
    assert.strictEqual(led.bal('trader:' + alice), GRANT);
    ok('a voided market cannot be voided, resolved or traded again');

    // Nobody was scored on a question that was never answered.
    const t = await hub.getTrader(alice);
    assert.strictEqual(t.trades_won, 0, 'no win is recorded on a void');
  }

  // ── B) A void and a resolve at once: exactly one of them pays. ────────────
  {
    const { led, hub, alice } = await setup();
    const m = await hub.createMarket(labs());
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 4 });
    const both = await Promise.allSettled([
      hub.voidMarket({ market_id: m.id, reason: 'race' }),
      hub.resolveMarket({ market_id: m.id, winning_outcome: 0, method: 'oracle' }),
    ]);
    assert.strictEqual(both.filter((x) => x.status === 'fulfilled').length, 1, 'one wins the flip');
    assert.strictEqual(Number(led.txs.has('void:' + m.id)) + Number(led.txs.has('resolve:' + m.id)), 1, 'one payout only');
    assert.strictEqual(led.bal('amm:' + m.id), 0n);
    ok('a void racing a resolve pays once');
  }

  // ── C) The refund is posted but the hub sees a 5xx: the reconciler finds
  //       it and does not pay twice. ──────────────────────────────────────────
  {
    const { led, hub, alice } = await setup();
    const m = await hub.createMarket(labs());
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 3 });
    led.mode = 'applyThenFail';
    const r = await hub.voidMarket({ market_id: m.id, reason: 'ambiguous' });
    assert.strictEqual(r.settled, false);
    assert.strictEqual((await hub.getMarket(m.id)).state, 'voiding');
    assert.strictEqual(led.bal('trader:' + alice), GRANT, 'the money did move');
    led.mode = 'normal';
    const rep = await hub.reconcile();
    assert.strictEqual(rep.voids, 1);
    assert.strictEqual((await hub.getMarket(m.id)).state, 'voided');
    assert.strictEqual(led.bal('trader:' + alice), GRANT, 'and was not moved again');
    ok('an ambiguous void is completed by the reconciler without paying twice');
  }

  // ── D) The refund never lands (outage): the market stays frozen and the
  //       reconciler posts it later, the same body under the same id. ────────
  {
    const { led, hub, alice, bob } = await setup();
    const m = await hub.createMarket(labs());
    await hub.placeTrade({ market_id: m.id, trader_id: bob, outcome: 1, shares: 2 });
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 6 });
    led.mode = 'refuse';
    const r = await hub.voidMarket({ market_id: m.id, reason: 'outage' });
    assert.strictEqual(r.settled, false);
    assert.ok(led.bal('trader:' + alice) < GRANT, 'nothing has come back yet');
    await assert.rejects(() => hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 1 }), /resolved/);
    await hub.reconcile();
    assert.strictEqual((await hub.getMarket(m.id)).state, 'voiding', 'still waiting while the ledger is out');
    led.mode = 'normal';
    await hub.reconcile();
    assert.strictEqual((await hub.getMarket(m.id)).state, 'voided');
    assert.strictEqual(led.bal('trader:' + alice), GRANT);
    assert.strictEqual(led.bal('trader:' + bob), GRANT);
    assert.strictEqual(led.bal('amm:' + m.id), 0n);
    ok('a void that could not be posted is posted later, once');
  }

  // ── E) A pool that is short is refused by the ledger, not papered over. ───
  {
    const { led, hub, alice } = await setup();
    const m = await hub.createMarket(labs());
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 3 });
    led.balances.set('amm:' + m.id, led.bal('amm:' + m.id) - 1n);
    const r = await hub.voidMarket({ market_id: m.id, reason: 'short' });
    assert.strictEqual(r.settled, false, 'KAX refuses to overdraw the pool');
    assert.ok(led.bal('trader:' + alice) < GRANT, 'nobody is part-paid');
    const rep = await hub.reconcile();
    assert.ok(rep.alerts >= 1, 'and it is raised as an alert each cycle');
    assert.strictEqual((await hub.getMarket(m.id)).state, 'voiding');
    ok('a short pool is refused and alerted, not part-paid');
  }

  // ── F) A market nobody traded returns just the subsidy. ───────────────────
  {
    const { led, hub } = await setup();
    const m = await hub.createMarket(labs());
    const house = led.bal('house');
    const r = await hub.voidMarket({ market_id: m.id, reason: 'no-row' });
    assert.deepStrictEqual({ settled: r.settled, traders: r.traders, refundedMinor: r.refundedMinor }, { settled: true, traders: 0, refundedMinor: '0' });
    assert.strictEqual(led.bal('house') - house, BigInt(m.subsidy_minor));
    ok('an untraded market returns its subsidy');
  }

  // ── G) With the KAX env gone, a credit market is never voided out of play
  //       capital. ───────────────────────────────────────────────────────────
  {
    const { hub, alice } = await setup();
    const m = await hub.createMarket(labs());
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 2 });
    const before = (await hub.getTrader(alice)).capital;
    const saved = process.env.KAX_LEDGER_TRADE_TOKEN;
    delete process.env.KAX_LEDGER_TRADE_TOKEN;
    try {
      await assert.rejects(() => hub.voidMarket({ market_id: m.id, reason: 'drift' }), /refusing to void it with play capital/);
    } finally { process.env.KAX_LEDGER_TRADE_TOKEN = saved; }
    assert.strictEqual((await hub.getTrader(alice)).capital, before, 'play capital untouched');
    assert.strictEqual((await hub.getMarket(m.id)).resolved, false);
    ok('config drift refuses the void rather than minting play capital');
  }

  // ── H) Trading closes at the instant the market names, while the market
  //       stays open to be settled. ──────────────────────────────────────────
  {
    const { led, hub, alice } = await setup();
    const soon = new Date(Date.now() + 400).toISOString();
    const m = await hub.createMarket(labs({ metadata: { tradingClosesAt: soon } }));
    await hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 2 });
    await new Promise((r) => setTimeout(r, 450));
    const paid = led.bal('trader:' + alice);
    await assert.rejects(() => hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 2 }), /trading closed/);
    assert.strictEqual(led.bal('trader:' + alice), paid, 'no debit after the close');
    const still = await hub.getMarket(m.id);
    assert.deepStrictEqual({ resolved: still.resolved, state: still.state }, { resolved: false, state: 'open' });
    const done = await hub.resolveMarket({ market_id: m.id, winning_outcome: 0, method: 'oracle' });
    assert.strictEqual(done.resolved, true, 'it is still settled after the close');
    await assert.rejects(() => hub.createMarket(labs({ metadata: { tradingClosesAt: 'next monday' } })), /ISO-8601/);
    await assert.rejects(() => hub.createMarket(labs({ metadata: { tradingClosesAt: 1765000000 } })), /ISO-8601/);
    ok('trading stops at the named instant and the market is still settled');
  }

  // ── I) A barred principal cannot trade; the same agent under its other
  //       name cannot either; everybody else can. ───────────────────────────
  {
    const { led, hub, alice, bob, nick } = await setup();
    const m = await hub.createMarket(labs({ metadata: { barred: ['kax:user:nick', 'obc:alice'] } }));
    await assert.rejects(() => hub.placeTrade({ market_id: m.id, trader_id: nick, outcome: 0, shares: 1 }), /barred/);
    await assert.rejects(() => hub.placeTrade({ market_id: m.id, trader_id: alice, outcome: 0, shares: 1 }), /barred/);
    assert.strictEqual(led.bal('trader:' + nick), GRANT);
    await hub.placeTrade({ market_id: m.id, trader_id: bob, outcome: 0, shares: 1 });
    await assert.rejects(() => hub.createMarket(labs({ metadata: { barred: 'kax:user:nick' } })), /barred/);
    const open = await hub.createMarket(labs());
    await hub.placeTrade({ market_id: open.id, trader_id: nick, outcome: 0, shares: 1 });
    ok('a barred principal is refused on that market only');
  }

  console.log('\nPASSED ghostsignals-ledger-void.test.js');
}

run().then(() => process.exit(0)).catch((e) => { console.error('FAILED', e); process.exit(1); });
