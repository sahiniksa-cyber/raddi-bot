'use strict';

// "All customers" campaign audience = everyone who ever chatted with THIS
// store on WhatsApp: live conversations + old customers from the QR-imported
// history (which survives the purge of raw imported rows), deduplicated, and
// never the store's own number or a do-not-reply entry. Real Postgres (PGlite +
// production migrations), two tenants with different data. No WhatsApp sends.

const test = require('node:test');
const assert = require('node:assert/strict');
const { proto } = require('@whiskeysockets/baileys');

const { createRealDb, seedTenant } = require('./helpers/pg-real');
const {
  createCampaignService,
  dedupeAudienceRows,
  resolveAudience,
} = require('../src/services/campaigns/campaign-service');
const { WhatsAppHistoryImportService } = require('../src/services/whatsapp/history-import.service');

const FULL = proto.HistorySync.HistorySyncType.FULL;
const ts = iso => Math.floor(new Date(iso).getTime() / 1000);

async function liveConversation(database, userId, sender, phone, lastAt = '2026-12-01T10:00:00Z') {
  await database.query(
    `INSERT INTO conversations (user_id, sender, phone_number, last_message_at) VALUES ($1, $2, $3, $4)`,
    [userId, sender, phone, lastAt],
  );
}

async function setStore(database, userId, { ownPhone = null, doNotReply = [] } = {}) {
  await database.query(
    `INSERT INTO bot_configs (user_id, config) VALUES ($1, $2::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET config = EXCLUDED.config`,
    [userId, JSON.stringify({ doNotReplyList: doNotReply })],
  );
  if (ownPhone) {
    await database.query(`INSERT INTO whatsapp_sessions (user_id, phone) VALUES ($1, $2)`, [userId, ownPhone]);
  }
}

async function importHistory(database, userId, event) {
  const service = new WhatsAppHistoryImportService({ database, userId, logger: { warn() {} } });
  const started = await service.beginImport();
  await service.ingestHistorySet(started.id, { syncType: FULL, progress: 100, ...event });
  return service.finishImport(started.id);
}

const textMsg = (remoteJid, text, at, extra = {}) => ({
  key: { remoteJid, fromMe: false, id: `m-${remoteJid}-${at}`, ...extra },
  message: { conversation: text },
  messageTimestamp: ts(at),
});
const mediaMsg = (remoteJid, at) => ({
  key: { remoteJid, fromMe: false, id: `img-${remoteJid}-${at}` },
  message: { imageMessage: {} },
  messageTimestamp: ts(at),
});

async function seedStoreA(database) {
  const userId = await seedTenant(database, { email: 'store-a@example.test' });
  await setStore(database, userId, {
    ownPhone: '966511111111',
    doNotReply: [{ number: '0533333333', name: 'مورد' }],
  });
  // Live customers (wrote after the bot was connected).
  await liveConversation(database, userId, '966500000001@s.whatsapp.net', '966500000001');
  await liveConversation(database, userId, '70001@lid', null);
  await liveConversation(database, userId, '120363000000@g.us', null);
  await liveConversation(database, userId, '120363999@newsletter', null);
  // Old customers, only visible through the QR-linked WhatsApp history.
  const finished = await importHistory(database, userId, {
    chats: [
      { id: '966500000001@s.whatsapp.net' },           // also live → one recipient
      { id: '70001@lid' },                              // also live (same LID) → one recipient
      { id: '966500000002@s.whatsapp.net', name: 'عميل قديم' },
      { id: '966500000003@s.whatsapp.net' },           // media-only old customer
      { id: '80002@lid', phoneNumber: '966500000004@s.whatsapp.net' },
      { id: '966511111111@s.whatsapp.net' },           // the store's own "message yourself" chat
      { id: '966533333333@s.whatsapp.net' },           // on the do-not-reply list
      { id: '120363111111@g.us' },                      // group
    ],
    messages: [
      textMsg('966500000001@s.whatsapp.net', 'كم السعر', '2025-03-01T10:00:00Z'),
      textMsg('70001@lid', 'متوفر؟', '2025-03-02T10:00:00Z'),
      textMsg('966500000002@s.whatsapp.net', 'ابي اطلب عدسات', '2025-04-01T10:00:00Z'),
      mediaMsg('966500000003@s.whatsapp.net', '2025-05-01T10:00:00Z'),
      textMsg('80002@lid', 'شكرا', '2025-06-01T10:00:00Z'),
      textMsg('966511111111@s.whatsapp.net', 'ملاحظة لنفسي', '2025-06-02T10:00:00Z'),
      textMsg('966533333333@s.whatsapp.net', 'فاتورة التوريد', '2025-06-03T10:00:00Z'),
      textMsg('120363111111@g.us', 'رسالة قروب', '2025-06-04T10:00:00Z'),
    ],
  });
  // Excel contact sharing a phone with the LID customer above.
  await database.query(
    `INSERT INTO campaign_contacts (user_id, sender, normalized_phone, name, source)
     VALUES ($1, '966500000004@s.whatsapp.net', '966500000004', 'من الإكسل', 'import')`,
    [userId],
  );
  return { userId, finished };
}

