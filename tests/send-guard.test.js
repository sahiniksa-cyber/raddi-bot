'use strict';

// WhatsApp send guard: policy from WhatsApp's own counters (pure) + the
// campaign worker on REAL Postgres (PGlite + production migrations).
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateSendGuard } = require('../src/services/whatsapp/send-guard');

const now = new Date('2026-12-09T12:00:00Z');

test('an active reach-out lock blocks EVERY send until it ends (+buffer)', () => {
  const g = evaluateSendGuard({ now, lock: { isActive: true, timeEnforcementEnds: new Date('2026-12-09T18:00:00Z'), enforcementType: 'RESTRICT_ALL_COMPANIONS' } });
  assert.equal(g.allowWarm, false);
  assert.equal(g.allowCold, false);
  assert.equal(g.reason, 'reachout_lock');
  assert.ok(g.resumeAt > new Date('2026-12-09T18:00:00Z'));
});

test('an expired or cleared lock does not block', () => {
  assert.equal(evaluateSendGuard({ now, lock: { isActive: true, timeEnforcementEnds: new Date('2026-12-09T10:00:00Z') } }).allowCold, true);
  assert.equal(evaluateSendGuard({ now, lock: { isActive: false } }).allowCold, true);
});

test('new-chat quota: warnings/cap stop COLD sends before the lock, warm continue', () => {
  for (const status of ['FIRST_WARNING', 'SECOND_WARNING', 'CAPPED']) {
    const g = evaluateSendGuard({ now, cap: { capping_status: status, total_quota: 94, used_quota: 60, cycle_end_timestamp: '1765400000' } });
    assert.equal(g.allowCold, false, status);
    assert.equal(g.allowWarm, true, status);
  }
});

test('cold sends stop at 80% of WhatsApp\'s own quota', () => {
  assert.equal(evaluateSendGuard({ now, cap: { capping_status: 'NONE', total_quota: 100, used_quota: 50 } }).coldRemaining, 30);
  const full = evaluateSendGuard({ now, cap: { capping_status: 'NONE', total_quota: 100, used_quota: 80 } });
  assert.equal(full.allowCold, false);
  assert.equal(full.reason, 'new_chat_budget_reached');
});

test('unknown counters → allowed, caller applies its fallback cap', () => {
  const g = evaluateSendGuard({ now });
  assert.equal(g.allowCold, true);
  assert.equal(g.coldRemaining, null);
});

test('Baileys manager reads WhatsApp\'s lock + quota (cached) and persists them', async () => {
  const { BaileysConnectionManager } = require('../src/services/whatsapp/baileys-connection-manager');
  const writes = [];
  const mgr = new BaileysConnectionManager({
    userId: 'u-guard', dataDir: require('os').tmpdir(), logger: { info() {}, warn() {}, error() {} },
    ingestService: { ingestWhatsappMessage: async () => ({}) },
    database: { isConfigured: () => true, query: async (sql, params) => { writes.push({ sql, params }); return { rows: [] }; } },
  });
  mgr.log = () => {};
  let lockCalls = 0;
  mgr.ready = true;
  mgr.sock = {
    fetchAccountReachoutTimelock: async () => { lockCalls += 1; return { isActive: true, timeEnforcementEnds: new Date('2026-12-09T20:00:00Z'), enforcementType: 'RESTRICT_ALL_COMPANIONS' }; },
    fetchNewChatMessageCap: async () => ({ capping_status: 'FIRST_WARNING', total_quota: 94, used_quota: 71 }),
  };
  const g1 = await mgr.getSendGuard();
  assert.equal(g1.lock.isActive, true);
  assert.equal(g1.cap.capping_status, 'FIRST_WARNING');
  await mgr.getSendGuard();
  assert.equal(lockCalls, 1, 'second read within 10 minutes uses the cache');
  await new Promise(r => setImmediate(r));
  assert.ok(writes.some(w => /whatsapp_send_guard/.test(w.sql)), 'persisted for after a device removal');
  // A push notification updates it immediately.
  mgr.recordReachoutLock({ isActive: false }, 'notification');
  assert.equal((await mgr.getSendGuard()).lock.isActive, false);
});

// Production 2026-12-11: the account answered total=0/used=0 NOT_ELIGIBLE —
// the guard read it as "budget reached" and blocked every resume.
test('a number the new-chat capping does not apply to is NOT treated as "quota used up"', () => {
  const g = evaluateSendGuard({ now, cap: { mv_status: 'NOT_ELIGIBLE', ote_status: 'NOT_ELIGIBLE', used_quota: 0, total_quota: 0, capping_status: 'NONE', cycle_end_timestamp: '1', cycle_start_timestamp: '0' } });
  assert.equal(g.allowCold, true);
  assert.equal(g.coldRemaining, null, 'unknown → the conservative fallback cap applies');
  assert.equal(g.reason, null);
});
