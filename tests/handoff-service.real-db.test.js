'use strict';

// Human Handoff service against REAL PostgreSQL (PGlite + production migrations).
// Two synthetic tenants prove isolation; nothing here is store-specific.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRealDb, seedTenant, seedConversation } = require('./helpers/pg-real');
const H = require('../src/services/handoff/handoff-service');

let database; let tenantA; let tenantB; let convA; let convA2; let convB;

test.before(async () => {
  database = await createRealDb();
  tenantA = await seedTenant(database);
  tenantB = await seedTenant(database);
  convA = await seedConversation(database, tenantA, '966500000001@s.whatsapp.net');
  convA2 = await seedConversation(database, tenantA, '966500000002@s.whatsapp.net');
  convB = await seedConversation(database, tenantB, '966500000001@s.whatsapp.net');
});
test.after(async () => { await database?.close(); });

async function pausedUntil(convId, userId) {
  const r = await database.query('SELECT escalated_until FROM conversations WHERE id = $1 AND user_id = $2', [convId, userId]);
  return r.rows[0]?.escalated_until || null;
}

test('openHandoff creates ONE open record and pauses ONLY that conversation', async () => {
  const r = await H.openHandoff({ database, userId: tenantA, conversationId: convA, sender: 's', reason: H.REASONS.KNOWLEDGE_GAP, question: 'هل يوجد ضمان؟' });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.ok(await pausedUntil(convA, tenantA), 'conversation A paused');
  assert.equal(await pausedUntil(convA2, tenantA), null, 'sibling conversation untouched');
  assert.equal(await pausedUntil(convB, tenantB), null, 'other tenant untouched');
});

test('a second trigger extends the same open handoff (no duplicate, no spam)', async () => {
  const r = await H.openHandoff({ database, userId: tenantA, conversationId: convA, sender: 's', reason: H.REASONS.UNVERIFIED_CLAIM, question: 'كم مدة الضمان؟' });
  assert.equal(r.created, false);
  const rows = (await database.query(`SELECT question FROM conversation_handoffs WHERE user_id = $1 AND conversation_id = $2 AND status = 'open'`, [tenantA, convA])).rows;
  assert.equal(rows.length, 1);
  assert.match(rows[0].question, /هل يوجد ضمان؟ \| كم مدة الضمان؟/);
});

test('listHandoffs is tenant-scoped and carries the Arabic reason label', async () => {
  await H.openHandoff({ database, userId: tenantB, conversationId: convB, sender: 's', reason: H.REASONS.CUSTOMER_REQUEST, question: 'ابي موظف' });
  const a = await H.listHandoffs({ database, userId: tenantA });
  const b = await H.listHandoffs({ database, userId: tenantB });
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.equal(a[0].conversation_id, convA);
  assert.equal(a[0].reason_label, H.REASON_LABELS_AR.knowledge_gap);
  assert.ok(!a.some(h => h.conversation_id === convB));
});

test('ai_unavailable does NOT pause (the AI is already down; recovery must stay possible)', async () => {
  const r = await H.openHandoff({ database, userId: tenantA, conversationId: convA2, sender: 's', reason: H.REASONS.AI_UNAVAILABLE, question: 'x' });
  assert.equal(r.pausesAi, false);
  assert.equal(await pausedUntil(convA2, tenantA), null);
});

test('a tenant can opt out of pausing (handoffPausesAi:false)', async () => {
  const c = await seedConversation(database, tenantA, '966500000099@s.whatsapp.net');
  const r = await H.openHandoff({ database, userId: tenantA, conversationId: c, reason: H.REASONS.KNOWLEDGE_GAP, config: { handoffPausesAi: false } });
  assert.equal(r.pausesAi, false);
  assert.equal(await pausedUntil(c, tenantA), null);
});

test('markHandoffAnswered keeps the pause; resolveHandoff lifts it — tenant-scoped', async () => {
  const answered = await H.markHandoffAnswered({ database, userId: tenantA, conversationId: convA, by: 'owner_phone', answer: 'الضمان سنة' });
  assert.equal(answered.updated, 1);
  assert.ok(await pausedUntil(convA, tenantA), 'still paused while the human is talking');

  // Tenant B cannot resolve tenant A's handoff even with the right conversation id.
  const cross = await H.resolveHandoff({ database, userId: tenantB, conversationId: convA });
  assert.equal(cross.updated, 0);

  const resolved = await H.resolveHandoff({ database, userId: tenantA, conversationId: convA, by: 'dashboard' });
  assert.equal(resolved.updated, 1);
  assert.equal(await pausedUntil(convA, tenantA), null, 'AI handed back');
  const row = (await database.query(`SELECT status, staff_answer FROM conversation_handoffs WHERE user_id = $1 AND conversation_id = $2 ORDER BY id DESC LIMIT 1`, [tenantA, convA])).rows[0];
  assert.equal(row.status, 'resolved');
  assert.equal(row.staff_answer, 'الضمان سنة');
});

