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
| **Prove who stands behind the agent** | Agent registered in the Concordium Agent Registry (CIS-8004), owner is a Concordium account; ERC-8004 / A2A [Agent Card](agent-card.json) with the *Verified by Concordium* badge, SHA-256 pinned on-chain; the live app serves the card byte-exact at `/.well-known/agent-card.json` | **Done on testnet.** Agent #2048, token `JyP9TtSB6nF6QmtoVxitT`; the registry's `check-badge` reports badge valid and hash matching. [Re-pin tx](https://ccdexplorer.io/testnet/transaction/15c18f99bc521e7e4602e093559a45aea109701893c32e0549975f5d65ab93b5) |
| **Leave a record** | [Hash-chained, append-only decision log](audit.js); Merkle checkpoints; public re-verification at `/v1/audit/verify` | **Done on testnet.** Checkpoint root written to the agent's on-chain metadata under key `audit_root` ([tx](https://ccdexplorer.io/testnet/transaction/5e916d606b3477d81469c8bf9a54ec3da53c7cd08381165438faa3978aee9679)) and read back to confirm |
| **Pay and get paid** | [x402](x402.js) pay-per-call `GET /v1/signals`, each batch Ed25519-signed ([signing.js](signing.js)) and stamped with the audit-log head; a [buyer agent](agents/buyer.js) checks the Concordium registry (Active, badge valid, card hash, network) before taking data and refuses revoked agents | Signed feed and buyer agent work end to end. **Payment is not live:** x402 is built and tested only with a mock facilitator, and the public demo feed is currently free |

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
npm test                 # 29 tests
npm start                # http://127.0.0.1:3000
```

Admin actions (reset portfolio, clear journal, run backtest, create audit checkpoint, add a demo signal,
rebuild stats) require `Authorization: Bearer $ADMIN_TOKEN`. In production the server refuses them if no token is set.

Docker: `docker build -t apex . && docker run -p 3000:3000 -v apex-data:/data -e ADMIN_TOKEN=... apex`.
Render: see [render.yaml](render.yaml) (persistent disk mounted at `/var/data`).

## Known limitations (read before relying on this)

- **Free-tier demo is not persistent.** The public demo runs on a free Render instance with no disk.
  Its SQLite database, including the audit log, is wiped on every restart or redeploy, and the instance sleeps
  when idle. After a wipe the log starts again from entry 1, so an earlier on-chain `audit_root` then refers to
  history this instance no longer holds. The blueprint in `render.yaml` (paid plan plus disk) avoids this.
  For production, use a managed database and regular backups.
- **Results are simulated.** Everything is paper trading on public price data. Backtest and live figures are
  not audited performance and are not a forecast.
- **Demo signals are labelled.** An admin can add a sample signal for walkthroughs. It is tagged `DEMO`, flagged
  `demo: true` in the signed feed, recorded as `demo_signal_created` in the audit log, never traded, and
  excluded from statistics.
- **Read endpoints are public by design.** Signals, journal, stats, portfolio, the audit log and CSV exports
  need no login. They contain simulated data and no user data. They are rate limited (240 requests a minute on
  `/api`, 10 a minute on the CSV exports), inputs are validated, and each export is capped at 5,000 rows.
  Anything that changes state is admin-only.
- **Backtests no longer change live statistics.** Earlier versions added each backtest run to the live
  per-pattern statistics, so repeated runs inflated them. A run now replaces its own contribution in a separate
  table and leaves live trades alone. A database polluted by older runs can be repaired with
  `POST /api/admin/rebuild-stats`, which recomputes live stats from the journal.
- **Market data depends on third parties.** Prices come from CoinGecko, KuCoin and Binance. Some of them
  geo-block cloud regions, so a host may need a different region or `BINANCE_HOSTS`. Failure reasons are logged.
- **Single-process SQLite** (no clustering), a shared-secret admin token, and no external penetration test yet.

## Architecture

```
signal-engine.js   pattern detection + scoring        audit.js     hash-chained decision log
data-sources.js    KuCoin / Binance / CoinGecko        security.js  admin auth, WS origin, rate limit
portfolio.js       paper-trading accounting            server.js    API, WebSocket, scheduler
backtester.js      walk-forward replay                 public/      web terminal + legal page
```

## Concordium components used

Agent Registry (CIS-8004) with the Verified by Concordium badge · the hosted registry REST service
(buyer-side trust check) · on-chain anchoring of audit checkpoints through the registry's `setMetadata`.
Planned, not live: x402 payments on Concordium and sponsored transactions (the sponsor service has no
testnet configuration).


## Licence

Apache-2.0 — see [LICENSE](LICENSE).
