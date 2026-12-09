'use strict';
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// DB location is configurable so it can live on a PERSISTENT disk.
// Default: alongside the app (fine for local / a VPS where the disk
// persists). On an ephemeral host (Render free tier) point DB_PATH at a
// mounted persistent disk, e.g. DB_PATH=/var/data/apex.db, so journal
// history survives restarts and redeploys.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'apex.db');
try { fs.mkdirSync(path.dirname(DB_PATH), { recursive: true }); } catch {}
console.log(`[DB] Using database at: ${DB_PATH}`);

const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS signals (
    id TEXT PRIMARY KEY,
    pair_id TEXT NOT NULL,
    sym TEXT NOT NULL,
    tf TEXT NOT NULL,
    asset_class TEXT DEFAULT 'crypto',
    dir TEXT NOT NULL,
    pattern TEXT NOT NULL,
    candle_pattern TEXT,
    entry REAL NOT NULL,
    sl REAL NOT NULL,
    tp1 REAL NOT NULL,
    tp2 REAL,
    htf_bias TEXT,
    confidence INTEGER NOT NULL,
    adx REAL,
    filters TEXT,
    status TEXT DEFAULT 'pending',
    entry_price REAL,
    close_price REAL,
    r_mult REAL,
    detected_at INTEGER NOT NULL,
    entered_at INTEGER,
    closed_at INTEGER,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id TEXT NOT NULL,
    sym TEXT NOT NULL,
    tf TEXT NOT NULL,
    dir TEXT NOT NULL,
    pattern TEXT NOT NULL,
    htf_bias TEXT,
    entry REAL,
    exit_price REAL,
    sl REAL,
    tp1 REAL,
    tp2 REAL,
    outcome TEXT NOT NULL,
    r_mult REAL NOT NULL,
    pnl_pct REAL,
    confidence INTEGER,
    opened_at INTEGER,
    closed_at INTEGER,
    date TEXT
  );

  CREATE TABLE IF NOT EXISTS pattern_stats (
    pattern TEXT NOT NULL,
    tf TEXT NOT NULL,
    asset_class TEXT NOT NULL,
    wins INTEGER DEFAULT 0,
    losses INTEGER DEFAULT 0,
    total_r REAL DEFAULT 0,
    count INTEGER DEFAULT 0,
    win_rate REAL DEFAULT 0,
    avg_r REAL DEFAULT 0,
    PRIMARY KEY (pattern, tf, asset_class)
  );

  CREATE TABLE IF NOT EXISTS backtest_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_at INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    tf TEXT NOT NULL,
    pattern TEXT NOT NULL,
    total_signals INTEGER,
    wins INTEGER,
    losses INTEGER,
    win_rate REAL,
    avg_r REAL,
    max_dd REAL,
    sharpe REAL,
    sample_from TEXT,
    sample_to TEXT
  );

  CREATE TABLE IF NOT EXISTS portfolio (
    id          INTEGER PRIMARY KEY CHECK(id=1),
    balance     REAL    NOT NULL DEFAULT 100,
    starting    REAL    NOT NULL DEFAULT 100,
    peak        REAL    NOT NULL DEFAULT 100,
    risk_pct    REAL    NOT NULL DEFAULT 1.0,
    total_trades INTEGER DEFAULT 0,
    wins        INTEGER DEFAULT 0,
    losses      INTEGER DEFAULT 0,
    be_trades   INTEGER DEFAULT 0,
    total_pnl   REAL    DEFAULT 0,
    updated_at  INTEGER
  );
  INSERT OR IGNORE INTO portfolio (id,balance,starting,peak,risk_pct,total_trades,wins,losses,be_trades,total_pnl,updated_at)
  VALUES (1,100,100,100,1.0,0,0,0,0,0,0);

  CREATE TABLE IF NOT EXISTS paper_trades (
    id           TEXT PRIMARY KEY,
    signal_id    TEXT NOT NULL,
    sym          TEXT NOT NULL,
    tf           TEXT NOT NULL,
    dir          TEXT NOT NULL,
    pattern      TEXT,
    entry        REAL NOT NULL,
    sl           REAL NOT NULL,
    tp1          REAL NOT NULL,
    tp2          REAL,
    risk_amount  REAL NOT NULL,
    win_rate     REAL,
    status       TEXT DEFAULT 'open',
    pnl_tp1      REAL DEFAULT 0,
    pnl_final    REAL DEFAULT 0,
    pnl_total    REAL DEFAULT 0,
    balance_before REAL,
    balance_after  REAL,
    opened_at    INTEGER,
    closed_at    INTEGER,
    outcome      TEXT
  );