test('after resolution a new episode can open again (partial unique index)', async () => {
  const r = await H.openHandoff({ database, userId: tenantA, conversationId: convA, reason: H.REASONS.KNOWLEDGE_GAP, question: 'سؤال جديد' });
  assert.equal(r.created, true);
});

test('per-conversation AI switch: disabling keeps it off even when a handoff resolves', async () => {
  await H.setConversationAi({ database, userId: tenantA, conversationId: convA, enabled: false });
  assert.equal(await H.isConversationAiDisabled({ database, userId: tenantA, conversationId: convA }), true);
  assert.equal(await H.isConversationAiDisabled({ database, userId: tenantB, conversationId: convA }), false, 'other tenant sees nothing');
  await H.resolveHandoff({ database, userId: tenantA, conversationId: convA });
  assert.ok(await pausedUntil(convA, tenantA), 'resolve must not clear the pause of a manually disabled conversation');
  await H.setConversationAi({ database, userId: tenantA, conversationId: convA, enabled: true });
  assert.equal(await H.isConversationAiDisabled({ database, userId: tenantA, conversationId: convA }), false);
  assert.equal(await pausedUntil(convA, tenantA), null);
});

test('findOverdueHandoffs honours the tenant SLA and reminds only once per window', async () => {
  const c = await seedConversation(database, tenantB, '966500000777@s.whatsapp.net');
  await database.query(`INSERT INTO bot_configs (user_id, config) VALUES ($1, '{"handoffSlaMinutes": 10}'::jsonb)
                        ON CONFLICT (user_id) DO UPDATE SET config = EXCLUDED.config`, [tenantB]);
  await H.openHandoff({ database, userId: tenantB, conversationId: c, reason: H.REASONS.KNOWLEDGE_GAP, question: 'متى يوصل؟' });
  await database.query(`UPDATE conversation_handoffs SET created_at = NOW() - INTERVAL '15 minutes' WHERE user_id = $1 AND conversation_id = $2`, [tenantB, c]);
  let overdue = await H.findOverdueHandoffs({ database });
  const mine = overdue.find(h => h.conversation_id === c);
  assert.ok(mine, 'overdue after 15m with a 10m SLA');
  assert.equal(mine.sla_minutes, 10);
  await H.markSlaReminded({ database, userId: tenantB, handoffId: mine.id });
  overdue = await H.findOverdueHandoffs({ database });
  assert.ok(!overdue.find(h => h.conversation_id === c), 'not reminded twice in the same window');
});

test('buildConversationDigest gives staff the last turns, compact', () => {
  const d = H.buildConversationDigest([
    { role: 'user', content: 'السلام عليكم' },
    { role: 'assistant', content: 'وعليكم السلام' },
    { role: 'user', content: 'عندي مشكلة في الاشتراك' },
  ]);
  assert.match(d, /العميل: عندي مشكلة في الاشتراك/);
  assert.match(d, /البوت: وعليكم السلام/);
});

test('expired unanswered customer messages are retired AND put in front of a human (real DB)', async () => {
  const { expireStaleQueuedMessages } = require('../src/workers/ai-recovery');
  const c = await seedConversation(database, tenantB, '966500000555@s.whatsapp.net');
  for (const body of ['السلام عليكم', 'وين طلبي؟']) {
    await database.query(
      `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status, created_at)
       VALUES ($1, $2, '966500000555@s.whatsapp.net', 'inbound', 'user', $3, 'queued_for_ai', NOW() - INTERVAL '2 hours')`,
      [c, tenantB, body],
    );
  }
  const r = await expireStaleQueuedMessages({ database, maxAgeMs: 30 * 60 * 1000 });
  assert.ok(r.expired >= 2);
  const h = (await database.query(`SELECT reason, status, pauses_ai FROM conversation_handoffs WHERE user_id = $1 AND conversation_id = $2`, [tenantB, c])).rows;
  assert.equal(h.length, 1, 'one handoff per conversation, not per message');
  assert.equal(h[0].reason, 'unanswered_expired');
  assert.equal(h[0].status, 'open');
  assert.equal(h[0].pauses_ai, false);
});

