'use strict';
const crypto = require('crypto');
const fetch = require('node-fetch');
const { db } = require('./db');
const audit = require('./audit');

// ═══════════════════════════════════════════════════════════════════
// x402 PAYWALL — HTTP 402 "payment required" for agent-to-agent commerce.
//
//   1. Client calls the endpoint with no payment  → 402 + payment requirements
//   2. Client pays, retries with `X-PAYMENT: base64(JSON payload)`
//   3. We verify the payment (facilitator) and reject replays → 200 + data
//
// Wire format follows the public x402 spec (x402Version 1, scheme "exact").
// ⚠ Concordium's testnet x402 profile (asset id, network name, facilitator)
//   is confirmed at office hours; everything chain-specific is configuration
//   (X402_*), and the verifier is a replaceable seam — nothing else changes.
//
//   X402_ENABLED          "1" to require payment (default: off)
//   X402_PRICE_ATOMIC     price per call in the asset's smallest unit (default 1000)
//   X402_ASSET            asset identifier, e.g. a PLT / stablecoin id or "CCD"
//   X402_NETWORK          e.g. "concordium-testnet"
//   X402_PAY_TO           the agent's payment wallet (matches CIS-8004 `agentWallet`)
//   X402_FACILITATOR_URL  facilitator exposing POST /verify (and optional /settle)
//   X402_ALLOW_MOCK       "1" accepts mock payments — refused when NODE_ENV=production
// ═══════════════════════════════════════════════════════════════════

db.exec(`
  CREATE TABLE IF NOT EXISTS x402_payments (
    id         TEXT PRIMARY KEY,         -- sha256 of the X-PAYMENT header: replay guard
    resource   TEXT NOT NULL,
    amount     TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const cfg = () => ({
  enabled:   process.env.X402_ENABLED === '1',
  price:     process.env.X402_PRICE_ATOMIC || '1000',
  asset:     process.env.X402_ASSET   || 'CCD',
  network:   process.env.X402_NETWORK || 'concordium-testnet',
  payTo:     process.env.X402_PAY_TO  || '',
  facilitator: process.env.X402_FACILITATOR_URL || '',
  allowMock: process.env.X402_ALLOW_MOCK === '1' && process.env.NODE_ENV !== 'production',
});

function requirements(req, c) {
  return {
    scheme: 'exact',
    network: c.network,
    maxAmountRequired: c.price,
    resource: `${req.protocol}://${req.get('host')}${req.originalUrl.split('?')[0]}`,
    description: 'Apex Trading Tool — signed crypto signal batch (informational, not investment advice)',
    mimeType: 'application/json',
    payTo: c.payTo,
    maxTimeoutSeconds: 120,
    asset: c.asset,
    extra: { agent_card: '/.well-known/agent-card.json' },
  };
}

// Verifier seam. Returns { isValid, payer?, reason? }.
async function verifyPayment(payment, reqs, c) {
  if (c.allowMock && payment?.payload?.mock === true) {
    const amt = BigInt(payment.payload.amount ?? 0);
    return amt >= BigInt(reqs.maxAmountRequired)
      ? { isValid: true, payer: 'mock-payer' }
      : { isValid: false, reason: 'insufficient_amount' };
  }
  if (!c.facilitator) return { isValid: false, reason: 'no_verifier_configured' };
  try {
    const r = await fetch(`${c.facilitator.replace(/\/$/, '')}/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: 10_000,
      body: JSON.stringify({ x402Version: 1, paymentPayload: payment, paymentRequirements: reqs }),
    });
    if (!r.ok) return { isValid: false, reason: `facilitator_http_${r.status}` };
    const j = await r.json();
    return { isValid: !!j.isValid, payer: j.payer, reason: j.invalidReason };
  } catch (e) { return { isValid: false, reason: 'facilitator_unreachable' }; }
}

function requirePayment() {
  return async function paywall(req, res, next) {
    const c = cfg();
    if (!c.enabled) return next();
    if (!c.payTo && !c.allowMock) {
      return res.status(503).json({ error: 'Paid endpoint misconfigured: X402_PAY_TO not set' });
    }
    const reqs = requirements(req, c);
    const challenge = (error) => res.status(402).json({ x402Version: 1, error, accepts: [reqs] });

    const header = req.get('X-PAYMENT');
    if (!header) return challenge('X-PAYMENT header is required');

    let payment;
    try { payment = JSON.parse(Buffer.from(header, 'base64').toString('utf8')); }
    catch { return challenge('X-PAYMENT is not valid base64 JSON'); }
    if (payment?.scheme !== 'exact' || payment?.network !== c.network)
      return challenge('unsupported scheme or network');

    const id = crypto.createHash('sha256').update(header).digest('hex');
    if (db.prepare('SELECT 1 FROM x402_payments WHERE id=?').get(id)) return challenge('payment already used (replay)');

    const v = await verifyPayment(payment, reqs, c);
    if (!v.isValid) return challenge(`payment rejected: ${v.reason || 'invalid'}`);

    // Insert is the atomic replay guard: a concurrent duplicate hits the PRIMARY KEY.
    try {
      db.prepare('INSERT INTO x402_payments (id,resource,amount,created_at) VALUES (?,?,?,?)')
        .run(id, reqs.resource, c.price, Date.now());
    } catch { return challenge('payment already used (replay)'); }

    // Record a pseudonymous receipt only — never the payer's address.
    audit.append('payment_accepted', 'system', { payment_id: id, resource: reqs.resource, amount: c.price, asset: c.asset, network: c.network });
    req.payment = { id };
    res.set('X-PAYMENT-RESPONSE', Buffer.from(JSON.stringify({ success: true, network: c.network, id })).toString('base64'));
    next();
  };
}

module.exports = { requirePayment, requirements, cfg };