`);

// ── v3 schema migrations (safe — no-op if column already exists) ──────
const _v3Cols = [
  "ALTER TABLE signals ADD COLUMN tier TEXT",
  "ALTER TABLE signals ADD COLUMN votes INTEGER",
  "ALTER TABLE signals ADD COLUMN ci REAL",
  "ALTER TABLE signals ADD COLUMN struct_label TEXT",
  "ALTER TABLE signals ADD COLUMN entry_mode TEXT",
  "ALTER TABLE signals ADD COLUMN mtf_stack INTEGER DEFAULT 0",
  "ALTER TABLE signals ADD COLUMN mtf_tfs TEXT",
  "ALTER TABLE signals ADD COLUMN vpvr_label TEXT",
  "ALTER TABLE signals ADD COLUMN vol_regime TEXT",
  "ALTER TABLE signals ADD COLUMN size_mult REAL",
];
for (const sql of _v3Cols) {
  try { db.exec(sql); } catch (e) { /* column already exists — fine */ }
}

// ── Signals ──────────────────────────────────────────────────
const insertSignal = db.prepare(`
  INSERT OR IGNORE INTO signals
  (id,pair_id,sym,tf,asset_class,dir,pattern,candle_pattern,entry,sl,tp1,tp2,htf_bias,confidence,adx,filters,status,detected_at,expires_at,tier,votes,ci,struct_label,entry_mode,mtf_stack,mtf_tfs,vpvr_label,vol_regime,size_mult)
  VALUES (@id,@pair_id,@sym,@tf,@asset_class,@dir,@pattern,@candle_pattern,@entry,@sl,@tp1,@tp2,@htf_bias,@confidence,@adx,@filters,@status,@detected_at,@expires_at,@tier,@votes,@ci,@struct_label,@entry_mode,@mtf_stack,@mtf_tfs,@vpvr_label,@vol_regime,@size_mult)
`);

const updateSignalStatus = db.prepare(`
  UPDATE signals SET status=@status, entry_price=@entry_price, close_price=@close_price,
  r_mult=@r_mult, entered_at=@entered_at, closed_at=@closed_at WHERE id=@id
`);

const getActiveSignals = db.prepare(`
  SELECT * FROM signals WHERE status NOT IN ('sl_hit','tp2_hit','expired') ORDER BY detected_at DESC
`);

const getSignalById = db.prepare(`SELECT * FROM signals WHERE id=?`);

const expireOldSignals = db.prepare(`
  UPDATE signals SET status='expired' WHERE status='pending' AND expires_at < ? AND status NOT IN ('entered','sl_hit','tp2_hit','expired')
`);

// ── Journal ───────────────────────────────────────────────────
const insertJournal = db.prepare(`
  INSERT INTO journal (signal_id,sym,tf,dir,pattern,htf_bias,entry,exit_price,sl,tp1,tp2,outcome,r_mult,pnl_pct,confidence,opened_at,closed_at,date)
  VALUES (@signal_id,@sym,@tf,@dir,@pattern,@htf_bias,@entry,@exit_price,@sl,@tp1,@tp2,@outcome,@r_mult,@pnl_pct,@confidence,@opened_at,@closed_at,@date)
