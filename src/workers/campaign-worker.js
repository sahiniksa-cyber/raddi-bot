'use strict';

const fs = require('fs/promises');
const { Worker } = require('bullmq');

const db = require('../db/client');
const { createRedisConnection } = require('../queues/redis');
const { CAMPAIGN_QUEUE_NAME, enqueueCampaignRecipient } = require('../queues/campaign-queue');
const { checkMessageQuota, decrementMessageQuota } = require('../services/billing/message-quota');
const { buildProductCatalog } = require('../services/products/product-knowledge');
const { normalizeAudienceRules } = require('../services/campaigns/campaign-service');
const { normalizeUploadFilename } = require('../services/campaigns/media-store');
const {
  INTEREST_RE,
  ORDER_CLAIM_RE,
  ORDER_REFERENCE_RE,
  classifyConversationDeterministic,
  mergeSignals,
  upsertSignals,
  validateAiSignals,
} = require('../services/campaigns/smart-segmentation');

const CAMPAIGN_RECOVERY_STALE_MS = Math.max(120000, parseInt(process.env.CAMPAIGN_RECOVERY_STALE_MS || '300000', 10));
const { evaluateSendGuard, REASON_LABELS_AR: GUARD_LABELS_AR } = require('../services/whatsapp/send-guard');

// ── Send guard tunables (2026-12-09). WhatsApp's own counters decide; these are
// only the window that defines an "active chat" and the fallback when the
// counters are unavailable.
const WARM_WINDOW_HOURS = Math.max(1, parseInt(process.env.CAMPAIGN_WARM_WINDOW_HOURS || '72', 10));
const COLD_DAILY_FALLBACK = Math.max(0, parseInt(process.env.CAMPAIGN_COLD_DAILY_FALLBACK || '40', 10));
const DISCONNECT_RECHECK_MS = 15 * 60 * 1000;

