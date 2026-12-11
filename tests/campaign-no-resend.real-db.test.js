'use strict';

// Production incident 2026-12-11: a campaign paused after 109 sends was
// edited → the recipient list was rebuilt from scratch and the 109 customers
// who already received it were queued again. This reproduces the exact flow
// on REAL Postgres (PGlite + production migrations): send part → pause →
// resume → edit (save) → prepare approval → approve. Two tenants.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRealDb, seedTenant, seedConversation } = require('./helpers/pg-real');
const { createCampaignService } = require('../src/services/campaigns/campaign-service');

let db; let A; let B; let svc;
const senders = ['966500000101', '966500000102', '966500000103', '966500000104'].map(p => `${p}@s.whatsapp.net`);

async function customerWrote(userId, sender) {
  const conv = await seedConversation(db, userId, sender);
  await db.query(
    `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status)
     VALUES ($1, $2, $3, 'inbound', 'user', 'مرحبا', 'answered_by_ai')`,
    [conv, userId, sender],
  );
  return conv;
}

async function markSent(campaignId, userId, sender) {
  const r = await db.query(`SELECT id, conversation_id FROM campaign_recipients WHERE campaign_id = $1 AND sender = $2`, [campaignId, sender]);
  await db.query(`UPDATE campaign_recipients SET status = 'sent', sent_at = NOW(), text_sent = TRUE WHERE id = $1`, [r.rows[0].id]);
  await db.query(
    `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status, raw_payload)
     VALUES ($1, $2, $3, 'outbound', 'assistant', 'عرض', 'sent', jsonb_build_object('campaignId', $4::text, 'campaignRecipientId', $5::text))`,
    [r.rows[0].conversation_id, userId, sender, String(campaignId), String(r.rows[0].id)],
  );
}

test.before(async () => {
  db = await createRealDb();
  A = await seedTenant(db);
  B = await seedTenant(db);
  for (const s of senders) { await customerWrote(A, s); await customerWrote(B, s); }
  svc = createCampaignService({ database: db, getUserBot: async () => null });
});
test.after(async () => { await db.close(); });

test('edit + re-prepare after a partial send never re-queues customers who already received it', async () => {
  const c = await svc.create(A, { name: 'عرض', messageText: 'خصم خاص', audienceRules: { source: 'all' } });
  const prep1 = await svc.prepareApproval(A, c.id);
  assert.equal(prep1.approval.newRecipients, 4);
  await svc.approve(A, c.id, prep1.approval);
  // Two customers received it, then the campaign was paused/resumed.
  await markSent(c.id, A, senders[0]);
  await markSent(c.id, A, senders[1]);
  await db.query(`UPDATE campaigns SET status = 'paused' WHERE id = $1`, [c.id]);
  await svc.setStatus(A, c.id, 'resume'); // → approved (editable)

  // The page saves before preparing — this used to wipe the list.
  await svc.update(A, c.id, { name: 'عرض', messageText: 'خصم خاص' });
  const kept = await db.query(`SELECT status, count(*)::int n FROM campaign_recipients WHERE campaign_id = $1 GROUP BY 1`, [c.id]);
  assert.deepEqual(kept.rows, [{ status: 'sent', n: 2 }], 'the 2 sent rows survive the edit');

  const prep2 = await svc.prepareApproval(A, c.id);
  assert.equal(prep2.approval.newRecipients, 2, 'only the 2 who never received it');
  assert.equal(prep2.approval.alreadyReceived, 2);
  const pending = await db.query(`SELECT sender FROM campaign_recipients WHERE campaign_id = $1 AND status = 'pending' ORDER BY sender`, [c.id]);
  assert.deepEqual(pending.rows.map(r => r.sender), [senders[2], senders[3]]);
  await svc.approve(A, c.id, prep2.approval); // the snapshot/count check still holds
  assert.equal((await db.query(`SELECT status FROM campaigns WHERE id = $1`, [c.id])).rows[0].status, 'approved');
});

test('a list that was ALREADY wiped (before this fix) is still protected via the sent-message log', async () => {
  const c = await svc.create(A, { name: 'قديمة', messageText: 'x', audienceRules: { source: 'all' } });
  const p = await svc.prepareApproval(A, c.id);
  await svc.approve(A, c.id, p.approval);
  await markSent(c.id, A, senders[0]);
  // Simulate the old destructive wipe: every recipient row deleted.
  await db.query(`DELETE FROM campaign_recipients WHERE campaign_id = $1`, [c.id]);
  await db.query(`UPDATE campaigns SET status = 'draft' WHERE id = $1`, [c.id]);
  const p2 = await svc.prepareApproval(A, c.id);
  assert.equal(p2.approval.newRecipients, 3);
  const has = await db.query(`SELECT 1 FROM campaign_recipients WHERE campaign_id = $1 AND sender = $2 AND status = 'pending'`, [c.id, senders[0]]);
  assert.equal(has.rows.length, 0);
});

test('everyone already received it → a clear refusal instead of an empty send', async () => {
  const c = await svc.create(A, { name: 'كاملة', messageText: 'x', audienceRules: { source: 'all' } });
  const p = await svc.prepareApproval(A, c.id);
  await svc.approve(A, c.id, p.approval);
  for (const s of senders) await markSent(c.id, A, s);
  await db.query(`UPDATE campaigns SET status = 'draft' WHERE id = $1`, [c.id]);
  await assert.rejects(() => svc.prepareApproval(A, c.id), /استلموا هذه الحملة مسبقاً/);
});

test('tenant isolation: tenant A\'s sends never exclude tenant B\'s customers', async () => {
  const c = await svc.create(B, { name: 'ب', messageText: 'x', audienceRules: { source: 'all' } });
  const p = await svc.prepareApproval(B, c.id);
  assert.equal(p.approval.newRecipients, 4);
  assert.equal(p.approval.alreadyReceived, 0);
});