`);

const getJournal     = db.prepare(`SELECT * FROM journal ORDER BY closed_at DESC LIMIT 2000`);
const getFullJournal = db.prepare(`SELECT * FROM journal ORDER BY closed_at DESC`);
const getAllSignals   = db.prepare(`SELECT * FROM signals ORDER BY detected_at DESC`);
const clearJournal   = db.prepare(`DELETE FROM journal`);
const updateSignalSL = db.prepare(`UPDATE signals SET sl=@sl WHERE id=@id`);

// ── Pattern stats ─────────────────────────────────────────────
const upsertPatternStat = db.prepare(`
  INSERT INTO pattern_stats (pattern,tf,asset_class,wins,losses,total_r,count,win_rate,avg_r)
  VALUES (@pattern,@tf,@asset_class,@wins,@losses,@total_r,@count,@win_rate,@avg_r)
  ON CONFLICT(pattern,tf,asset_class) DO UPDATE SET
    wins=wins+@wins, losses=losses+@losses, total_r=total_r+@total_r, count=count+@count,
    win_rate=CAST(wins+@wins AS REAL)/CAST(count+@count AS REAL),
    avg_r=(total_r+@total_r)/CAST(count+@count AS REAL)
`);

const getPatternStats = db.prepare(`SELECT * FROM pattern_stats ORDER BY count DESC`);

// Backtest contribution to pattern win-rates. REPLACED on every backtest run, so
// re-running a backtest can never inflate the stats (it used to be added to the
// live table each time). pattern_stats now holds live closed trades only.
db.exec(`
  CREATE TABLE IF NOT EXISTS backtest_pattern_stats (
    pattern TEXT NOT NULL,
    tf TEXT NOT NULL,
    asset_class TEXT NOT NULL,
    wins INTEGER DEFAULT 0,
    losses INTEGER DEFAULT 0,
    total_r REAL DEFAULT 0,
    PRIMARY KEY (pattern, tf, asset_class)
  );
`);
const _insertBtStat = db.prepare(`
  INSERT INTO backtest_pattern_stats (pattern,tf,asset_class,wins,losses,total_r)
  VALUES (@pattern,@tf,@asset_class,@wins,@losses,@total_r)
`);
const replaceBacktestPatternStats = db.transaction(rows => {
  db.prepare('DELETE FROM backtest_pattern_stats').run();
  for (const r of rows) _insertBtStat.run(r);
});

// What the signal engine gates on: live closed trades + latest backtest, summed.
// count = closed trades (wins + losses); win_rate = wins / closed.
const getEngineWinRates = db.prepare(`
  SELECT pattern, tf, asset_class,
         SUM(wins) AS wins, SUM(losses) AS losses, SUM(total_r) AS total_r,
         SUM(wins + losses) AS count,
         CASE WHEN SUM(wins + losses) > 0 THEN CAST(SUM(wins) AS REAL) / SUM(wins + losses) ELSE 0 END AS win_rate,
         CASE WHEN SUM(wins + losses) > 0 THEN SUM(total_r) / SUM(wins + losses) ELSE 0 END AS avg_r
  FROM (
    SELECT pattern, tf, asset_class, wins, losses, total_r FROM pattern_stats
    UNION ALL
    SELECT pattern, tf, asset_class, wins, losses, total_r FROM backtest_pattern_stats
  )
  GROUP BY pattern, tf, asset_class