async function seedStoreB(database) {
  const userId = await seedTenant(database, { email: 'store-b@example.test' });
  await setStore(database, userId, { ownPhone: '966522222222' });
  await liveConversation(database, userId, '966560000001@s.whatsapp.net', '966560000001');
  // Store B's history was compacted BEFORE the durable roster existed: only the
  // keyword index remains (this is the real production shape today).
  await database.query(
    `INSERT INTO whatsapp_history_search_index
       (user_id, sender, bucket_date, normalized_phone, search_document, message_count, last_message_at)
     VALUES ($1, '90001@lid', '2025-01-10', NULL, 'مرحبا', 1, '2025-01-10T09:00:00Z'),
            ($1, '90001@lid', '2025-02-10', NULL, 'كم', 1, '2025-02-10T09:00:00Z'),
            ($1, '966560000002@s.whatsapp.net', '2025-02-11', '966560000002', 'سلام', 1, '2025-02-11T09:00:00Z')`,
    [userId],
  );
  return { userId };
}

test('all customers = live + old WhatsApp history, deduplicated, per store, with exclusions', async () => {
  const database = await createRealDb();
  try {
    const a = await seedStoreA(database);
    const b = await seedStoreB(database);

    // The finished import purged the raw rows but kept identities in the roster.
    assert.equal(a.finished.status, 'completed');
    const raw = await database.query(`SELECT COUNT(*)::int AS n FROM whatsapp_history_conversations WHERE user_id = $1`, [a.userId]);
    assert.equal(raw.rows[0].n, 0, 'raw imported chats are purged after the import finishes');
    const roster = await database.query(`SELECT sender FROM whatsapp_history_contacts WHERE user_id = $1 ORDER BY sender`, [a.userId]);
    assert.ok(roster.rows.some(row => row.sender === '966500000003@s.whatsapp.net'), 'media-only old customer is remembered');
    assert.ok(!roster.rows.some(row => row.sender.endsWith('@g.us')), 'groups are never stored as customers');

    const stats = {};
    const audienceA = await resolveAudience(database, a.userId, { source: 'all' }, { stats });
    const sendersA = audienceA.map(row => row.sender).sort();
    assert.deepEqual(sendersA, [
      '70001@lid',
      '80002@lid',
      '966500000001@s.whatsapp.net',
      '966500000002@s.whatsapp.net',
      '966500000003@s.whatsapp.net',
    ]);
    assert.equal(stats.excludedOwnNumber, 1);
    assert.equal(stats.excludedDoNotReply, 1);
    // The LID customer and the Excel phone are one person → one recipient.
    const lid = audienceA.find(row => row.sender === '80002@lid');
    assert.equal(lid.normalized_phone, '966500000004');

    const audienceB = await resolveAudience(database, b.userId, { source: 'all' });
    assert.deepEqual(audienceB.map(row => row.sender).sort(), [
      '90001@lid',
      '966560000001@s.whatsapp.net',
      '966560000002@s.whatsapp.net',
    ]);
    // Strict tenant isolation in both directions.
    assert.ok(!audienceA.some(row => audienceB.some(other => other.sender === row.sender)));

    const service = createCampaignService({ database });
    const preview = await service.previewAudience(a.userId, { source: 'all' });
    assert.equal(preview.count, 5);
    assert.deepEqual(preview.breakdown, { live: 2, history: 3, contacts: 0 });
    assert.deepEqual(preview.excluded, { doNotReply: 1, ownNumber: 1 });
    const previewB = await service.previewAudience(b.userId, { source: 'all' });
    assert.deepEqual(previewB.breakdown, { live: 1, history: 2, contacts: 0 });

    const statusA = await service.historyImportStatus(a.userId);
    // Saved old 1:1 chats (before audience exclusions such as the own number).
    assert.equal(statusA.old_customers_total, 7);
  } finally {
    await database.close();
  }
});

