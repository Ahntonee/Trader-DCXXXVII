'use strict';
// Isolated DB so tests never touch real data. Must be set before requiring db.js.
const os = require('os'), path = require('path'), fs = require('fs');
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apex-test-')), 'test.db');
process.env.DB_PATH = tmp;

const { test, after } = require('node:test');
const assert = require('node:assert');
const db = require('../db');

after(() => { try { db.db.close(); fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); } catch { } });

const bt = [{ pattern: 'Double Top', tf: '15m', asset_class: 'crypto', wins: 30, losses: 10, total_r: 20 }];
const rate = () => db.getEngineWinRates.all().find(r => r.pattern === 'Double Top' && r.tf === '15m');

test('re-running a backtest does not inflate stats', () => {
  db.replaceBacktestPatternStats(bt);
  const first = { ...rate() };
  for (let i = 0; i < 5; i++) db.replaceBacktestPatternStats(bt);   // five more runs
  const after5 = rate();
  assert.strictEqual(after5.count, first.count);
  assert.strictEqual(after5.wins, first.wins);
  assert.strictEqual(after5.count, 40);                              // wins + losses only
  assert.ok(Math.abs(after5.win_rate - 0.75) < 1e-9);
});

test('backtest never writes to the live pattern_stats table', () => {
  db.replaceBacktestPatternStats(bt);
  assert.strictEqual(db.getPatternStats.all().length, 0);
});

test('live closed trades add to, and are not replaced by, the backtest', () => {
  db.replaceBacktestPatternStats(bt);
  db.upsertPatternStat.run({ pattern: 'Double Top', tf: '15m', asset_class: 'crypto', wins: 0, losses: 1, total_r: -1, count: 1, win_rate: 0, avg_r: -1 });
  assert.strictEqual(rate().count, 41);
  db.replaceBacktestPatternStats(bt);                                // another backtest run
  assert.strictEqual(rate().count, 41);                              // live trade survives
  assert.strictEqual(db.getPatternStats.all()[0].count, 1);
});

test('rebuild repairs live stats from the journal', () => {
  db.upsertPatternStat.run({ pattern: 'Double Top', tf: '15m', asset_class: 'crypto', wins: 500, losses: 0, total_r: 500, count: 500, win_rate: 1, avg_r: 1 }); // simulated pollution
  db.rebuildPatternStatsFromJournal();                               // journal is empty here
  assert.strictEqual(db.getPatternStats.all().length, 0);
});