`);

// Repair path for databases polluted by older backtest runs: rebuild the live
// stats from the journal (closed live trades). Note: clearing the journal is
// an explicit admin action, so a rebuild after a clear starts from zero.
const rebuildPatternStatsFromJournal = db.transaction(() => {
  db.prepare('DELETE FROM pattern_stats').run();
  db.prepare(`
    INSERT INTO pattern_stats (pattern,tf,asset_class,wins,losses,total_r,count,win_rate,avg_r)
    SELECT j.pattern, j.tf, COALESCE(s.asset_class,'crypto'),
           SUM(CASE WHEN j.r_mult > 0 THEN 1 ELSE 0 END),
           SUM(CASE WHEN j.r_mult < 0 THEN 1 ELSE 0 END),
           SUM(j.r_mult), COUNT(*),
           CAST(SUM(CASE WHEN j.r_mult > 0 THEN 1 ELSE 0 END) AS REAL) / COUNT(*),
           SUM(j.r_mult) / COUNT(*)
    FROM journal j LEFT JOIN signals s ON s.id = j.signal_id
    GROUP BY j.pattern, j.tf, COALESCE(s.asset_class,'crypto')
  `).run();
});

const getPatternWinRate = db.prepare(`
  SELECT win_rate, count FROM pattern_stats WHERE pattern=? AND tf=? AND asset_class=?
`);

// ── Backtest results ──────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS backtest_meta (
    id          INTEGER PRIMARY KEY CHECK(id=1),
    last_run_at INTEGER,
    status      TEXT,
    message     TEXT,
    row_count   INTEGER DEFAULT 0
  );
  INSERT OR IGNORE INTO backtest_meta (id) VALUES (1);
`);

const insertBacktestResult = db.prepare(`
  INSERT INTO backtest_results (run_at,symbol,tf,pattern,total_signals,wins,losses,win_rate,avg_r,max_dd,sharpe,sample_from,sample_to)
  VALUES (@run_at,@symbol,@tf,@pattern,@total_signals,@wins,@losses,@win_rate,@avg_r,@max_dd,@sharpe,@sample_from,@sample_to)
`);

const getBacktestResults = db.prepare(`
  SELECT * FROM backtest_results WHERE run_at=(SELECT MAX(run_at) FROM backtest_results) ORDER BY win_rate DESC
`);

const getBacktestMeta    = db.prepare(`SELECT * FROM backtest_meta WHERE id=1`);
const upsertBacktestMeta = db.prepare(`
  UPDATE backtest_meta SET last_run_at=@last_run_at, status=@status, message=@message, row_count=@row_count WHERE id=1
`);

// ── Trade flow (signals + paper trade joined) ─────────────────────
const getTradeFlow = db.prepare(`
  SELECT
    s.id, s.sym, s.tf, s.dir, s.pattern,
    s.status, s.detected_at, s.entered_at, s.closed_at,
    s.entry, s.entry_price, s.close_price, s.r_mult,
    s.sl, s.tp1, s.tp2,
    pt.risk_amount, pt.pnl_tp1, pt.pnl_final, pt.pnl_total,
    pt.outcome    AS pt_outcome,
    pt.status     AS pt_status,
    pt.balance_before, pt.balance_after,
    pt.opened_at  AS pt_opened_at,
    pt.closed_at  AS pt_closed_at
  FROM signals s
  LEFT JOIN paper_trades pt ON pt.signal_id = s.id
  WHERE s.pattern IS NOT NULL
  ORDER BY s.detected_at DESC
  LIMIT 300
`);

const getSignalSummary = db.prepare(`
  SELECT
    COUNT(*)                                                              AS total_fired,
    SUM(CASE WHEN status='tp1_hit' THEN 1 ELSE 0 END)                    AS tp1_hits,
    SUM(CASE WHEN status='tp2_hit' THEN 1 ELSE 0 END)                    AS tp2_hits,
    SUM(CASE WHEN status='sl_hit'  THEN 1 ELSE 0 END)                    AS sl_hits,
    SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END)                    AS expired,
    SUM(CASE WHEN status IN ('pending','entered') THEN 1 ELSE 0 END)           AS active
  FROM signals WHERE COALESCE(tier,'') <> 'DEMO'
`);