test('staff answer → handoff answered/resolved + PENDING knowledge candidate; approval makes it retrievable', async () => {
  const K = require('../src/services/handoff/knowledge-candidates');
  const c = await seedConversation(database, tenantA, '966500000444@s.whatsapp.net');
  await H.openHandoff({ database, userId: tenantA, conversationId: c, reason: H.REASONS.KNOWLEDGE_GAP, question: 'هل التوصيل متاح للرياض؟' });
  // Not yet approved → not used by the AI.
  assert.equal((await K.loadApprovedKnowledge({ database, userId: tenantA })).length, 0);

  const rec = await H.recordHumanAnswer({ database, userId: tenantA, conversationId: c, answer: 'نعم نوصل الرياض خلال يومين', by: 'team_group', resolve: true });
  assert.ok(rec.handoffId);
  assert.equal(rec.candidate.proposed, true);
  const pending = await K.listCandidates({ database, userId: tenantA });
  assert.ok(pending.find(p => p.id === rec.candidate.id));
  assert.equal((await K.listCandidates({ database, userId: tenantB })).length, 0, 'tenant B sees none of A\'s candidates');
  assert.equal((await K.loadApprovedKnowledge({ database, userId: tenantA })).length, 0, 'pending is never used');

  // Tenant B cannot approve A's candidate.
  assert.equal((await K.reviewCandidate({ database, userId: tenantB, candidateId: rec.candidate.id, approve: true })).updated, 0);
  const ok = await K.reviewCandidate({ database, userId: tenantA, candidateId: rec.candidate.id, approve: true, answer: 'نعم، التوصيل للرياض خلال يومين عمل' });
  assert.equal(ok.status, 'approved');
  const approved = await K.loadApprovedKnowledge({ database, userId: tenantA });
  assert.equal(approved.length, 1);
  assert.match(approved[0].reply, /خلال يومين عمل/);
  assert.equal((await K.loadApprovedKnowledge({ database, userId: tenantB })).length, 0);

  // The approved pair is retrievable as store knowledge for a paraphrased question.
  const { retrieveRelevantPolicies } = require('../src/services/ai/knowledge-retrieval');
  const r = retrieveRelevantPolicies({ learnedReplies: approved }, 'التوصيل للرياض متاح؟');
  assert.ok(r.matched.length >= 1);
});

test('SLA pass reminds ONLY the owning tenant\'s team, once per window', async () => {
  const { runHandoffSlaPass } = require('../src/workers/handoff-sla-reminder');
  const c = await seedConversation(database, tenantA, '966500000888@s.whatsapp.net');
  await H.openHandoff({ database, userId: tenantA, conversationId: c, sender: '966500000888@s.whatsapp.net', reason: H.REASONS.KNOWLEDGE_GAP, question: 'هل يوجد تقسيط؟' });
  await database.query(`UPDATE conversation_handoffs SET created_at = NOW() - INTERVAL '2 hours' WHERE user_id = $1 AND conversation_id = $2`, [tenantA, c]);
  const sent = [];
  const configs = { [tenantA]: { escalationContacts: [{ name: 'الدعم', phone: '0511111111' }] } };
  const run = () => runHandoffSlaPass({ database, enqueue: async (p, o) => { sent.push({ p, o }); }, loadConfig: async (u) => configs[u] || {}, logger: { error() {} } });
  const r1 = await run();
  const mine = sent.filter(s => s.p.conversationId === c);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].p.userId, tenantA);
  assert.equal(mine[0].p.escalation, true);
  assert.match(mine[0].p.reply, /هل يوجد تقسيط؟/);
  assert.match(mine[0].p.sender, /966511111111/);
  assert.ok(r1.overdue >= 1);
  await run();
  assert.equal(sent.filter(s => s.p.conversationId === c).length, 1, 'not reminded twice inside the SLA window');
});

test('a malformed handoffSlaMinutes in one tenant does not break SLA detection for others', async () => {
  const bad = await seedTenant(database);
  await database.query(`INSERT INTO bot_configs (user_id, config) VALUES ($1, '{"handoffSlaMinutes": "نص ساعة"}'::jsonb)`, [bad]);
  const rows = await H.findOverdueHandoffs({ database });
  assert.ok(Array.isArray(rows));
});
