'use strict';

// Campaign worker × WhatsApp send guard on REAL Postgres (PGlite + production
// migrations). The WhatsApp socket is a fake that records what would be sent.
// Two synthetic tenants. No real WhatsApp traffic.

const path = require('path');
const os = require('os');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
function stub(rel, exports) {
  const resolved = require.resolve(path.join(ROOT, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
let currentDb = null;
stub('src/db/client.js', {
  isConfigured: () => Boolean(currentDb),
  query: (t, p) => currentDb.query(t, p),
  transaction: (fn) => currentDb.transaction(fn),
});
const enqueued = [];
stub('src/queues/campaign-queue.js', {
  CAMPAIGN_QUEUE_NAME: 'campaigns',
  enqueueCampaignRecipient: async (job) => { enqueued.push(job); return { id: `campaign-${job.recipientId}` }; },
  getCampaignQueue: () => ({ getJob: async () => null }),
});
stub('src/services/billing/message-quota.js', {
  checkMessageQuota: async () => ({ canReply: true, remaining: 1000, reason: 'ok' }),
  decrementMessageQuota: async () => ({ success: true }),
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRealDb, seedTenant, seedConversation } = require('./helpers/pg-real');
const W = require('../src/workers/campaign-worker');

let db; let A; let B;
const sent = [];
let msgSeq = 0;
let botState;

function makeBot() {
  return {
    whatsappEngine: 'baileys',
    client: { sendMessage: async (to, content) => { sent.push({ to, content }); msgSeq += 1; return { key: { id: `m${msgSeq}` } }; } },
    sock: { sendPresenceUpdate: async () => {} },
    connection: { get ready() { return botState.connected; }, get status() { return botState.connected ? 'connected' : 'stopped'; } },
    getSendGuard: async () => botState.guard,
  };
}

async function makeCampaign(userId, { text = 'عرض خاص لعملائنا', withImage = false, recipients = [] } = {}) {
  const c = await db.query(
    `INSERT INTO campaigns (user_id, name, status, message_text, approved_at, interval_min_seconds, interval_max_seconds, audience_rules)
     VALUES ($1, 'حملة', 'sending', $2, NOW(), 30, 30, '{"source":"all"}'::jsonb) RETURNING id`,
    [userId, text],
  );
  const campaignId = c.rows[0].id;
  if (withImage) {
    const file = path.join(os.tmpdir(), `guard-test-${Date.now()}.jpg`);
    fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await db.query(
      `INSERT INTO campaign_media (campaign_id, user_id, kind, original_name, mime_type, storage_path, size_bytes, sha256, sort_order)
       VALUES ($1, $2, 'image', 'a.jpg', 'image/jpeg', $3, 4, 'x', 0)`,
      [campaignId, userId, file],
    );
  }
  const ids = [];
  for (const r of recipients) {
    const q = await db.query(
      `INSERT INTO campaign_recipients (campaign_id, user_id, sender, status) VALUES ($1, $2, $3, 'queued') RETURNING id`,
      [campaignId, userId, r],
    );
    ids.push(q.rows[0].id);
  }
  return { campaignId, ids };
}

async function customerWrote(userId, sender, hoursAgo) {
  const conv = await seedConversation(db, userId, sender);
  await db.query(
    `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status, created_at)
     VALUES ($1, $2, $3, 'inbound', 'user', 'مرحبا', 'answered_by_ai', NOW() - ($4 * INTERVAL '1 hour'))`,
    [conv, userId, sender, hoursAgo],
  );
}

const run = (campaignId, recipientId) => W.processCampaignRecipient(
  { data: { campaignId, recipientId }, attemptsMade: 0, opts: { attempts: 3 } },
  { database: db, getUserBot: async () => makeBot() },
);
const status = async (table, id) => (await db.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];

test.before(async () => {
  db = await createRealDb();
  currentDb = db;
  A = await seedTenant(db);
  B = await seedTenant(db);
});
test.after(async () => { await db.close(); });
test.beforeEach(() => { sent.length = 0; enqueued.length = 0; botState = { connected: true, guard: { lock: { isActive: false }, cap: { capping_status: 'NONE', total_quota: 100, used_quota: 0 } } }; });

test('disconnected: campaign PAUSES, the customer stays pending (never burned as failed)', async () => {
  botState.connected = false;
  const { campaignId, ids } = await makeCampaign(A, { recipients: ['966500000001@s.whatsapp.net'] });
  const r = await run(campaignId, ids[0]);
  assert.equal(r.paused, true);
  const c = await status('campaigns', campaignId);
  const rec = await status('campaign_recipients', ids[0]);
  assert.equal(c.status, 'paused');
  assert.equal(c.guard_reason, 'disconnected');
  assert.ok(c.guard_resume_at);
  assert.equal(rec.status, 'pending');
  assert.equal(rec.attempts, 0, 'a guard pause does not consume an attempt');
  assert.equal(c.failed_count, 0);
  assert.equal(sent.length, 0);
});

test('active reach-out lock: nothing is sent, paused until the lock ends', async () => {
  botState.guard = { lock: { isActive: true, timeEnforcementEnds: new Date(Date.now() + 3 * 3600 * 1000), enforcementType: 'RESTRICT_ALL_COMPANIONS' }, cap: null };
  await customerWrote(A, '966500000002@s.whatsapp.net', 1);
  const { campaignId, ids } = await makeCampaign(A, { recipients: ['966500000002@s.whatsapp.net'] });
  await run(campaignId, ids[0]);
  const c = await status('campaigns', campaignId);
  assert.equal(c.guard_reason, 'reachout_lock');
  assert.ok(new Date(c.guard_resume_at) > new Date(Date.now() + 3 * 3600 * 1000));
  assert.equal(sent.length, 0, 'even an active chat is not messaged during a lock');
  assert.match(c.last_error, /قفلاً مؤقتاً/);
});

test('new-chat FIRST_WARNING: cold customer → pause; active-chat customer → still sent', async () => {
  botState.guard = { lock: { isActive: false }, cap: { capping_status: 'FIRST_WARNING', total_quota: 94, used_quota: 70 } };
  await customerWrote(A, '966500000003@s.whatsapp.net', 2);
  const warm = await makeCampaign(A, { recipients: ['966500000003@s.whatsapp.net'] });
  await run(warm.campaignId, warm.ids[0]);
  assert.equal((await status('campaign_recipients', warm.ids[0])).status, 'sent');
  assert.equal((await status('campaign_recipients', warm.ids[0])).send_class, 'warm');

  const cold = await makeCampaign(A, { recipients: ['966500000004@s.whatsapp.net'] });
  await run(cold.campaignId, cold.ids[0]);
  assert.equal((await status('campaigns', cold.campaignId)).guard_reason, 'new_chat_first_warning');
  assert.equal((await status('campaign_recipients', cold.ids[0])).status, 'pending');
});

test('image + text go out as ONE message (caption), not two', async () => {
  const { campaignId, ids } = await makeCampaign(A, { withImage: true, text: 'خصم على العود', recipients: ['966500000005@s.whatsapp.net'] });
  await run(campaignId, ids[0]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content.caption, 'خصم على العود');
  const rec = await status('campaign_recipients', ids[0]);
  assert.equal(rec.status, 'sent');
  assert.equal(rec.text_sent, true);
});

test('cold fallback daily cap applies only when WhatsApp counters are unavailable', async () => {
  botState.guard = { lock: null, cap: null };
  const prev = process.env.CAMPAIGN_COLD_DAILY_FALLBACK;
  // Fill B's cold counter to the default fallback (40) today.
  const filler = await makeCampaign(B, { recipients: [] });
  for (let i = 0; i < 40; i++) {
    await db.query(`INSERT INTO campaign_recipients (campaign_id, user_id, sender, status, sent_at, send_class) VALUES ($1, $2, $3, 'sent', NOW(), 'cold')`,
      [filler.campaignId, B, `9665111${String(i).padStart(5, '0')}@s.whatsapp.net`]);
  }
  const c = await makeCampaign(B, { recipients: ['966522222222@s.whatsapp.net'] });
  await run(c.campaignId, c.ids[0]);
  assert.equal((await status('campaigns', c.campaignId)).guard_reason, 'cold_daily_fallback');
  // Tenant A is unaffected by B's counter.
  const a = await makeCampaign(A, { recipients: ['966500000006@s.whatsapp.net'] });
  await run(a.campaignId, a.ids[0]);
  assert.equal((await status('campaign_recipients', a.ids[0])).status, 'sent');
  if (prev === undefined) delete process.env.CAMPAIGN_COLD_DAILY_FALLBACK; else process.env.CAMPAIGN_COLD_DAILY_FALLBACK = prev;
});

test('recovery auto-resumes a guard-paused campaign when its time comes, and active chats go first', async () => {
  await customerWrote(A, '966500000009@s.whatsapp.net', 3);
  const { campaignId } = await makeCampaign(A, { recipients: [] });
  // cold first in insertion order, warm second
  await db.query(`INSERT INTO campaign_recipients (campaign_id, user_id, sender, status) VALUES ($1, $2, '966500000008@s.whatsapp.net', 'pending')`, [campaignId, A]);
  const w = await db.query(`INSERT INTO campaign_recipients (campaign_id, user_id, sender, status) VALUES ($1, $2, '966500000009@s.whatsapp.net', 'pending') RETURNING id`, [campaignId, A]);
  await db.query(`UPDATE campaigns SET status = 'paused', guard_reason = 'disconnected', guard_resume_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [campaignId]);
  const summary = await W.recoverCampaignDeliveries({ database: db, campaignQueue: { getJob: async () => null } });
  assert.ok(summary.resumed >= 1);
  const c = await status('campaigns', campaignId);
  assert.equal(c.status, 'sending');
  assert.equal(c.guard_reason, null);
  const scheduled = enqueued.find(e => e.campaignId === campaignId);
  assert.equal(scheduled.recipientId, w.rows[0].id, 'the active-chat customer is scheduled first');
});

test('send-time safeguard: a customer who already received THIS campaign is skipped, never re-sent', async () => {
  const sender = '966500000077@s.whatsapp.net';
  const { campaignId, ids } = await makeCampaign(A, { recipients: [sender] });
  const conv = await seedConversation(db, A, sender).catch(async () => (await db.query('SELECT id FROM conversations WHERE user_id = $1 AND sender = $2', [A, sender])).rows[0].id);
  await db.query(
    `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status, raw_payload)
     VALUES ($1, $2, $3, 'outbound', 'assistant', 'عرض', 'sent', jsonb_build_object('campaignId', $4::text))`,
    [conv, A, sender, String(campaignId)],
  );
  const r = await run(campaignId, ids[0]);
  assert.equal(r.reason, 'already_received');
  assert.equal(sent.length, 0);
  assert.equal((await status('campaign_recipients', ids[0])).status, 'skipped');
});
