# Apex Trading Tool

An automated crypto chart-pattern signal agent, made **accountable** with Concordium.
Built for the Encode Club × Concordium **Trusted Agents Hackathon** (2 Nov – 9 Dec 2026).

> Informational / paper-trading only. Not investment advice — see [public/legal.html](public/legal.html).
> The *Verified by Concordium* badge does not mean Concordium has reviewed or endorsed this software.

## What it does

- Scans 26 crypto pairs (and gold/silver) on 15m/1h/4h/1d for chart patterns, filtered by trend regime, higher-timeframe bias, session and structure.
- Publishes signals (entry / stop / target) to a live web terminal and Telegram.
- Tracks every signal in a **paper-trading** portfolio: one position per signal, closed once at +1R (take-profit) or −1R (stop).
- Replays history with a walk-forward backtester (fees and slippage included).

## What the hackathon adds — accountability

| Pillar | Implementation | Status |
|---|---|---|
| **Prove who stands behind the agent** | Agent registered in the Concordium Agent Registry (CIS-8004), owner verified by Concordium ID; ERC-8004 / A2A [Agent Card](agent-card.json) served byte-exact at `/.well-known/agent-card.json`, SHA-256 pinned on-chain | Card + hash endpoint built; on-chain registration pending |
| **Leave a record** | [Hash-chained, append-only decision log](audit.js); Merkle checkpoints anchored on testnet; public re-verification at `/v1/audit/verify` | Built and tested; on-chain anchor pending |
| **Pay and get paid** | [x402](x402.js) pay-per-call `GET /v1/signals`, each batch Ed25519-signed ([signing.js](signing.js)) and stamped with the audit-log head; a [buyer agent](agents/buyer.js) checks the Concordium registry (Active, badge valid, card hash, network) before paying and refuses revoked agents | Built and tested with a mock facilitator; testnet payment wiring pending |

## Verify the log yourself

```bash
curl https://<host>/v1/audit/verify          # recompute the whole hash chain
curl https://<host>/v1/audit/anchors         # checkpoints and their on-chain tx hashes
curl https://<host>/v1/audit/anchors/1/verify
curl https://<host>/v1/agent-card/hash       # must equal metadata_hash in the CIS-8004 token
```

Editing, deleting or reordering any past row breaks verification at that exact row.
The database also rejects `UPDATE`/`DELETE` on the log.

## Run it

```bash
npm ci
cp .env.example .env     # set ADMIN_TOKEN (and optional Telegram / Twelve Data keys)
npm test                 # 18 tests
npm start                # http://127.0.0.1:3000
```

Admin actions (reset portfolio, clear journal, run backtest, create audit checkpoint) require
`Authorization: Bearer $ADMIN_TOKEN`. In production the server refuses them if no token is set.

Docker: `docker build -t apex . && docker run -p 3000:3000 -v apex-data:/data -e ADMIN_TOKEN=... apex`.
Render: see [render.yaml](render.yaml) (persistent disk mounted at `/var/data`).

## Architecture

```
signal-engine.js   pattern detection + scoring        audit.js     hash-chained decision log
data-sources.js    KuCoin / Binance / CoinGecko        security.js  admin auth, WS origin, rate limit
portfolio.js       paper-trading accounting            server.js    API, WebSocket, scheduler
backtester.js      walk-forward replay                 public/      web terminal + legal page
```

## Concordium components used

Agent Registry (CIS-8004) + Verified by Concordium badge · registry MCP server (buyer-side trust check) ·
x402 payments with sponsored transactions · on-chain anchoring of audit checkpoints.


## Licence

Apache-2.0 — see [LICENSE](LICENSE).
