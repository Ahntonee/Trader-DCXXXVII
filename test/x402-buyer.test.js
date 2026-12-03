'use strict';
const os = require('os'), path = require('path'), fs = require('fs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-x402-'));
process.env.DB_PATH = path.join(dir, 'x.db');
process.env.X402_ENABLED = '1';
process.env.X402_ALLOW_MOCK = '1';
process.env.X402_PAY_TO = 'test-wallet';
process.env.X402_PRICE_ATOMIC = '1000';
process.env.NODE_ENV = 'test';

const { test, after, before } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { db } = require('../db');
const audit = require('../audit');
const signing = require('../signing');
const { requirePayment } = require('../x402');
const { buy, trustCheck, Refused, mockPayer } = require('../agents/buyer');

const CARD = Buffer.from(fs.readFileSync(path.join(__dirname, '..', 'agent-card.json')));
const CARD_HASH = crypto.createHash('sha256').update(CARD).digest('hex');
let server, base;

before(async () => {
  audit.append('agent_start', 'system', { t: 1 });
  const app = express();
  app.get('/.well-known/agent-card.json', (q, r) => r.type('json').send(CARD));
  app.get('/v1/signing-key', (q, r) => r.json({ key_id: signing.keyId, public_key_pem: signing.publicPem }));
  app.get('/v1/audit/verify', (q, r) => r.json(audit.verify()));
  app.get('/v1/signals', requirePayment(), (req, res) => {
    const h = audit.head();
    const body = { generated_at: 1, audit_head: { seq: h.seq, hash: h.hash }, signals: [{ id: 'a', pair: 'BTCUSDT' }] };
    res.json({ ...body, signature: signing.sign(body) });
  });
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { } });

const hdr = p => Buffer.from(JSON.stringify(p)).toString('base64');
const mockRegistry = (overrides = {}, status = 200) => async () => ({
  status, ok: status === 200,
  json: async () => ({ badge_valid: true, network: 'testnet',
    on_chain: { status: 'Active', owner_account: '4abc', metadata_hash_hex: CARD_HASH },
    checks: { hash_matches_on_chain: true }, ...overrides }),
});
// route registry URLs to the mock, everything else to the real local server
const routed = reg => (url, opts) => url.includes('/v1/check-badge/') ? reg() : require('node-fetch')(url, opts);

test('no payment → 402 with x402 requirements', async () => {
  const r = await fetch(`${base}/v1/signals`);
  assert.strictEqual(r.status, 402);
  const j = await r.json();
  assert.strictEqual(j.x402Version, 1);
  assert.strictEqual(j.accepts[0].maxAmountRequired, '1000');
  assert.strictEqual(j.accepts[0].payTo, 'test-wallet');
});

test('valid payment → 200; replaying the same payment → 402; underpayment → 402', async () => {
  const pay = await mockPayer({ network: 'concordium-testnet', maxAmountRequired: '1000' });
  const ok = await fetch(`${base}/v1/signals`, { headers: { 'X-PAYMENT': hdr(pay) } });
  assert.strictEqual(ok.status, 200);
  assert.ok(ok.headers.get('x-payment-response'));
  const replay = await fetch(`${base}/v1/signals`, { headers: { 'X-PAYMENT': hdr(pay) } });
  assert.strictEqual(replay.status, 402);
  assert.match((await replay.json()).error, /replay/);
  const cheap = { ...pay, payload: { ...pay.payload, amount: '1', nonce: 'x' } };
  assert.strictEqual((await fetch(`${base}/v1/signals`, { headers: { 'X-PAYMENT': hdr(cheap) } })).status, 402);
});

test('mock payments are refused in production', async () => {
  process.env.NODE_ENV = 'production';
  try {
    const pay = await mockPayer({ network: 'concordium-testnet', maxAmountRequired: '1000' });
    const r = await fetch(`${base}/v1/signals`, { headers: { 'X-PAYMENT': hdr(pay) } });
    assert.strictEqual(r.status, 402);
  } finally { process.env.NODE_ENV = 'test'; }
});

test('payment receipts never store the payer address', () => {
  const rows = audit.list(0, 500).filter(e => e.type === 'payment_accepted');
  assert.ok(rows.length >= 1);
  for (const r of rows) assert.ok(!JSON.stringify(r.payload).includes('mock-payer'));
});

test('buyer: verified seller → pays, verifies signature + audit chain', async () => {
  const r = await buy({ seller: base, badge: 'B', network: 'testnet', payer: mockPayer, fetchFn: routed(mockRegistry()) });
  assert.strictEqual(r.signals.length, 1);
  assert.ok(r.log.some(l => /signature: valid/.test(l)) && r.log.some(l => /chain OK/.test(l)));
});

test('buyer REFUSES (before paying) a revoked / inactive / hash-mismatched / wrong-network seller', async () => {
  const paid = () => { throw new Error('must not pay'); };
  for (const [reg, why] of [
    [mockRegistry({}, 409), /REVOKED/],
    [mockRegistry({}, 404), /not found/],
    [mockRegistry({ on_chain: { status: 'Revoked', metadata_hash_hex: CARD_HASH } }), /not Active/],
    [mockRegistry({ badge_valid: false }), /badge is not valid/],
    [mockRegistry({ network: 'mainnet' }), /expected testnet/],
    [mockRegistry({ on_chain: { status: 'Active', metadata_hash_hex: 'ff'.repeat(32) } }), /do not match/],
  ]) {
    await assert.rejects(buy({ seller: base, badge: 'B', network: 'testnet', payer: paid, fetchFn: routed(reg) }),
      e => e instanceof Refused && why.test(e.message));
  }
});

test('buyer rejects data with a tampered signature', async () => {
  const body = { generated_at: 1, signals: [] };
  const sig = signing.sign(body);
  assert.strictEqual(require('../signing').verify(body, sig), true);
  assert.strictEqual(require('../signing').verify({ ...body, signals: [{ x: 1 }] }, sig), false);
});
