'use strict';

// Quality metrics computed from REAL pipeline runs on real Postgres.
const { createPipeline, rubberStamp } = require('./helpers/pipeline-harness');
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeQualityMetrics } = require('../src/services/quality/quality-metrics');

let P; let A; let B;
test.before(async () => {
  P = await createPipeline();
  A = await P.addTenant({ storeName: 'أ', products: [{ name: 'قلم ذكي', price: '120 ريال' }] });
  B = await P.addTenant({ storeName: 'ب', products: [{ name: 'كوب', price: '30 ريال' }] });

  P.setScript(rubberStamp('سعر القلم الذكي 120 ريال'));
  await P.run(await P.customerSays(A, '966500001001@s.whatsapp.net', ['كم سعر القلم؟']));
  P.setScript(rubberStamp('عليه ضمان 5 سنوات'));
  await P.run(await P.customerSays(A, '966500001002@s.whatsapp.net', ['عليه ضمان؟']));
  P.setScript(rubberStamp('الكوب 30 ريال'));
  await P.run(await P.customerSays(B, '966500001003@s.whatsapp.net', ['كم الكوب']));
  await P.database.query(
    `INSERT INTO ai_usage (user_id, model, input_tokens, output_tokens, cost_usd) VALUES ($1, 'm', 1000, 200, 0.0025)`, [A],
  );
});
test.after(async () => { await P.close(); });

test('metrics count conversations, AI-resolved vs handed-off, and the unanswered question', async () => {
  const m = await computeQualityMetrics({ database: P.database, userId: A, days: 7 });
  assert.equal(m.conversations, 2);
  assert.equal(m.aiResolved, 1);
  assert.equal(m.handedOff, 1);
  assert.equal(m.aiResolvedRate, 50);
  assert.ok(m.handoffsByReason.some(r => r.reason === 'unverified_claim'));
  assert.ok(m.unansweredQuestions.some(u => /ضمان/.test(u.question)));
  assert.equal(m.blockedUnverified >= 1, true, 'the invented warranty was blocked and counted');
  assert.ok(Number(m.cost.usd) >= 0.0025, 'includes the recorded pipeline usage + the seeded row');
  assert.ok(m.cost.calls >= 2);
  assert.ok(m.responseTime.samples >= 1);
});

test('metrics are tenant-isolated', async () => {
  const m = await computeQualityMetrics({ database: P.database, userId: B, days: 7 });
  assert.equal(m.conversations, 1);
  assert.equal(m.handedOff, 0);
  assert.ok(Number(m.cost.usd) < 0.0025, "never includes tenant A's spend");
  assert.equal(m.unansweredQuestions.length, 0);
});
