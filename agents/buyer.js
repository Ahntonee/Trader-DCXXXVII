#!/usr/bin/env node
'use strict';
// ═══════════════════════════════════════════════════════════════════
// BUYER AGENT — a counterparty that refuses to deal with an unverified agent.
//
//   1. Resolve the seller's badge in the Concordium Agent Registry
//      (hosted REST: GET /v1/check-badge/{badge}?network=...)
//   2. Refuse unless: badge valid · status Active · card hash == on-chain hash
//      · expected network.  (A revoked agent returns 409 → refused.)
//   3. Fetch the seller's card and re-hash it locally (don't just trust the registry).
//   4. Call the paid feed; on HTTP 402 pay via the injected `payer`, retry.
//   5. Verify the Ed25519 signature on the data and the seller's audit chain.
//
// Usage:  node agents/buyer.js --seller https://host --badge <tokenAddress> [--network testnet]
// Exit codes: 0 ok · 2 refused (trust check failed) · 1 error
// ═══════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const nodeFetch = require('node-fetch');
const { verify: verifySig } = require('../signing');   // signature check only; key comes from the seller

const REGISTRY = process.env.REGISTRY_BASE || 'https://agent-registry-mcp.concordium.com';
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

class Refused extends Error {}

async function trustCheck({ badge, network, registryBase = REGISTRY, fetchFn = nodeFetch }) {
  const r = await fetchFn(`${registryBase}/v1/check-badge/${encodeURIComponent(badge)}?network=${network}`, { timeout: 20_000 });
  if (r.status === 409) throw new Refused('agent is REVOKED in the registry');
  if (r.status === 404) throw new Refused('agent not found in the registry');
  if (!r.ok)            throw new Refused(`registry check failed (HTTP ${r.status})`);
  const d = await r.json();
  const problems = [];
  if (d.badge_valid !== true)                    problems.push('badge is not valid');
  if (d.on_chain?.status !== 'Active')           problems.push(`status is ${d.on_chain?.status ?? 'unknown'}, not Active`);
  if (d.checks?.hash_matches_on_chain !== true)  problems.push('card hash does not match the on-chain hash');
  if (d.network !== network)                     problems.push(`registered on ${d.network}, expected ${network}`);
  if (problems.length) throw new Refused(problems.join('; '));
  return d;
}

async function buy({ seller, badge, network = 'testnet', payer, registryBase, fetchFn = nodeFetch }) {
  seller = seller.replace(/\/$/, '');
  const log = [];

  // 1–2. Registry trust check — BEFORE any money moves.
  const trust = await trustCheck({ badge, network, registryBase, fetchFn });
  log.push(`registry: Active, badge valid, owner ${trust.on_chain.owner_account}`);

  // 3. Re-hash the seller's published card and compare with the on-chain anchor.
  const cardRes = await fetchFn(`${seller}/.well-known/agent-card.json`, { timeout: 15_000 });
  if (!cardRes.ok) throw new Refused(`seller card unavailable (HTTP ${cardRes.status})`);
  const cardHash = sha256(await cardRes.buffer());
  if (cardHash !== trust.on_chain.metadata_hash_hex) throw new Refused('seller card bytes do not match the on-chain metadata_hash');
  log.push('card: sha256 matches on-chain metadata_hash');

  // 4. Paid call (x402).
  let res = await fetchFn(`${seller}/v1/signals`, { timeout: 20_000 });
  if (res.status === 402) {
    if (!payer) throw new Error('seller requires payment but no payer is configured');
    const challenge = await res.json();
    const reqs = challenge.accepts?.[0];
    if (!reqs) throw new Error('402 without payment requirements');
    const payment = await payer(reqs);
    const header = Buffer.from(JSON.stringify(payment)).toString('base64');
    res = await fetchFn(`${seller}/v1/signals`, { headers: { 'X-PAYMENT': header }, timeout: 30_000 });
    log.push(`paid ${reqs.maxAmountRequired} ${reqs.asset} on ${reqs.network}`);
  }
  if (!res.ok) throw new Error(`feed returned HTTP ${res.status}`);
  const { signature, ...body } = await res.json();

  // 5. Authenticity: signature by the seller's published key + intact audit chain.
  const keyRes = await fetchFn(`${seller}/v1/signing-key`, { timeout: 10_000 });
  const key = await keyRes.json();
  if (!signature || signature.key_id !== key.key_id || !verifySig(body, signature, key.public_key_pem))
    throw new Refused('signature on the data is invalid');
  log.push(`signature: valid ed25519 (${key.key_id})`);
  const chain = await (await fetchFn(`${seller}/v1/audit/verify`, { timeout: 15_000 })).json();
  if (!chain.ok) throw new Refused(`seller audit log is broken at seq ${chain.brokenAt}`);
  log.push(`audit log: chain OK (${chain.checked} entries)`);

  return { signals: body.signals, audit_head: body.audit_head, log };
}

// Dev/test payer: only works against a seller started with X402_ALLOW_MOCK=1.
const mockPayer = async reqs => ({
  x402Version: 1, scheme: 'exact', network: reqs.network,
  payload: { mock: true, amount: reqs.maxAmountRequired, nonce: crypto.randomBytes(8).toString('hex') },
});

module.exports = { buy, trustCheck, Refused, mockPayer };

if (require.main === module) {
  const arg = n => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const seller = arg('seller'), badge = arg('badge'), network = arg('network') || 'testnet';
  if (!seller || !badge) { console.error('usage: node agents/buyer.js --seller <url> --badge <tokenAddress> [--network testnet]'); process.exit(1); }
  // The real Concordium payer (wallet-signed x402 payment) is wired here once the wallet exists.
  const payer = process.env.BUYER_MOCK_PAY === '1' ? mockPayer : undefined;
  buy({ seller, badge, network, payer }).then(r => {
    r.log.forEach(l => console.log('✓', l));
    console.log(`\nReceived ${r.signals.length} signal(s).`);
  }).catch(e => {
    console.error(e instanceof Refused ? `✗ REFUSED: ${e.message}` : `✗ ERROR: ${e.message}`);
    process.exit(e instanceof Refused ? 2 : 1);
  });
}