test('approving a campaign materializes old customers as recipients', async () => {
  const database = await createRealDb();
  try {
    const a = await seedStoreA(database);
    const service = createCampaignService({ database });
    const campaign = await service.create(a.userId, { name: 'عرض', messageText: 'خصم', audienceRules: { source: 'all' } });
    const prepared = await service.prepareApproval(a.userId, campaign.id);
    assert.equal(prepared.approval.audienceCount, 5);
    const recipients = await database.query(
      `SELECT sender FROM campaign_recipients WHERE campaign_id = $1 ORDER BY sender`,
      [campaign.id],
    );
    assert.ok(recipients.rows.some(row => row.sender === '966500000002@s.whatsapp.net'));
    assert.ok(!recipients.rows.some(row => row.sender === '966511111111@s.whatsapp.net'));
  } finally {
    await database.close();
  }
});

test('refreshing the import (new import) keeps previously found old customers', async () => {
  const database = await createRealDb();
  try {
    const a = await seedStoreA(database);
    // A second import that WhatsApp answers with a different (smaller) set.
    await importHistory(database, a.userId, {
      chats: [{ id: '966500000777@s.whatsapp.net' }],
      messages: [textMsg('966500000777@s.whatsapp.net', 'مرحبا', '2026-11-01T10:00:00Z')],
    });
    const audience = await resolveAudience(database, a.userId, { source: 'all' });
    const senders = audience.map(row => row.sender);
    assert.ok(senders.includes('966500000777@s.whatsapp.net'), 'newly imported customer');
    assert.ok(senders.includes('966500000003@s.whatsapp.net'), 'old customer from the first import kept');
    assert.equal(audience.length, 6);
  } finally {
    await database.close();
  }
});

test('period audience filters old customers by their last message date', async () => {
  const database = await createRealDb();
  try {
    const a = await seedStoreA(database);
    const audience = await resolveAudience(database, a.userId, {
      source: 'conversations',
      dateFrom: '2025-04-01',
      dateTo: '2025-05-31',
    });
    assert.deepEqual(audience.map(row => row.sender).sort(), [
      '966500000002@s.whatsapp.net',
      '966500000003@s.whatsapp.net',
    ]);
  } finally {
    await database.close();
  }
});

test('manual numbers are not filtered by the do-not-reply list (explicit merchant choice)', async () => {
  const database = await createRealDb();
  try {
    const a = await seedStoreA(database);
    const audience = await resolveAudience(database, a.userId, { source: 'contacts', numbers: ['0533333333'] });
    assert.deepEqual(audience.map(row => row.normalized_phone), ['966533333333']);
  } finally {
    await database.close();
  }
});

test('dedupe merges a row that links two previously separate identifiers', () => {
  const rows = [
    { sender: '1@lid', normalized_phone: null, source: 'conversation' },
    { sender: '966500000009@s.whatsapp.net', normalized_phone: '966500000009', source: 'import' },
    { sender: '1@lid', normalized_phone: '966500000009', source: 'history_conversation' },
    { sender: 'x@newsletter', normalized_phone: null, source: 'conversation' },
  ];
  const result = dedupeAudienceRows(rows);
  assert.equal(result.length, 1);
  assert.equal(result[0].sender, '1@lid');
  assert.equal(result[0].normalized_phone, '966500000009');
});