function formatRiyadh(date) {
  try {
    return new Intl.DateTimeFormat('ar-SA', { timeZone: 'Asia/Riyadh', dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch (_) { return date.toISOString(); }
}

/**
 * Pause the campaign for a send-guard reason WITHOUT counting the recipient as
 * failed (the old code burned every remaining customer as 'failed' while the
 * number was disconnected — 1,499 customers in production). The recovery loop
 * resumes it automatically at resumeAt; every send re-checks the guard.
 */
async function pauseCampaignForGuard({ database, campaignId, recipientId, reason, resumeAt }) {
  const label = GUARD_LABELS_AR[reason] || reason;
  const message = `guard:${reason} — ${label} — يستأنف تلقائياً بعد: ${formatRiyadh(resumeAt)}`;
  await database.transaction(async (client) => {
    await client.query(
      `UPDATE campaigns SET status = 'paused', guard_reason = $2, guard_resume_at = $3, last_error = $4, updated_at = NOW()
        WHERE id = $1 AND status IN ('approved','scheduled','sending')`,
      [campaignId, reason, resumeAt, message],
    );
    await client.query(
      `UPDATE campaign_recipients SET status = 'pending', attempts = GREATEST(attempts - 1, 0), last_error = $2, updated_at = NOW()
        WHERE id = $1 AND status IN ('sending','queued')`,
      [recipientId, `guard:${reason}`],
    );
  });
  return { paused: true, reason, resumeAt };
}

/** An active chat = the customer wrote to the store within the warm window. */
async function isWarmRecipient(database, userId, sender) {
  if (!sender) return false;
  const r = await database.query(
    `SELECT 1 FROM messages
      WHERE user_id = $1 AND sender = $2 AND direction = 'inbound'
        AND created_at > NOW() - ($3 * INTERVAL '1 hour')
      LIMIT 1`,
    [userId, sender, WARM_WINDOW_HOURS],
  );
  return r.rows.length > 0;
}

async function coldSentToday(database, userId) {
  const r = await database.query(
    `SELECT COUNT(*)::int AS n FROM campaign_recipients
      WHERE user_id = $1 AND status = 'sent' AND send_class = 'cold'
        AND sent_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'`,
    [userId],
  );
  return r.rows[0]?.n || 0;
}

function nextRiyadhMorning(now = new Date()) {
  // 10:00 Asia/Riyadh (UTC+3, no DST) of the next day.
  const riyadh = new Date(now.getTime() + 3 * 3600 * 1000);
  const next = Date.UTC(riyadh.getUTCFullYear(), riyadh.getUTCMonth(), riyadh.getUTCDate() + 1, 7, 0, 0);
  return new Date(next);
}

async function loadPersistedGuard(database, userId) {
  try {
    const r = await database.query('SELECT reachout_lock, new_chat_cap FROM whatsapp_send_guard WHERE user_id = $1', [userId]);
    return r.rows[0] ? { lock: r.rows[0].reachout_lock, cap: r.rows[0].new_chat_cap } : null;
  } catch (_) { return null; }
}

function providerId(result) {
  return String(result?.key?.id || result?.id?._serialized || result?.id || '').trim();
}

function randomDelayMs(campaign) {
  const min = Math.max(30, Number(campaign.interval_min_seconds) || 30);
  const max = Math.max(min, Number(campaign.interval_max_seconds) || min);
  return (min + Math.floor(Math.random() * (max - min + 1))) * 1000;
}

async function scheduleNextRecipient(campaignId, { database = db, delay = 0, campaignQueue } = {}) {
  const selected = await database.transaction(async client => {
    const campaignResult = await client.query(`SELECT * FROM campaigns WHERE id = $1 FOR UPDATE`, [campaignId]);
    const campaign = campaignResult.rows[0];
    if (!campaign || !['approved', 'scheduled', 'sending'].includes(campaign.status)) return null;
    const inFlight = await client.query(
      `SELECT COUNT(*)::int AS count FROM campaign_recipients
       WHERE campaign_id = $1 AND status IN ('queued','sending')`,
      [campaignId],
    );
    if (Number(inFlight.rows[0]?.count || 0) > 0) return null;
    // Active chats first (they do not consume WhatsApp's new-chat quota), then
    // everyone else in their original order.
    const recipientResult = await client.query(
      `SELECT r.id FROM campaign_recipients r
       WHERE r.campaign_id = $1 AND r.status = 'pending'
       ORDER BY EXISTS (
         SELECT 1 FROM messages m
          WHERE m.user_id = r.user_id AND m.sender = r.sender AND m.direction = 'inbound'
            AND m.created_at > NOW() - ($2 * INTERVAL '1 hour')
       ) DESC, r.created_at
       FOR UPDATE OF r SKIP LOCKED LIMIT 1`,
      [campaignId, WARM_WINDOW_HOURS],
    );
    const recipient = recipientResult.rows[0];
    if (!recipient) {
      await client.query(
        `UPDATE campaigns SET status = 'completed', completed_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status IN ('approved','scheduled','sending')`,
        [campaignId],
      );
      return null;
    }
    await client.query(
      `UPDATE campaign_recipients SET status = 'queued', scheduled_at = NOW() + ($2::bigint * INTERVAL '1 millisecond'), updated_at = NOW()
       WHERE id = $1`,
      [recipient.id, Math.max(0, Number(delay) || 0)],
    );
    return recipient.id;
  });
  if (!selected) return null;
  try {
    await enqueueCampaignRecipient({ campaignId, recipientId: selected, delay, campaignQueue });
    return selected;
  } catch (error) {
    await database.query(
      `UPDATE campaign_recipients SET status = 'pending', last_error = $2, updated_at = NOW() WHERE id = $1 AND status = 'queued'`,
      [selected, error.message],
    ).catch(() => {});
    throw error;
  }
}

async function recoverCampaignDeliveries({ database = db, campaignQueue, staleMs = CAMPAIGN_RECOVERY_STALE_MS } = {}) {
  const queue = campaignQueue || require('../queues/campaign-queue').getCampaignQueue();
  const staleAfterMs = Math.max(120000, Number(staleMs) || CAMPAIGN_RECOVERY_STALE_MS);
  const summary = { staleSending: 0, missingJobs: 0, scheduled: 0, resumed: 0 };

  // Auto-resume campaigns the send guard paused, once their resume time came.
  // The worker re-checks WhatsApp's counters before the very next send, so a
  // still-active restriction simply pauses it again — nothing is ever burned.
  const resumed = await database.query(
    `UPDATE campaigns SET status = 'sending', guard_reason = NULL, guard_resume_at = NULL, last_error = NULL, updated_at = NOW()
      WHERE status = 'paused' AND guard_reason IS NOT NULL AND guard_resume_at IS NOT NULL AND guard_resume_at <= NOW()
      RETURNING id`,
  ).catch(() => ({ rows: [] }));
  summary.resumed = resumed.rows.length;

  const stale = await database.query(
    `UPDATE campaign_recipients r SET status = 'pending',
       last_error = 'recovered_stale_sending', updated_at = NOW()
     FROM campaigns c
     WHERE c.id = r.campaign_id
       AND c.status IN ('scheduled','sending')
       AND r.status = 'sending'
       AND r.updated_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')
     RETURNING r.id`,
    [staleAfterMs],
  );
  summary.staleSending = stale.rows.length;

  const queued = await database.query(
    `SELECT r.id, r.campaign_id FROM campaign_recipients r
     JOIN campaigns c ON c.id = r.campaign_id
     WHERE c.status IN ('scheduled','sending') AND r.status = 'queued'
     ORDER BY r.updated_at ASC LIMIT 1000`,
  );
  for (const recipient of queued.rows) {
    const job = await queue.getJob(`campaign-${recipient.id}`).catch(() => null);
    const state = job ? await job.getState().catch(() => null) : null;
    if (job && ['waiting', 'delayed', 'active', 'prioritized', 'waiting-children'].includes(state)) continue;
    if (job) await job.remove().catch(() => {});
    const reset = await database.query(
      `UPDATE campaign_recipients SET status = 'pending', last_error = 'recovered_missing_queue_job', updated_at = NOW()
       WHERE id = $1 AND status = 'queued' RETURNING id`,
      [recipient.id],
    );
    summary.missingJobs += reset.rows.length;
  }

  const activeCampaigns = await database.query(
    `SELECT id, status, scheduled_at FROM campaigns
     WHERE status IN ('scheduled','sending') ORDER BY updated_at ASC LIMIT 1000`,
  );
  for (const campaign of activeCampaigns.rows) {
    const delay = campaign.status === 'scheduled' && campaign.scheduled_at
      ? Math.max(0, new Date(campaign.scheduled_at).getTime() - Date.now())
      : 0;
    const selected = await scheduleNextRecipient(campaign.id, { database, delay, campaignQueue: queue });
    if (selected) summary.scheduled += 1;
  }
  return summary;
}

async function sendMedia(bot, sender, media, caption = '') {
  const buffer = await fs.readFile(media.storage_path);
  const originalName = normalizeUploadFilename(
    media.original_name,
    media.kind === 'document' ? 'document.pdf' : 'media',
  );
  const target = bot.whatsappEngine === 'whatsapp-web'
    ? String(sender).replace(/@s\.whatsapp\.net$/i, '@c.us')
    : sender;
  if (bot.whatsappEngine === 'baileys') {
    const cap = String(caption || '').trim();
    const content = media.kind === 'image'
      ? { image: buffer, mimetype: media.mime_type, ...(cap ? { caption: cap } : {}) }
      : media.kind === 'video'
        ? { video: buffer, mimetype: media.mime_type, ...(cap ? { caption: cap } : {}) }
        : {
            document: buffer,
            mimetype: media.mime_type,
            fileName: originalName,
          };
    return bot.client.sendMessage(target, content);
  }
  const { MessageMedia } = require('whatsapp-web.js');
  const encoded = buffer.toString('base64');
  const payload = new MessageMedia(media.mime_type, encoded, originalName);
  return bot.client.sendMessage(target, payload);
}

async function sendCampaignText(bot, sender, message) {
  const target = bot.whatsappEngine === 'whatsapp-web'
    ? String(sender).replace(/@s\.whatsapp\.net$/i, '@c.us')
    : sender;
  return bot.client.sendMessage(target, message);
}

async function recordOutbound(database, campaign, recipient, providerMessageIds) {
  const existing = await database.query(
    `SELECT 1 FROM messages WHERE user_id = $1 AND raw_payload->>'campaignRecipientId' = $2 LIMIT 1`,
    [campaign.user_id, String(recipient.id)],
  );
  if (existing.rows[0]) return;
  const conversationResult = await database.query(
    `INSERT INTO conversations (user_id, sender, phone_number, metadata, last_message_at)
     VALUES ($1, $2, $3, $4::jsonb, NOW())
     ON CONFLICT (user_id, sender) DO UPDATE SET last_message_at = NOW(), updated_at = NOW()
     RETURNING id`,
    [campaign.user_id, recipient.sender, recipient.normalized_phone || null,
      JSON.stringify(recipient.customer_name ? { name: recipient.customer_name } : {})],
  );
  await database.query(
    `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, provider_message_id, status, raw_payload)
     VALUES ($1,$2,$3,'outbound','assistant',$4,$5,'sent',$6::jsonb)`,
    [conversationResult.rows[0].id, campaign.user_id, recipient.sender,
      campaign.message_text || `[Campaign media: ${providerMessageIds.length}]`,
      providerMessageIds[providerMessageIds.length - 1] || null,
      JSON.stringify({ campaignId: campaign.id, campaignRecipientId: recipient.id, providerMessageIds })],
  );
}

async function processCampaignSegmentation(job, { database = db, getUserBot } = {}) {
  const { userId, conversationId, sender } = job.data || {};
  if (!userId || !conversationId || !sender) return { skipped: true, reason: 'missing_payload' };
  const bot = await getUserBot(userId);
  const config = typeof bot?.resolveConfig === 'function' ? await bot.resolveConfig() : (bot?.config || {});
  bot?.ai?.updateConfig?.(config);
  const products = buildProductCatalog(config);
  if (!products.length) return { skipped: true, reason: 'no_products' };
  const messageResult = await database.query(
    `SELECT id, direction, role, content, created_at FROM messages
     WHERE user_id = $1 AND conversation_id = $2 AND direction = 'inbound'
     ORDER BY created_at ASC LIMIT 200`,
    [userId, conversationId],
  );
  const messages = messageResult.rows;
  const deterministic = classifyConversationDeterministic({ messages, config });
  let aiSignals = [];
  const recentText = messages.slice(-10).map(message => message.content).join('\n');
  const commercialCue = INTEREST_RE.test(recentText) || ORDER_CLAIM_RE.test(recentText) || ORDER_REFERENCE_RE.test(recentText);
  const aiEnabled = process.env.CAMPAIGN_LIVE_AI_ENABLED !== 'false';
  if (aiEnabled && commercialCue && deterministic.length === 0 && typeof bot?.ai?.classifyCampaignCustomer === 'function') {
    const raw = await bot.ai.classifyCampaignCustomer({ messages, products });
    aiSignals = validateAiSignals({ signals: raw, config, messages });
  }
  const signals = mergeSignals(deterministic, aiSignals);
  if (!signals.length) return { updated: 0 };
  const saved = await upsertSignals({ database, userId, conversationId, sender, signals });
  return { updated: saved.length, usedAi: aiSignals.length > 0 };
}

async function recipientMatchesKeywordAudience(database, campaign, recipient, audienceRules) {
  const rules = normalizeAudienceRules(audienceRules);
  if (rules.source !== 'keywords') return false;
  // Raw imported messages are deleted after explicit campaign approval. The
  // materialized delivery address is then the approved audience source.
  if (recipient.source === 'saved_history_number') return Boolean(recipient.sender);
  if (recipient.source === 'keyword_history') {
    const params = [campaign.user_id, recipient.sender, rules.searchTerms];
    const clauses = [
      `user_id = $1`,
      `sender = $2`,
      `direction = 'inbound'`,
      `EXISTS (
         SELECT 1 FROM unnest($3::text[]) AS keyword(term)
         WHERE STRPOS(LOWER(content), LOWER(keyword.term)) > 0
       )`,
    ];
    if (rules.dateFrom) {
      params.push(rules.dateFrom);
      clauses.push(`message_at >= $${params.length}::timestamptz`);
    }
    if (rules.dateTo) {
      params.push(rules.dateTo);
      clauses.push(`message_at < ($${params.length}::date + INTERVAL '1 day')`);
    }
    const result = await database.query(
      `SELECT 1 FROM whatsapp_history_messages WHERE ${clauses.join(' AND ')} LIMIT 1`,
      params,
    );
    return Boolean(result.rows[0]);
  }
  if (!recipient.conversation_id) return false;
  const params = [campaign.user_id, recipient.conversation_id, rules.searchTerms];
  const clauses = [
    `user_id = $1`,
    `conversation_id = $2`,
    `direction = 'inbound'`,
    `EXISTS (
       SELECT 1 FROM unnest($3::text[]) AS keyword(term)
       WHERE STRPOS(LOWER(content), LOWER(keyword.term)) > 0
     )`,
  ];
  if (rules.dateFrom) {
    params.push(rules.dateFrom);
    clauses.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (rules.dateTo) {
    params.push(rules.dateTo);
    clauses.push(`created_at < ($${params.length}::date + INTERVAL '1 day')`);
  }
  const result = await database.query(
    `SELECT 1 FROM messages WHERE ${clauses.join(' AND ')} LIMIT 1`,
    params,
  );
  return Boolean(result.rows[0]);
}

async function processCampaignRecipient(job, { database = db, getUserBot } = {}) {
  const { campaignId, recipientId } = job.data || {};
  const loaded = await database.transaction(async client => {
    const result = await client.query(
      `SELECT r.*, c.status AS campaign_status, c.message_text, c.interval_min_seconds,
              c.interval_max_seconds, c.audience_rules, c.user_id AS campaign_user_id, c.scheduled_at AS campaign_scheduled_at,
              c.approved_at
       FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id
       WHERE r.id = $1 AND r.campaign_id = $2 FOR UPDATE OF r, c`,
      [recipientId, campaignId],
    );
    const row = result.rows[0];
    if (!row || ['sent', 'skipped', 'failed', 'canceled'].includes(row.status)) return null;
    if (!['approved', 'scheduled', 'sending'].includes(row.campaign_status) || !row.approved_at) {
      await client.query(`UPDATE campaign_recipients SET status = 'pending', updated_at = NOW() WHERE id = $1`, [recipientId]);
      return null;
    }
    await client.query(`UPDATE campaign_recipients SET status = 'sending', attempts = attempts + 1, updated_at = NOW() WHERE id = $1`, [recipientId]);
    await client.query(
      `UPDATE campaigns SET status = 'sending', started_at = COALESCE(started_at, NOW()), updated_at = NOW() WHERE id = $1`,
      [campaignId],
    );
    return {
      campaign: {
        id: campaignId,
        user_id: row.campaign_user_id,
        message_text: row.message_text,
        audience_rules: row.audience_rules,
        interval_min_seconds: row.interval_min_seconds,
        interval_max_seconds: row.interval_max_seconds,
      },
      recipient: row,
    };
  });
  if (!loaded) return { skipped: true };

  const { campaign, recipient } = loaded;
  try {
    const audienceRules = campaign.audience_rules && typeof campaign.audience_rules === 'object'
      ? campaign.audience_rules
      : JSON.parse(campaign.audience_rules || '{}');
    if (audienceRules.source === 'smart' && recipient.product_key) {
      // Refresh from the latest messages immediately before delivery. This
      // closes the race where the customer orders seconds before a scheduled
      // campaign send while the debounced background segmentation job is still
      // waiting in the queue.
      await processCampaignSegmentation({
        data: {
          userId: campaign.user_id,
          conversationId: recipient.conversation_id,
          sender: recipient.sender,
        },
      }, { database, getUserBot });
      const currentSignal = await database.query(
        `SELECT state FROM customer_product_signals
         WHERE user_id = $1 AND sender = $2 AND product_key = $3 LIMIT 1`,
        [campaign.user_id, recipient.sender, recipient.product_key],
      );
      const allowedStates = Array.isArray(audienceRules.states) ? audienceRules.states : [];
      if (!currentSignal.rows[0] || (allowedStates.length && !allowedStates.includes(currentSignal.rows[0].state))) {
        await database.transaction(async client => {
          await client.query(
            `UPDATE campaign_recipients SET status = 'skipped', last_error = 'smart_segment_changed', updated_at = NOW() WHERE id = $1`,
            [recipientId],
          );
          await client.query(`UPDATE campaigns SET skipped_count = skipped_count + 1, updated_at = NOW() WHERE id = $1`, [campaignId]);
        });
        await scheduleNextRecipient(campaignId, { database, delay: 0 });
        return { skipped: true, reason: 'smart_segment_changed' };
      }
    }
    if (audienceRules.source === 'keywords') {
      const stillMatches = await recipientMatchesKeywordAudience(database, campaign, recipient, audienceRules);
      if (!stillMatches) {
        await database.transaction(async client => {
          await client.query(
            `UPDATE campaign_recipients SET status = 'skipped', last_error = 'keyword_match_changed', updated_at = NOW() WHERE id = $1`,
            [recipientId],
          );
          await client.query(`UPDATE campaigns SET skipped_count = skipped_count + 1, updated_at = NOW() WHERE id = $1`, [campaignId]);
        });
        await scheduleNextRecipient(campaignId, { database, delay: 0 });
        return { skipped: true, reason: 'keyword_match_changed' };
      }
    }

    const quota = await checkMessageQuota(campaign.user_id, { database });
    if (!quota.canReply) {
      await database.query(`UPDATE campaigns SET status = 'paused', last_error = $2, updated_at = NOW() WHERE id = $1`, [campaignId, `quota:${quota.reason}`]);
      await database.query(`UPDATE campaign_recipients SET status = 'pending', last_error = $2, updated_at = NOW() WHERE id = $1`, [recipientId, `quota:${quota.reason}`]);
      return { paused: true, reason: quota.reason };
    }

    const bot = await getUserBot(campaign.user_id);
    if (!bot?.client || !bot.connection?.ready || bot.connection?.status !== 'connected') {
      // Disconnected ≠ failed: pause and keep every remaining customer.
      return await pauseCampaignForGuard({
        database, campaignId, recipientId, reason: 'disconnected', resumeAt: new Date(Date.now() + DISCONNECT_RECHECK_MS),
      });
    }

    // Defense in depth: never send the same campaign twice to one customer,
    // whatever happened to the recipient list (edits, rebuilds, retries).
    const already = await database.query(
      `SELECT 1 FROM messages
        WHERE user_id = $1 AND direction = 'outbound' AND sender = $2 AND raw_payload->>'campaignId' = $3
        LIMIT 1`,
      [campaign.user_id, recipient.sender, String(campaignId)],
    );
    if (already.rows.length && !recipient.text_sent && !(Number(recipient.media_cursor) > 0)) {
      await database.transaction(async (client) => {
        await client.query(`UPDATE campaign_recipients SET status = 'skipped', last_error = 'already_received', updated_at = NOW() WHERE id = $1`, [recipientId]);
        await client.query(`UPDATE campaigns SET skipped_count = skipped_count + 1, updated_at = NOW() WHERE id = $1`, [campaignId]);
      });
      await scheduleNextRecipient(campaignId, { database, delay: 0 });
      return { skipped: true, reason: 'already_received' };
    }

    // ── WhatsApp send guard: read WhatsApp's OWN lock + new-chat quota. ──
    const warm = await isWarmRecipient(database, campaign.user_id, recipient.sender);
    const live = typeof bot.getSendGuard === 'function' ? await bot.getSendGuard({ maxAgeMs: 5 * 60 * 1000 }).catch(() => null) : null;
    const persisted = (!live || (!live.lock && !live.cap)) ? await loadPersistedGuard(database, campaign.user_id) : null;
    const guard = evaluateSendGuard({ lock: live?.lock || persisted?.lock, cap: live?.cap || persisted?.cap });
    if (!guard.allowWarm || (!warm && !guard.allowCold)) {
      return await pauseCampaignForGuard({ database, campaignId, recipientId, reason: guard.reason, resumeAt: guard.resumeAt });
    }
    if (!warm && guard.coldRemaining == null && COLD_DAILY_FALLBACK > 0
        && await coldSentToday(database, campaign.user_id) >= COLD_DAILY_FALLBACK) {
      return await pauseCampaignForGuard({ database, campaignId, recipientId, reason: 'cold_daily_fallback', resumeAt: nextRiyadhMorning() });
    }

    const mediaResult = await database.query(
      `SELECT * FROM campaign_media WHERE campaign_id = $1 ORDER BY sort_order`,
      [campaignId],
    );
    const ids = Array.isArray(recipient.provider_message_ids) ? [...recipient.provider_message_ids] : [];
    let cursor = Number(recipient.media_cursor) || 0;
    // One message instead of two: a single image/video carries the text as its
    // caption (halves the messages per customer).
    const captionMedia = bot.whatsappEngine === 'baileys'
      && mediaResult.rows.length === 1
      && ['image', 'video'].includes(mediaResult.rows[0].kind)
      && String(campaign.message_text || '').trim().length > 0
      && String(campaign.message_text || '').length <= 1000;
    if (cursor < mediaResult.rows.length && bot.whatsappEngine === 'baileys') {
      try {
        await bot.sock?.sendPresenceUpdate?.('composing', recipient.sender);
        await new Promise(r => setTimeout(r, 2000 + Math.floor(Math.random() * 3000)));
      } catch (_) { /* presence is best-effort */ }
    }
    for (; cursor < mediaResult.rows.length; cursor += 1) {
      const result = await sendMedia(bot, recipient.sender, mediaResult.rows[cursor], captionMedia ? campaign.message_text : '');
      const id = providerId(result);
      if (id) ids.push(id);
      await database.query(
        `UPDATE campaign_recipients SET media_cursor = $2, provider_message_ids = $3::jsonb, updated_at = NOW() WHERE id = $1`,
        [recipientId, cursor + 1, JSON.stringify(ids)],
      );
    }
    if (captionMedia && !recipient.text_sent) {
      await database.query(`UPDATE campaign_recipients SET text_sent = TRUE, updated_at = NOW() WHERE id = $1`, [recipientId]);
      recipient.text_sent = true;
    }
    if (!recipient.text_sent) {
      if (String(campaign.message_text || '').trim()) {
        const result = await sendCampaignText(bot, recipient.sender, campaign.message_text);
        const id = providerId(result);
        if (id) ids.push(id);
      }
      await database.query(
        `UPDATE campaign_recipients SET text_sent = TRUE, provider_message_ids = $2::jsonb, updated_at = NOW() WHERE id = $1`,
        [recipientId, JSON.stringify(ids)],
      );
    }

    if (!recipient.quota_decremented) {
      const decremented = await decrementMessageQuota(campaign.user_id, { database });
      if (!decremented.success) throw new Error('Quota changed before campaign completion');
      await database.query(
        `UPDATE campaign_recipients SET quota_decremented = TRUE, updated_at = NOW() WHERE id = $1`,
        [recipientId],
      );
    }
    await recordOutbound(database, campaign, recipient, ids);
    await database.transaction(async client => {
      await client.query(
        `UPDATE campaign_recipients SET status = 'sent', sent_at = NOW(), last_error = NULL, send_class = $2, updated_at = NOW() WHERE id = $1`,
        [recipientId, warm ? 'warm' : 'cold'],
      );
      await client.query(`UPDATE campaigns SET sent_count = sent_count + 1, updated_at = NOW() WHERE id = $1`, [campaignId]);
    });
    await scheduleNextRecipient(campaignId, { database, delay: randomDelayMs(campaign) });
    return { sent: true };
  } catch (error) {
    const attempts = Number(job.opts?.attempts || 1);
    const finalAttempt = job.attemptsMade + 1 >= attempts;
    await database.query(
      `UPDATE campaign_recipients SET status = $2, last_error = $3, updated_at = NOW() WHERE id = $1`,
      [recipientId, finalAttempt ? 'failed' : 'queued', String(error.message || error).slice(0, 1000)],
    );
    if (!finalAttempt) throw error;
    await database.query(`UPDATE campaigns SET failed_count = failed_count + 1, last_error = $2, updated_at = NOW() WHERE id = $1`, [campaignId, String(error.message || error).slice(0, 1000)]);
    await scheduleNextRecipient(campaignId, { database, delay: randomDelayMs(campaign) });
    return { failed: true, error: error.message };
  }
}

function createCampaignWorker({ getUserBot, database = db } = {}) {
  if (typeof getUserBot !== 'function') throw new Error('getUserBot is required');
  const worker = new Worker(
    CAMPAIGN_QUEUE_NAME,
    job => job.name === 'refresh-campaign-segmentation'
      ? processCampaignSegmentation(job, { database, getUserBot })
      : processCampaignRecipient(job, { database, getUserBot }),
    { connection: createRedisConnection(), concurrency: 1, lockDuration: 120000 },
  );
  worker.on('completed', job => {
    console.log(`${new Date().toISOString()} [campaign-worker] completed ${job?.id || 'unknown'}`);
  });
  worker.on('failed', (job, error) => {
    console.error(`${new Date().toISOString()} [campaign-worker] failed ${job?.id || 'unknown'}: ${error.message}`);
  });
  worker.on('error', error => {
    console.error(`${new Date().toISOString()} [campaign-worker] error: ${error.message}`);
  });
  return worker;
}

module.exports = {
  createCampaignWorker,
  processCampaignSegmentation,
  processCampaignRecipient,
  recoverCampaignDeliveries,
  recipientMatchesKeywordAudience,
  randomDelayMs,
  sendMedia,
  sendCampaignText,
  scheduleNextRecipient,
};