// Today-scoped counts (detected since the given UTC-midnight ms timestamp).
// Used by the journal TODAY view for fired/expired, which the client
// can't derive on its own (expired signals never reach the journal).
const getTodaySummary = db.prepare(`
  SELECT
    SUM(CASE WHEN detected_at >= @todayStart THEN 1 ELSE 0 END)                                                           AS fired_today,
    SUM(CASE WHEN status='expired' AND detected_at >= @todayStart THEN 1 ELSE 0 END)                                     AS expired_today,
    SUM(CASE WHEN detected_at >= @yestStart AND detected_at < @todayStart THEN 1 ELSE 0 END)                             AS fired_yesterday,
    SUM(CASE WHEN status='expired' AND detected_at >= @yestStart AND detected_at < @todayStart THEN 1 ELSE 0 END)        AS expired_yesterday
  FROM signals WHERE COALESCE(tier,'') <> 'DEMO'
`);

// ── Portfolio ─────────────────────────────────────────────────
const getPortfolio = db.prepare(`SELECT * FROM portfolio WHERE id=1`);

const updatePortfolio = db.prepare(`
  UPDATE portfolio SET balance=@balance, peak=@peak, total_pnl=@total_pnl,
  wins=@wins, losses=@losses, be_trades=@be_trades,
  total_trades=@total_trades, updated_at=@updated_at WHERE id=1
`);

const resetPortfolio = db.prepare(`
  UPDATE portfolio SET balance=@starting, starting=@starting, peak=@starting,
  risk_pct=@risk_pct, total_trades=0, wins=0, losses=0, be_trades=0,
  total_pnl=0, updated_at=@updated_at WHERE id=1
`);

const insertPaperTrade = db.prepare(`
  INSERT OR IGNORE INTO paper_trades
  (id,signal_id,sym,tf,dir,pattern,entry,sl,tp1,tp2,risk_amount,win_rate,status,pnl_tp1,pnl_final,pnl_total,balance_before,opened_at)
  VALUES (@id,@signal_id,@sym,@tf,@dir,@pattern,@entry,@sl,@tp1,@tp2,@risk_amount,@win_rate,@status,0,0,0,@balance_before,@opened_at)
`);

const getPaperTrade          = db.prepare(`SELECT * FROM paper_trades WHERE signal_id=?`);
const getOpenPaperTrades     = db.prepare(`SELECT * FROM paper_trades WHERE status IN ('open','tp1') ORDER BY opened_at DESC`);
const getPaperTrades         = db.prepare(`SELECT * FROM paper_trades ORDER BY opened_at DESC LIMIT 500`);

const updatePaperTradeTP1    = db.prepare(`UPDATE paper_trades SET status='tp1', pnl_tp1=@pnl_tp1 WHERE signal_id=@signal_id`);

const updatePaperTradeClose  = db.prepare(`
  UPDATE paper_trades SET status='closed', pnl_final=@pnl_final, pnl_total=@pnl_total,
  balance_after=@balance_after, outcome=@outcome, closed_at=@closed_at WHERE signal_id=@signal_id
`);

// Wraps any function in a SQLite transaction — all writes succeed or none do.
// Protects multi-step operations (TP1 hit: journal + SL update + stat) from
// leaving the DB in a partial state if the process crashes mid-way.
function withTransaction(fn) { return db.transaction(fn)(); }

module.exports = {
  insertSignal,
  updateSignalStatus,
  getActiveSignals,
  getSignalById,
  expireOldSignals,
  insertJournal,
  getJournal,
  getFullJournal,
  getAllSignals,
  clearJournal,
  updateSignalSL,
  upsertPatternStat,
  getPatternStats,
  replaceBacktestPatternStats,
  getEngineWinRates,
  rebuildPatternStatsFromJournal,
  getPatternWinRate,
  insertBacktestResult,
  getBacktestResults,
  getBacktestMeta, upsertBacktestMeta,
  getTradeFlow,
  getSignalSummary,
  getTodaySummary,
  getPortfolio, updatePortfolio, resetPortfolio,
  insertPaperTrade, getPaperTrade, getOpenPaperTrades, getPaperTrades,
  updatePaperTradeTP1, updatePaperTradeClose,
  withTransaction,
  db,
};
