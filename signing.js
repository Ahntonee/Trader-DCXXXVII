'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ═══════════════════════════════════════════════════════════════════
// SIGNING — Ed25519 signature over every paid signal batch, so a buyer
// can prove WHICH agent produced the data and that it was not altered.
// The public key is published at GET /v1/signing-key and (optionally)
// referenced from the Agent Card. The private key never leaves the host.
//
// Key source, in order:  AGENT_SIGNING_KEY (PEM, or base64 of PEM)
//                        → <dir of DB_PATH>/agent-signing-key.pem (created 0600 on first run)
// ═══════════════════════════════════════════════════════════════════

const { canonical } = require('./audit');

function keyFile() {
  const dbPath = process.env.DB_PATH || path.join(__dirname, 'apex.db');
  return path.join(path.dirname(dbPath), 'agent-signing-key.pem');
}

function loadOrCreate() {
  const env = process.env.AGENT_SIGNING_KEY;
  if (env) {
    const pem = env.includes('BEGIN') ? env : Buffer.from(env, 'base64').toString('utf8');
    return crypto.createPrivateKey(pem);
  }
  const f = keyFile();
  try { return crypto.createPrivateKey(fs.readFileSync(f)); } catch { /* create below */ }
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return privateKey;
}

const privateKey = loadOrCreate();
const publicKey  = crypto.createPublicKey(privateKey);
const publicPem  = publicKey.export({ type: 'spki', format: 'pem' });
const keyId      = crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

function sign(obj) {
  const sig = crypto.sign(null, Buffer.from(canonical(obj)), privateKey).toString('base64');
  return { alg: 'ed25519', key_id: keyId, sig };
}

// Used by buyers (and tests): verify a signature against a PEM public key.
function verify(obj, signature, pem = publicPem) {
  try {
    return crypto.verify(null, Buffer.from(canonical(obj)), crypto.createPublicKey(pem), Buffer.from(signature.sig, 'base64'));
  } catch { return false; }
}

module.exports = { sign, verify, publicPem, keyId };
