'use strict';

// Install libsignal log throttle FIRST, before any require that might transitively
// load Baileys/libsignal. Without this each Bad MAC error prints a 5-line stack
// to stderr, flooding Railway's log rate-limit. Explicit install() — no
// self-install at require time.
require('../runtime/libsignal-log-throttle').install();
require('dotenv').config({ quiet: true });

const crypto = require('crypto');
const { Worker } = require('bullmq');

const db = require('../db/client');
const { createRedisConnection } = require('../queues/redis');
const { QUEUE_NAMES, enqueueOutgoingWhatsapp, enqueueAiReply, resolveDebounceMs } = require('../queues/message-queue');
const { buildEscalationJobKey } = require('../queues/outgoing-job-key');
const AIClient = require('../../lib/ai-client');
const { DEFAULT_CONFIG, MODEL_PRICES } = require('../../lib/constants');
const { buildHistoryForReply } = require('./ai-history');
const { prepareEscalation, extractEscalationRequest } = require('./escalation-routing');
const {
  REASONS: HANDOFF_REASONS,
  openHandoff,
  isConversationAiDisabled,
  buildConversationDigest,
} = require('../services/handoff/handoff-service');
const { loadApprovedKnowledge } = require('../services/handoff/knowledge-candidates');
const { isShadowMode, recordShadowDraft } = require('../services/shadow/shadow-mode');
const {
  detectOrderIntent,
  extractOrderRef,
  lookupOrder,
  buildOrderPromptBlock,
} = require('../services/commerce/order-lookup');
const { applyDeterministicEscalation } = require('../services/instruction-routing/escalation-rules');
const { deriveEscalationRulesFromInstructions, reconcileSupportReply, buildNeutralAck } = require('../services/ai/support-contract');
const { computeSlaBreach } = require('../services/instruction-routing/sla-breach');
const { resolveTrustedEventTimestamp } = require('../services/ai/trusted-event-time');
const { findDuplicateRecentReply, similarity: replySimilarity } = require('./reply-deduplication');
const { getProfile: getCustomerProfile, extractAsync: extractCustomerProfileAsync } = require('./profile-extractor');
const { resolveReplyDelayMs } = require('./reply-delay');
const { findAutoReply, collectInstantReplies, combineCannedAndAi } = require('../services/bot/platform-features');
const { resolveConfigForAI } = require('../services/bot/runtime-bot');
const { loadActiveLearnedReplies } = require('../services/learning/owner-reply-learner');
const { checkMessageQuota } = require('../services/billing/message-quota');
const { getPlatformSetting } = require('../services/platform/platform-settings');
const { installProcessSafetyNet } = require('../runtime/process-safety');
const { customerRequestedEscalation, detectEscalationIntent } = require('../services/ai/reply-validator');
const { compactQualityGateAudit } = require('../services/ai/reply-quality-gate');
const {
  loadConversationState,
  saveConversationState,
  extractConversationState,
} = require('../services/ai/conversation-state.service');
const { isSemanticDuplicate, detectResolvedReopen, buildStateTrace } = require('../services/ai/conversation-state');
const { isAutoReplyEnabled } = require('../services/bot/auto-reply-control');
const { buildCustomerUpdateText } = require('../services/escalation/escalation-bridge');
const { isOriginalMessageStale } = require('../../lib/message-staleness');
const {
  OpenAIMediaAnalyzer,
  buildMediaAnalysisText,
} = require('../services/ai/openai-media-analysis');

const WORKER_NAME = 'ai-worker';
const CONCURRENCY = parseInt(process.env.AI_WORKER_CONCURRENCY || '4', 10);
const RATE_LIMIT_MAX = parseInt(process.env.AI_WORKER_RATE_LIMIT_MAX || '15', 10);
const RATE_LIMIT_DURATION_MS = parseInt(process.env.AI_WORKER_RATE_LIMIT_DURATION_MS || '60000', 10);
const DB_READY_TIMEOUT_MS = parseInt(process.env.AI_WORKER_DB_READY_TIMEOUT_MS || '120000', 10);
const DB_READY_INTERVAL_MS = parseInt(process.env.AI_WORKER_DB_READY_INTERVAL_MS || '2000', 10);
// Must outlive the worst-case ai-client retry chain (30s timeout × 3 attempts
// + 429 backoff waits ≈ 150s). message-queue.js derives its stale-active
// cleanup threshold from the same env var (×2) — keep the defaults in sync.
const LOCK_DURATION_MS = parseInt(process.env.AI_WORKER_LOCK_DURATION_MS || '180000', 10);

function createLogger(jobId) {
  const prefix = `[${WORKER_NAME}:${jobId || 'manual'}]`;
  const write = (level, stage, message, meta) => {
    const payload = meta ? ` ${JSON.stringify(meta)}` : '';
    const line = `${new Date().toISOString()} ${prefix} [${level}] [${stage}] ${message}${payload}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };

  return {
    info: (stage, message, meta) => write('info', stage, message, meta),
    warn: (stage, message, meta) => write('warn', stage, message, meta),
    error: (stage, message, meta) => write('error', stage, message, meta),
  };
}

async function updateJobStatus(queueName, jobKey, fields) {
  if (!db.isConfigured() || !jobKey) return;

  const assignments = [];
  const values = [queueName, jobKey];
  let i = values.length;

  for (const [key, value] of Object.entries(fields)) {
    i++;
    assignments.push(`${key} = $${i}`);
    values.push(value);
  }

  if (assignments.length === 0) return;

  await db.query(
    `UPDATE jobs
     SET ${assignments.join(', ')}, updated_at = NOW()
     WHERE queue_name = $1 AND job_key = $2`,
    values,
  );
}

function computeCostUsd(model, inputTokens, outputTokens) {
  const prices = MODEL_PRICES[model] || MODEL_PRICES[model.replace(/^(openai|anthropic|google)\//, '')] || { in: 0.5, out: 1.5 };
  return ((inputTokens * prices.in) + (outputTokens * prices.out)) / 1_000_000;
}

async function recordAiUsage({ userId, model, inputTokens, outputTokens }) {
  if (!db.isConfigured() || !userId) return;
  const costUsd = computeCostUsd(model, inputTokens, outputTokens);
  await db.query(
    `INSERT INTO ai_usage (user_id, model, input_tokens, output_tokens, cost_usd)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, model, inputTokens || 0, outputTokens || 0, costUsd],
  );
}

async function loadConfig(userId) {
  const result = await db.query(
    'SELECT config FROM bot_configs WHERE user_id = $1',
    [userId],
  );
  return { ...DEFAULT_CONFIG, ...(result.rows[0]?.config || {}) };
}

async function resolveConversation({ userId, conversationId, sender }) {
  if (conversationId) {
    const result = await db.query(
      `SELECT id, sender, phone_number
         FROM conversations
        WHERE id = $1
          AND user_id = $2
          AND channel_id = 'whatsapp'
          AND ($3::text IS NULL OR sender = $3)`,
      [conversationId, userId, sender || null],
    );
    if (result.rows[0]) return result.rows[0];
    return null;
  }

  if (!sender) return null;

  const result = await db.query(
    `INSERT INTO conversations (user_id, channel_id, sender)
     VALUES ($1, 'whatsapp', $2)
     ON CONFLICT (user_id, sender) DO UPDATE SET last_message_at = NOW()
     RETURNING id, sender`,
    [userId, sender],
  );
  return result.rows[0] || null;
}

/**
 * Returns true when the conversation has an active escalation mute window
 * (`escalated_until > NOW()`). When muted, the AI worker must skip generation
 * and outbound send entirely so the human operator can take over.
 */
async function isConversationEscalationMuted({ database = db, userId, conversationId }) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return false;
  // Manual per-conversation switch (dashboard) wins even if a bulk "resume all"
  // cleared escalated_until. Own try/catch inside → fail-open pre-migration.
  if (await isConversationAiDisabled({ database, userId, conversationId })) return true;
  try {
    const result = await database.query(
      `SELECT escalated_until
         FROM conversations
        WHERE id = $1
          AND user_id = $2
          AND escalated_until IS NOT NULL
          AND escalated_until > NOW()
        LIMIT 1`,
      [conversationId, userId],
    );
    return result.rows.length > 0;
  } catch (_err) {
    // The escalated_until column is added by a migration; if it hasn't run yet
    // the query throws. Fail-open so we don't break message processing.
    return false;
  }
}

/**
 * Counts escalations recorded for this conversation in the last 24 hours and
 * returns the timestamp of the most recent one. Used to enforce a per-
 * conversation escalation cap and a minimum gap between escalations.
 */
async function getConversationEscalationStats({ database = db, userId, conversationId }) {
  if (!userId || !conversationId || !database?.isConfigured?.()) {
    return { count24h: 0, lastSentAt: null };
  }
  const result = await database.query(
    `SELECT COUNT(*)::int AS n, MAX(sent_at) AS last_sent_at
       FROM escalation_log
      WHERE conversation_id = $1
        AND user_id = $2
        AND sent_at > NOW() - INTERVAL '24 hours'`,
    [conversationId, userId],
  );
  const row = result.rows[0] || {};
  return {
    count24h: Number(row.n) || 0,
    lastSentAt: row.last_sent_at ? new Date(row.last_sent_at) : null,
  };
}

/**
 * Forward the REAL escalation to the team and report whether it was actually
 * enqueued/persisted (Blocker 1 — the customer acknowledgement may claim a
 * handoff ONLY when this returns delivered:true, and the caller runs this BEFORE
 * enqueuing the customer reply so the ORDER is "team escalation → then customer
 * ack"). The escBaseKey is stable across job retries (conversationId + inbound
 * sequence) so a retry cannot double-escalate. A genuine enqueue failure THROWS
 * so the whole job retries safely (nothing customer-facing has been enqueued yet).
 */
async function forwardTeamEscalation({ escalation, config, conversation, userId, text, escBaseKey, logger }) {
  if (!escalation || !escalation.ownerMessage) return { delivered: false };
  const om = escalation.ownerMessage;
  const contactTarget = om.contactTarget || om.sender;

  const cooldown = await db.query(
    `SELECT 1 FROM escalation_log
     WHERE user_id = $1 AND conversation_id = $2 AND contact_target = $3 AND sent_at > NOW() - INTERVAL '30 minutes'
     LIMIT 1`,
    [userId, conversation.id, contactTarget],
  );
  const escStats = await getConversationEscalationStats({ database: db, userId, conversationId: conversation.id });
  const tenMinAgo = Date.now() - 10 * 60 * 1000;
  const lastSentMs = escStats.lastSentAt ? escStats.lastSentAt.getTime() : 0;
  const maxEsc = parseInt(config.maxEscalationsPerConversation, 10);
  const effectiveMaxEsc = Number.isFinite(maxEsc) ? maxEsc : 5;
  const overCap = effectiveMaxEsc > 0 && escStats.count24h >= effectiveMaxEsc;
  let tooSoon = escStats.count24h >= 1 && lastSentMs > tenMinAgo;

  const explicitRequest = customerRequestedEscalation(text);
  if (explicitRequest && !overCap) {
    cooldown.rowCount = 0;
    tooSoon = false;
    logger.info('escalation', 'explicit customer request — bypassing cooldown/min-gap');
  }

  if (cooldown.rowCount > 0 || tooSoon || overCap) {
    // Anti-noise suppression is never silent: a lighter "🔁 تحديث" still reaches
    // the SAME team target, so the customer's request IS on record → delivered.
    logger.warn('escalation', 'suppressed full escalation — forwarding a customer UPDATE instead', {
      conversationId: conversation.id,
      reason: cooldown.rowCount > 0 ? 'cooldown_30m' : (overCap ? 'cap_24h_reached' : 'min_gap_10m'),
      count24h: escStats.count24h,
    });
    await enqueueOutgoingWhatsapp({
      userId, tenantId: userId, channelId: 'whatsapp', customerId: conversation.sender,
      conversationId: conversation.id, sender: om.sender,
      reply: buildCustomerUpdateText({ customerSender: conversation.sender, text }),
      escalation: true, customerSender: conversation.sender, customerPhoneNumber: conversation.phone_number,
    }, { jobKey: `esc-update-${escBaseKey}`, delay: 0 });
    return { delivered: true, suppressed: true };
  }

  // Full escalation. The enqueue is the load-bearing step — if it throws we let
  // it propagate (caller retries the job). The escalation_log INSERT and the
  // optional pause are best-effort AFTER a successful enqueue (the team already
  // has it), so their failure must not un-claim a truthful acknowledgement.
  await enqueueOutgoingWhatsapp({
    userId, tenantId: userId, channelId: 'whatsapp', customerId: conversation.sender,
    conversationId: conversation.id, sender: om.sender, reply: om.reply,
    escalation: true, escalationSummary: om.summary,
    customerSender: conversation.sender, customerPhoneNumber: conversation.phone_number,
  }, { jobKey: buildEscalationJobKey(escBaseKey) });

  try {
    await db.query(
      `INSERT INTO escalation_log (user_id, conversation_id, contact_target) VALUES ($1, $2, $3)`,
      [userId, conversation.id, contactTarget],
    );
  } catch (logErr) {
    logger.warn('escalation', `escalation_log insert failed (team already notified): ${logErr.message}`);
  }

  if (config.escalationPausesBot === true) {
    const pm = parseInt(config.escalationPauseMinutes, 10);
    const pauseMin = Number.isFinite(pm) && pm > 0 ? pm : 5;
    try {
      await db.query(
        `UPDATE conversations SET escalated_until = NOW() + ($2 * INTERVAL '1 minute') WHERE id = $1 AND user_id = $3`,
        [conversation.id, pauseMin, userId],
      );
    } catch (muteErr) {
      logger.warn('escalation', `failed to set escalated_until: ${muteErr.message}`);
    }
  }
  return { delivered: true };
}

/**
 * Does this conversation have an escalation that was sent to the team but the
 * team has NOT answered yet (escalation_threads.resolved_at IS NULL)? When true,
 * the customer's request is already on record "awaiting the team", so the AI must
 * stop re-registering it ("بسجل طلبك / بيتواصل معك الفريق") on every follow-up —
 * the production bug where the bot looped the same escalation promise for days
 * because nothing ever told it the escalation already happened. The thread is
 * cleared (resolved_at set) the moment the team's answer is relayed back, so the
 * bot resumes normal handling automatically. A 7-day window keeps an ancient,
 * never-resolved thread from silencing the bot on a genuinely new issue.
 */
async function getPendingEscalation({ database = db, userId, conversationId }) {
  if (!userId || !conversationId || !database?.isConfigured?.()) {
    return { pending: false, since: null };
  }
  const result = await database.query(
    `SELECT escalation_threads.created_at
       FROM escalation_threads
      WHERE conversation_id = $1
        AND user_id = $2
        AND resolved_at IS NULL
        AND created_at > NOW() - INTERVAL '7 days'
        AND NOT EXISTS (
          SELECT 1
            FROM messages
           WHERE messages.user_id = escalation_threads.user_id
             AND messages.conversation_id = escalation_threads.conversation_id
             AND messages.direction = 'outbound'
             AND messages.status = 'sent_by_human'
             AND messages.created_at > escalation_threads.created_at
        )
      ORDER BY escalation_threads.created_at DESC, escalation_threads.id DESC
      LIMIT 1`,
    [conversationId, userId],
  );
  const row = result.rows[0];
  return {
    pending: Boolean(row),
    since: row?.created_at ? new Date(row.created_at) : null,
  };
}

async function loadInboundMessage({
  userId,
  conversationId,
  sender,
  messageId,
  text,
}) {
  if (!messageId) return '';

  const result = await db.query(
    `SELECT content FROM messages
     WHERE id = $1
       AND user_id = $2
       AND conversation_id = $3
       AND sender = $4
       AND channel_id = 'whatsapp'
       AND direction = 'inbound'
     LIMIT 1`,
    [messageId, userId, conversationId, sender],
  );

  return result.rows[0]?.content || (text && !conversationId ? text : '');
}

async function loadPendingInboundMessages({
  database = db,
  userId,
  conversationId,
  fallbackMessageId,
  fallbackText,
  limit = 20,
  maxAgeMs = parseInt(process.env.AI_PENDING_MAX_AGE_MS || '1800000', 10),
}) {
  if (!conversationId || !userId) {
    return fallbackText ? [{ id: fallbackMessageId, content: fallbackText, raw_payload: {} }] : [];
  }

  // Age is bounded by the row's own `created_at` (DB insert time) — robust and
  // always present. We deliberately do NOT filter on raw_payload.timestamp
  // (the provider-supplied epoch): when it is missing or non-numeric the old
  // CASE evaluated to 0 and silently EXCLUDED the row, which made the worker
  // throw "AI job has empty inbound text" even though real messages existed.
  const result = await database.query(
    `WITH last_assistant AS (
       SELECT MAX(created_at) AS created_at
       FROM messages
       WHERE conversation_id = $1
         AND user_id = $2
         AND channel_id = 'whatsapp'
         AND direction = 'outbound'
         AND role = 'assistant'
     )
     SELECT id, sender, content, provider_message_id, raw_payload, inbound_seq, created_at
     FROM messages m
     WHERE conversation_id = $1
       AND user_id = $2
       AND channel_id = 'whatsapp'
       AND direction = 'inbound'
       AND status IN ('queued_for_ai', 'ai_failed')
       AND created_at > COALESCE((SELECT created_at FROM last_assistant), '-infinity'::timestamptz)
       AND m.created_at >= NOW() - ($4 * interval '1 millisecond')
     ORDER BY created_at ASC, id ASC
     LIMIT $3`,
    [
      conversationId,
      userId,
      limit,
      Math.max(1, Number(maxAgeMs) || 1),
    ],
  );

  if (result.rows.length > 0) return result.rows;
  return [];
}

/**
 * Self-healing follow-up enqueue (FIX 1). The AI job key is a per-conversation
 * singleton (`conversation-<id>`), so a message that arrives while the job is
 * `active` is silently dropped by BullMQ (the re-add with the same jobId is a
 * no-op). After a job COMPLETES we re-check for inbound messages still pending
 * (created after the last assistant reply, status queued_for_ai), and if any
 * exist we enqueue a fresh debounced AI job so they are not stranded until the
 * 60s ai-recovery loop.
 *
 * Uses the same detection query as `loadPendingInboundMessages` (scoped by
 * user_id AND conversation_id). After a normal job all loaded messages are
 * marked `answered_by_ai`, so this returns 0 and nothing is enqueued — there
 * is no re-enqueue loop.
 */
async function enqueueFollowupIfPending({
  database = db,
  userId,
  conversationId,
  enqueue = enqueueAiReply,
  debounceMs = resolveDebounceMs(),
} = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) {
    return { enqueued: false, pending: 0 };
  }

  const pending = await loadPendingInboundMessages({
    database,
    userId,
    conversationId,
  });

  if (!pending.length) return { enqueued: false, pending: 0 };

  await enqueue(
    {
      userId,
      tenantId: userId,
      channelId: 'whatsapp',
      customerId: pending[0].sender,
      conversationId,
      sender: pending[0].sender,
      source: 'followup',
    },
    { jobKey: `conversation-${conversationId}`, delay: debounceMs },
  );

  return { enqueued: true, pending: pending.length };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransientDatabaseError(err) {
  const message = String(err?.message || err || '');
  return /not yet accepting connections|ECONNREFUSED|Connection terminated|connection timeout|timeout exceeded|ECONNRESET|57P03/i.test(message);
}

async function waitForDatabaseReady({
  database = db,
  timeoutMs = DB_READY_TIMEOUT_MS,
  intervalMs = DB_READY_INTERVAL_MS,
  logger = console,
} = {}) {
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 1);
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      if (typeof database.ping === 'function') return await database.ping();
      await database.query('SELECT 1');
      return { ok: true };
    } catch (err) {
      lastError = err;
      if (!isTransientDatabaseError(err)) throw err;
      logger.warn?.('db', `PostgreSQL is not ready yet: ${err.message}`);
      await sleep(Math.max(1, Number(intervalMs) || 1));
    }
  }

  throw lastError || new Error('Timed out waiting for PostgreSQL');
}

function buildCombinedInboundText(messages = []) {
  const parts = messages
    .map((message) => {
      const content = String(message.content || '').trim();
      const quoted = String(message?.raw_payload?.quotedText || '').replace(/s+/g, ' ').trim().slice(0, 300);
      // A quote-reply: tell the model WHICH earlier message this answers.
      return content && quoted ? `(رداً على رسالة: «${quoted}») ${content}` : content;
    })
    .filter(Boolean);

  if (parts.length <= 1) return parts[0] || '';
  return [
    'هذه رسائل متتالية من نفس العميل. افهم نيته الكاملة منها مجتمعةً وردّ برد واحد متماسك يجاوب على كل ما سأل عنه بدون أن تترك أي سؤال، دون أن تكرر أو تتناقض:',
    ...parts.map((text, index) => `${index + 1}. ${text}`),
  ].join('\n');
}

async function enrichInboundMessagesWithMedia({ messages = [], analyzer, recordUsage = null }) {
  const enriched = [];
  for (const message of messages) {
    const raw = message.raw_payload || {};
    const media = raw.media || null;
    if (!media?.data || !analyzer) {
      enriched.push(message);
      continue;
    }

    const result = await analyzer.analyze(media, { customerText: message.content });
    if (result.ok) {
      if (typeof recordUsage === 'function' && result.usage) {
        try {
          await recordUsage(result.model, result.usage.prompt_tokens || 0, result.usage.completion_tokens || 0);
        } catch (_) {}
      }
      enriched.push({
        ...message,
        content: buildMediaAnalysisText({
          kind: media.kind || result.kind,
          resultText: result.text,
          caption: media.caption,
        }),
      });
    } else {
      enriched.push({
        ...message,
        content: `${message.content}\n[تعذر تحليل الوسائط تلقائيا: ${result.reason || 'analysis_failed'}]`,
      });
    }
  }
  return enriched;
}

/**
 * Shadow mode: the inbound batch was drafted by the AI but NOT answered by it —
 * a human answers. Terminal for the AI pipeline (recovery only re-picks
 * queued_for_ai), and distinct from answered_by_ai in every metric.
 */
async function markInboundMessagesShadowed({ database = db, userId, conversationId, messageIds = [] }) {
  const ids = messageIds.filter(Boolean);
  if (!userId || !conversationId || !ids.length || !database.isConfigured?.()) return;
  await database.query(
    `UPDATE messages
        SET status = 'ai_shadowed',
            raw_payload = (COALESCE(raw_payload, '{}'::jsonb) #- '{media,data}' #- '{media,base64}') || $2::jsonb
      WHERE id = ANY($1::uuid[]) AND user_id = $3 AND conversation_id = $4`,
    [ids, JSON.stringify({ shadowedAt: new Date().toISOString() }), userId, conversationId],
  );
}

/**
 * Minimal, serializable grounding context for the pre-send boundary: only the
 * approved/learned knowledge entries that MATCHED this turn (not the whole
 * knowledge base) and the verified turn evidence.
 */
function buildGroundingContext(config = {}, aiConfig = {}, text = '') {
  try {
    const { retrieveRelevantPolicies } = require('../services/ai/knowledge-retrieval');
    const learned = Array.isArray(config.learnedReplies) ? config.learnedReplies : [];
    const matched = learned.length
      ? retrieveRelevantPolicies({ learnedReplies: learned }, text).matched.map(m => ({ keyword: m.keyword, reply: m.reply }))
      : [];
    return {
      learnedReplies: matched.slice(0, 6),
      turnEvidence: Array.isArray(aiConfig.turnEvidence) ? aiConfig.turnEvidence.slice(0, 5) : [],
    };
  } catch (_) {
    return { learnedReplies: [], turnEvidence: [] };
  }
}

/** Persist a shadow draft and close the AI job without sending anything. */
async function finishShadow({ job, userId, conversation, text, draft, decision, audit, enrichedMessages, jobStartedAt, logger }) {
  await recordShadowDraft({
    userId,
    conversationId: conversation.id,
    customerText: text,
    draft,
    decision,
    audit,
    latencyMs: Date.now() - jobStartedAt,
  });
  await markInboundMessagesShadowed({
    userId,
    conversationId: conversation.id,
    messageIds: enrichedMessages.map(m => m.id),
  });
  await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
    status: 'completed_shadow',
    finished_at: new Date(),
    attempts: job.attemptsMade + 1,
  });
  logger.info('shadow', `shadow draft recorded (${decision}) — nothing sent`);
  return { shadow: true, decision };
}

async function markInboundMessagesAnswered({
  database = db,
  userId,
  conversationId,
  messageIds = [],
}) {
  const ids = messageIds.filter(Boolean);
  if (!userId || !conversationId || !ids.length || !database.isConfigured?.()) return;
  await database.query(
    `UPDATE messages
     SET status = 'answered_by_ai',
         raw_payload = (COALESCE(raw_payload, '{}'::jsonb) #- '{media,data}' #- '{media,base64}') || $2::jsonb
     WHERE id = ANY($1::uuid[])
       AND user_id = $3
       AND conversation_id = $4`,
    [ids, JSON.stringify({ answeredByAiAt: new Date().toISOString() }), userId, conversationId],
  );
}

// Retire every still-queued inbound message on a muted conversation so the bot
// NEVER answers messages a customer sent while a human was handling the chat —
// not even after the mute window expires. Without this the messages stay
// 'queued_for_ai' and ai-recovery would re-enqueue + answer them once the pause
// lifts (owner report 2026-06-13). Returns the number retired.
async function markConversationMessagesMutedSkipped({ database = db, userId, conversationId }) {
  if (!conversationId || !database.isConfigured?.()) return { retired: 0 };
  const result = await database.query(
    `UPDATE messages
        SET status = 'skipped_escalation_muted',
            raw_payload = (COALESCE(raw_payload, '{}'::jsonb) #- '{media,data}' #- '{media,base64}') || $3::jsonb
      WHERE user_id = $1 AND conversation_id = $2
        AND direction = 'inbound' AND status = 'queued_for_ai'`,
    [userId, conversationId, JSON.stringify({ mutedSkippedAt: new Date().toISOString() })],
  );
  return { retired: result.rowCount || 0 };
}

async function markConversationMessagesAutoReplyDisabled({ database = db, userId, conversationId }) {
  if (!conversationId || !database.isConfigured?.()) return { retired: 0 };
  const result = await database.query(
    `UPDATE messages
        SET status = 'auto_reply_disabled',
            raw_payload = (COALESCE(raw_payload, '{}'::jsonb) #- '{media,data}' #- '{media,base64}') || $3::jsonb
      WHERE user_id = $1 AND conversation_id = $2
        AND direction = 'inbound' AND status IN ('queued_for_ai', 'ai_failed')`,
    [userId, conversationId, JSON.stringify({ autoReplyDisabledAt: new Date().toISOString() })],
  );
  return { retired: result.rowCount || 0 };
}

// Recent assistant replies with their stored intent label, for semantic dedup.
// Tenant-scoped, fail-open (any error → [] so dedup degrades to string-based).
async function loadRecentAssistantReplies({ database = db, userId, conversationId, limit = 6 } = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return [];
  try {
    const r = await database.query(
      `SELECT content, raw_payload->>'replyIntent' AS intent
         FROM messages
        WHERE user_id = $1 AND conversation_id = $2
          AND direction = 'outbound' AND role = 'assistant'
        ORDER BY created_at DESC
        LIMIT $3`,
      [userId, conversationId, limit],
    );
    return r.rows.map(x => ({ content: String(x.content || ''), intent: x.intent || '' }));
  } catch (_) {
    return [];
  }
}

async function storeAssistantMessage({ userId, conversationId, sender, reply, jobId, qualityGateAudit, generatedAgainstSeq = null, replyIntent = null, database = db }) {
  // provider_message_id must be unique per reply (the UNIQUE constraint is on
  // (user_id, provider_message_id)). The jobId is shared across all replies for
  // the same conversation (BullMQ uses conversation-${id} as the job key for
  // debouncing), so we add a UUID suffix to avoid duplicate key violations.
  const providerMessageId = `ai-worker:${jobId}:${crypto.randomUUID()}`;

  const result = await database.query(
    `INSERT INTO messages (conversation_id, user_id, channel_id, sender, direction, role, content, provider_message_id, status, raw_payload)
     VALUES ($1, $2, 'whatsapp', $3, 'outbound', 'assistant', $4, $5, 'queued_for_send', $6::jsonb)
     RETURNING id`,
    [
      conversationId,
      userId,
      sender,
      reply,
      providerMessageId,
      JSON.stringify({
        source: WORKER_NAME,
        jobId,
        qualityGate: compactQualityGateAudit(qualityGateAudit),
        generatedAgainstSeq,
        replyIntent,
      }),
    ],
  );

  await database.query(
    `UPDATE conversations
     SET last_message_at = NOW()
     WHERE id = $1 AND user_id = $2 AND sender = $3`,
    [conversationId, userId, sender],
  );

  return result.rows[0].id;
}

async function markInboundMessagesQuotaExceeded({
  database = db,
  userId,
  conversationId,
  messageIds = [],
  reason = 'empty',
}) {
  const ids = messageIds.filter(Boolean);
  if (!userId || !conversationId || !ids.length || !database.isConfigured?.()) return;
  await database.query(
    `UPDATE messages
     SET status = 'quota_exceeded',
         raw_payload = (COALESCE(raw_payload, '{}'::jsonb) #- '{media,data}' #- '{media,base64}') || $2::jsonb
     WHERE id = ANY($1::uuid[])
       AND user_id = $3
       AND conversation_id = $4`,
    [ids, JSON.stringify({ quotaExceededAt: new Date().toISOString(), reason }), userId, conversationId],
  );
}

// Once-per-conversation guard for the platform quota-stop notice. Looks for an
// outbound row in THIS conversation already tagged raw_payload.kind = 'quota_stop'.
async function quotaStopNoticeAlreadySent({ database = db, userId, conversationId }) {
  if (!conversationId || !database.isConfigured?.()) return false;
  const r = await database.query(
    `SELECT 1 FROM messages
      WHERE user_id = $1 AND conversation_id = $2
        AND direction = 'outbound'
        AND raw_payload->>'kind' = 'quota_stop'
      LIMIT 1`,
    [userId, conversationId],
  );
  return (r.rowCount || 0) > 0;
}

// Persist a quota-stop system notice, tagged kind=quota_stop so the
// once-per-conversation guard above can detect it. Mirrors storeAssistantMessage
// but writes the system-notice tag instead of the normal source payload.
//
// The INSERT uses the partial unique index uniq_quota_stop_notice_per_conversation
// as a conflict arbiter (ON CONFLICT DO NOTHING). This makes "at most one
// quota_stop per (user, conversation)" an ATOMIC DB guarantee — two concurrent
// ai-jobs (recovery re-enqueue / BullMQ retry) cannot both insert. Returns the
// new id when this call won the insert, or null when a row already existed
// (conflict → no row returned). The caller enqueues the outgoing notice ONLY
// when a non-null id is returned, so the DB decides who sends.
async function storeQuotaStopNotice({ database = db, userId, conversationId, sender, text, jobId }) {
  const providerMessageId = `ai-worker:quota_stop:${jobId}:${crypto.randomUUID()}`;
  const result = await database.query(
    `INSERT INTO messages (conversation_id, user_id, channel_id, sender, direction, role, content, provider_message_id, status, raw_payload)
     VALUES ($1, $2, 'whatsapp', $3, 'outbound', 'assistant', $4, $5, 'queued_for_send', $6::jsonb)
     ON CONFLICT (user_id, conversation_id) WHERE (raw_payload->>'kind') = 'quota_stop' DO NOTHING
     RETURNING id`,
    [
      conversationId,
      userId,
      sender,
      text,
      providerMessageId,
      JSON.stringify({ source: WORKER_NAME, jobId, kind: 'quota_stop', systemNotice: true }),
    ],
  );
  return result.rows[0]?.id ?? null;
}

async function markInboundMessageFailed({
  database = db,
  userId,
  conversationId,
  messageId,
  error,
}) {
  if (!userId || !conversationId || !messageId || !database.isConfigured()) return;
  await database.query(
    `UPDATE messages
     SET status = $2,
         raw_payload = COALESCE(raw_payload, '{}'::jsonb) || $3::jsonb
     WHERE id = $1 AND user_id = $4 AND conversation_id = $5`,
    [
      messageId,
      'ai_failed',
      JSON.stringify({
        aiFailedAt: new Date().toISOString(),
        error: error?.message || String(error || 'AI failed'),
      }),
      userId,
      conversationId,
    ],
  );
}

/**
 * Final-attempt companion of markInboundMessageFailed: every inbound message of
 * this conversation still waiting for the AI is retired as ai_failed in ONE
 * tenant-scoped statement, so recovery cannot re-run the siblings of a failed
 * debounced batch (one outage → one holding message).
 */
async function markConversationBatchFailed({ database = db, userId, conversationId, error }) {
  if (!userId || !conversationId || !database.isConfigured()) return { retired: 0 };
  const r = await database.query(
    `UPDATE messages
        SET status = 'ai_failed',
            raw_payload = COALESCE(raw_payload, '{}'::jsonb) || $3::jsonb
      WHERE user_id = $1 AND conversation_id = $2
        AND direction = 'inbound' AND status = 'queued_for_ai'`,
    [userId, conversationId, JSON.stringify({ aiFailedAt: new Date().toISOString(), batchRetired: true, error: error?.message || String(error || 'AI failed') })],
  );
  return { retired: r.rowCount || 0 };
}

/**
 * Send a canned keyword auto-reply (instant branch). Extracted so the
 * answered-marking invariant (FIX 2) is unit-testable without Redis/Postgres.
 * Deps are injectable; defaults bind to the module's real implementations.
 */
// Which of the batched inbound messages does the canned prefix actually
// answer? Only those may be marked answered when we fall back to canned-only
// (AI failure) — marking the OTHERS buried real customer questions with no
// reply, no escalation and no retry (production 2026-06-11, conv d8618a0a).
// The escalation notification used to carry only the TRIGGER message ("طيب
// وش الحل ؟") — the actual problem stated earlier was lost (production
// 2026-06-12 16:13). Join the last few customer turns so the team reads the
// whole picture.
function recentCustomerContext(history = [], fallback = '', limit = 3) {
  const turns = (Array.isArray(history) ? history : [])
    .filter(m => m?.role === 'user')
    .map(m => String(m.content || '').trim())
    .filter(Boolean);
  const recent = turns.slice(-limit);
  return recent.length ? recent.join('\n') : String(fallback || '');
}

function messagesCoveredByTriggers(messages = [], matched = []) {
  if (!matched.length) return [];
  const keywords = matched.map(m => String(m.keyword || '').toLowerCase()).filter(Boolean);
  return messages.filter((message) => {
    const content = String(message?.content || '').toLowerCase();
    return content && keywords.some(k => content.includes(k));
  });
}

async function sendInstantAutoReply({
  job,
  payload = {},
  conversation,
  userId,
  instantReply,
  enrichedMessages = [],
  store = storeAssistantMessage,
  enqueueOutgoing = enqueueOutgoingWhatsapp,
  markAnswered = markInboundMessagesAnswered,
  setJobStatus = updateJobStatus,
}) {
  const replyMessageId = await store({
    userId,
    conversationId: conversation.id,
    sender: conversation.sender,
    reply: instantReply,
    jobId: job.id,
  });

  await enqueueOutgoing({
    userId,
    tenantId: userId,
    channelId: 'whatsapp',
    customerId: conversation.sender,
    conversationId: conversation.id,
    messageId: payload.messageId,
    providerMessageId: payload.providerMessageId,
    replyMessageId,
    sender: conversation.sender,
    reply: instantReply,
    replyDelayMs: 0,
    replyDelayPreset: 'instant-keyword',
    source: 'auto_reply_keyword',
    preSendReviewRequired: true,
  }, {
    jobKey: String(replyMessageId),
    delay: 0,
  });

  // FIX 2: mark the inbound messages answered so ai-recovery does not
  // reprocess them (which previously threw on empty text and ended in a
  // confusing filler reply).
  await markAnswered({
    userId,
    conversationId: conversation.id,
    messageIds: enrichedMessages.map(message => message.id),
  });

  await setJobStatus(QUEUE_NAMES.aiReplies, job.id, {
    status: 'completed',
    finished_at: new Date(),
    attempts: job.attemptsMade + 1,
  });

  return { replyMessageId, queuedForSend: true, source: 'auto_reply_keyword' };
}

async function processAiReply(job) {
  const payload = job.data || {};
  const logger = createLogger(job.id);
  const jobStartedAt = Date.now();
  // Tracks whether a real customer reply was already enqueued — guards the
  // final-attempt fallback from sending "لحظات من فضلك" ON TOP of a real reply.
  let outgoingEnqueued = false;
  try {
    if (!db.isConfigured()) {
      throw new Error('DATABASE_URL is required for AI worker');
    }

    const userId = payload.userId;
    if (!userId) throw new Error('Missing userId in AI job payload');

    await waitForDatabaseReady({ logger });

    await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
      status: 'processing',
      started_at: new Date(),
      attempts: job.attemptsMade,
    });

    const config = await resolveConfigForAI(userId);
    // Phase-1 self-learning: attach Q→A pairs harvested from the owner's own
    // manual replies. Per-merchant kill-switch (config.learningEnabled, default
    // ON). Fail-open ([]) — learning must never block a reply.
    // Human-APPROVED knowledge (staff answers reviewed in the dashboard) is
    // store knowledge, independent of the auto-learning switch; it comes first
    // so a newer approved answer outranks an older harvested one.
    const approvedKnowledge = await loadApprovedKnowledge({ userId }).catch(() => []);
    config.learnedReplies = [
      ...approvedKnowledge,
      ...((config.learningEnabled === false) ? [] : await loadActiveLearnedReplies({ userId }).catch(() => [])),
    ];
    const conversation = await resolveConversation({
      userId,
      conversationId: payload.conversationId,
      sender: payload.sender,
    });
    if (!conversation) throw new Error('Unable to resolve conversation');

    // The merchant controls AI replies independently from the WhatsApp
    // connection. Retire anything already queued when the switch was turned
    // off, without disconnecting the socket or affecting campaign delivery.
    if (!isAutoReplyEnabled(config)) {
      const retired = await markConversationMessagesAutoReplyDisabled({
        database: db,
        userId,
        conversationId: conversation.id,
      }).catch((error) => {
        logger.warn('auto-reply', `failed to retire disabled auto-reply messages: ${error.message}`);
        return { retired: 0 };
      });
      await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
        status: 'skipped_auto_reply_disabled',
        finished_at: new Date(),
        attempts: job.attemptsMade + 1,
      });
      logger.info('auto-reply', 'merchant disabled automatic replies; WhatsApp remains connected', {
        conversationId: conversation.id,
        retired: retired.retired,
      });
      return { skipped: true, reason: 'auto_reply_disabled', retired: retired.retired };
    }

    // Escalation mute window: when a human has been pulled into the
    // conversation, we silence the bot for 30 minutes so the operator can
    // reply without the AI talking over them. We do not consume quota and we
    // do not send any outbound message.
    if (await isConversationEscalationMuted({ database: db, userId, conversationId: conversation.id })) {
      logger.info('escalation', 'muted by escalation — skipping AI reply', {
        conversationId: conversation.id,
      });
      // Retire the messages received during the human-handover window so they
      // are NOT answered after the mute lifts (the human is handling them).
      // Otherwise they linger as 'queued_for_ai' and ai-recovery re-answers them
      // once the pause expires.
      const retired = await markConversationMessagesMutedSkipped({
        database: db, userId, conversationId: conversation.id,
      }).catch((e) => { logger.warn('escalation', `failed to retire muted messages: ${e.message}`); return { retired: 0 }; });
      await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
        status: 'skipped_escalation_muted',
        finished_at: new Date(),
        attempts: job.attemptsMade + 1,
      });
      return { skipped: true, reason: 'escalation_muted', retired: retired?.retired || 0 };
    }

    const fallbackText = await loadInboundMessage({
      userId,
      conversationId: conversation.id,
      sender: conversation.sender,
      messageId: payload.messageId,
      text: payload.text,
    });
    const pendingMessages = await loadPendingInboundMessages({
      database: db,
      userId,
      conversationId: conversation.id,
      fallbackMessageId: payload.messageId,
      fallbackText,
    });

    // LAYER 2 of the staleness guard (independent of Layer 1 at ingest). Even
    // if an old message slipped past ingest, re-validate the ORIGINAL WhatsApp
    // send-time here — the DB `created_at` is the insert time and looks fresh,
    // so we must check raw_payload.timestamp. If EVERY pending message is older
    // than the policy, retire them and never reply (the customer has long since
    // moved on). Fail-open: messages with no/invalid timestamp count as fresh.
    if (pendingMessages.length > 0
        && pendingMessages.every(m => isOriginalMessageStale(m?.raw_payload?.timestamp))) {
      // Retire them as ai_failed (terminal — recovery only re-picks
      // queued_for_ai) so they leave the stuck count and are never answered.
      await db.query(
        `UPDATE messages SET status = 'ai_failed',
                raw_payload = (COALESCE(raw_payload, '{}'::jsonb) #- '{media,data}' #- '{media,base64}') || $2::jsonb
          WHERE id = ANY($1::uuid[])
            AND user_id = $3
            AND conversation_id = $4`,
        [
          pendingMessages.map(m => m.id),
          JSON.stringify({ retiredAt: new Date().toISOString(), reason: 'stale_message' }),
          userId,
          conversation.id,
        ],
      ).catch(() => {});
      await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
        status: 'skipped_stale',
        finished_at: new Date(),
        attempts: job.attemptsMade + 1,
        last_error: 'all pending messages older than the staleness policy',
      });
      logger.warn('staleness', 'skipped — every pending message is older than the policy (no reply to an old conversation)', {
        conversationId: conversation.id,
      });
      return { skipped: true, reason: 'stale_message' };
    }

    const mediaAnalyzer = new OpenAIMediaAnalyzer({
      apiKey: config.openaiApiKey || '',
      logger,
    });
    let enrichedMessages = await enrichInboundMessagesWithMedia({
      messages: pendingMessages,
      analyzer: mediaAnalyzer,
      recordUsage: async (model, inputTokens, outputTokens) => {
        await recordAiUsage({ userId, model, inputTokens, outputTokens }).catch(() => {});
      },
    });
    let text = buildCombinedInboundText(enrichedMessages);

    if (!text.trim()) {
      // No loadable pending rows produced any text. Two cases:
      //  1) We still have the triggering message's text (fresh job) → answer it
      //     so a message is NEVER silently lost just because the batch query
      //     came back empty.
      //  2) Nothing at all (e.g. a recovery job for messages that already aged
      //     out) → expire quietly instead of throwing. The old throw caused
      //     BullMQ to retry 3× and then send a confusing "لحظات من فضلك" filler
      //     to a stale conversation, and left the rows stuck forever.
      const ft = String(fallbackText || '').trim();
      if (ft) {
        enrichedMessages = [{ id: payload.messageId, content: ft, raw_payload: {} }];
        text = ft;
      } else {
        if (payload.messageId) {
          await markInboundMessageFailed({
            userId,
            conversationId: conversation.id,
            messageId: payload.messageId,
            error: new Error('no pending inbound text (expired/stale job)'),
          }).catch(() => {});
        }
        await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
          status: 'skipped_empty_inbound',
          finished_at: new Date(),
          attempts: job.attemptsMade + 1,
        }).catch(() => {});
        logger.warn('ai', 'no pending inbound text — skipping (no retry, no filler)');
        return { skipped: true, reason: 'empty_inbound' };
      }
    }

    const quota = await checkMessageQuota(userId);
    if (!quota.canReply) {
      await markInboundMessagesQuotaExceeded({
        userId,
        conversationId: conversation.id,
        messageIds: enrichedMessages.map(m => m.id),
        reason: quota.reason,
      });
      await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
        status: 'skipped_no_quota',
        finished_at: new Date(),
        attempts: job.attemptsMade + 1,
        last_error: `quota ${quota.reason}`,
      });
      // Platform quota-stop notice: when the admin has enabled a stop message,
      // tell the customer ONCE per conversation that auto-replies are paused,
      // then stay silent. Wrapped so any failure here can NEVER break the
      // existing silent path. The text comes ONLY from the platform setting.
      try {
        const stop = await getPlatformSetting('quotaStopMessage', { database: db });
        const stopText = String(stop?.text || '').trim();
        if (stop?.enabled && stopText) {
          // Fast-path: skip the insert attempt if a notice is already visible.
          // This is only an optimization — the ON CONFLICT inside
          // storeQuotaStopNotice is the REAL atomic guard, so two concurrent
          // jobs that both pass this SELECT still cannot double-insert.
          const already = await quotaStopNoticeAlreadySent({
            database: db, userId, conversationId: conversation.id,
          });
          if (!already) {
            const noticeId = await storeQuotaStopNotice({
              database: db,
              userId,
              conversationId: conversation.id,
              sender: conversation.sender,
              text: stopText,
              jobId: job.id,
            });
            // Enqueue ONLY when WE won the atomic insert (non-null id). On a
            // conflict the row already existed (another job sent it) and
            // noticeId is null → stay silent, no double-send.
            if (noticeId) {
              await enqueueOutgoingWhatsapp({
                userId,
                tenantId: userId,
                channelId: 'whatsapp',
                customerId: conversation.sender,
                conversationId: conversation.id,
                messageId: payload.messageId,
                providerMessageId: payload.providerMessageId,
                replyMessageId: noticeId,
                sender: conversation.sender,
                reply: stopText,
                // Exempts this notice from the outgoing quota gate AND from the
                // quota decrement (balance is 0; this is a system notice, not a
                // billable reply). Owner-pause still applies.
                systemNotice: true,
                kind: 'quota_stop',
              }, {
                jobKey: String(noticeId),
              });
              logger.warn('quota', `quota-stop notice enqueued once: ${userId} conv=${conversation.id}`);
            }
          }
        }
      } catch (noticeErr) {
        logger.warn('quota', `quota-stop notice failed (silent path preserved): ${noticeErr.message}`);
      }

      logger.warn('quota', `silent: ${userId} (${quota.reason}, ${quota.remaining} remaining)`);
      return { skipped: true, reason: quota.reason };
    }

    // Instant replies: when the message is ONLY a trigger (no extra question)
    // and it's a single message, send the canned reply directly (fast path).
    // When there's an extra question, prepend the canned reply verbatim and let
    // the AI answer the rest (combine mode).
    const { matched: instantMatched, hasExtraQuestion } = collectInstantReplies(config, text);
    const cannedPrefix = instantMatched.map(m => m.reply).join('\n');

    if (instantMatched.length && !hasExtraQuestion && enrichedMessages.length <= 1) {
      if (isShadowMode(config)) {
        return await finishShadow({
          job, userId, conversation, text, draft: cannedPrefix, decision: 'instant_reply',
          audit: { source: 'auto_reply_keyword' }, enrichedMessages, jobStartedAt, logger,
        });
      }
      return await sendInstantAutoReply({
        job, payload, conversation, userId,
        instantReply: cannedPrefix,
        enrichedMessages,
      });
    }
    const combinePrefix = instantMatched.length ? cannedPrefix : '';

    // Real inbound timestamp for the current turn (DB insert time of the latest
    // pending message). Threaded into history so the time layer renders the true
    // clock — never a fabricated one. Absent → null (unknown).
    const latestPending = enrichedMessages.length ? enrichedMessages[enrichedMessages.length - 1] : null;
    const inboundCreatedAt = latestPending && latestPending.created_at != null ? latestPending.created_at : null;
    const history = await buildHistoryForReply({
      database: db,
      conversationId: conversation.id,
      config,
      inboundText: text,
      userId,
      customerId: conversation.sender,
      inboundCreatedAt,
    });

    // Customer profile (best-effort). Never blocks the reply: any failure
    // here is swallowed and we proceed without a profile.
    let customerProfile = null;
    try {
      customerProfile = await getCustomerProfile({ conversationId: conversation.id, database: db, userId });
    } catch (profileErr) {
      logger.warn('profile', `getProfile failed: ${profileErr.message}`);
    }

    // Escalation state (best-effort). When the team was already notified and
    // hasn't answered yet, tell the model so it stops re-registering the request
    // on every follow-up ("بسجل طلبك / بيتواصل معك الفريق").
    let escalationPending = false;
    let escalationSince = null;
    try {
      const pending = await getPendingEscalation({
        database: db,
        userId,
        conversationId: conversation.id,
      });
      escalationPending = pending.pending;
      escalationSince = pending.since || null;
    } catch (pendingErr) {
      logger.warn('escalation', `pending-escalation check failed: ${pendingErr.message}`);
    }

    // ── SLA breach (#177, flagged, deterministic). Computed ONLY from a reliable
    // system timestamp (the pending escalation thread's created_at) + the tenant's
    // parseable slaPolicies — never from an LLM/customer-claimed time. When a
    // breach is proven, it (a) feeds the prompt so the bot stops repeating the
    // original ETA as still-future and (b) can fire an sla_breach escalation rule.
    // No anchor / no parseable policy → { computable:false, sla_breached:false }.
    let slaBreach = { computable: false, sla_breached: false };
    if (process.env.INSTRUCTION_ROUTING_ENABLED === 'true') {
      try {
        // Pick the trusted SLA anchor from available sources (extensible: future
        // order/payment/ticket/status timestamps slot in here — NOT message time).
        // Only escalation_thread_created_at is wired today.
        const trusted = resolveTrustedEventTimestamp({
          escalation_thread_created_at: escalationSince,
        });
        slaBreach = computeSlaBreach({
          since: trusted ? trusted.timestamp : null,
          now: Date.now(),
          slaPolicies: config.slaPolicies,
        });
        if (slaBreach.sla_breached) {
          logger.info('routing', `SLA breach computed (anchor=${trusted.source}): pending ${slaBreach.elapsed_human} > ${slaBreach.expected_sla_human}`);
        }
      } catch (slaErr) {
        logger.warn('routing', `sla breach compute failed: ${slaErr.message}`);
        slaBreach = { computable: false, sla_breached: false };
      }
    }

    const ai = new AIClient(config, logger, {
      record: async (model, inputTokens, outputTokens) => {
        await recordAiUsage({ userId, model, inputTokens, outputTokens }).catch(() => {});
      },
    });

    // ── Generic conversation-state engine (#176, flagged). Load prior state,
    // extract updated state from the customer's new turns BEFORE generating,
    // persist it, and inject only when the stored state is current (fail-soft).
    const stateEnabled = process.env.CONVERSATION_STATE_ENABLED === 'true';
    const latestInboundId = enrichedMessages.length ? enrichedMessages[enrichedMessages.length - 1].id : null;
    let convStateRow = { state: undefined, extraction_ok: false, reflects_message_id: null };
    if (stateEnabled) {
      try {
        convStateRow = await loadConversationState({ userId, conversationId: conversation.id });
      } catch (stateErr) { logger.warn('state', `load failed: ${stateErr.message}`); }
      try {
        const extracted = await extractConversationState({
          userId,
          conversationId: conversation.id,
          previousState: convStateRow.state,
          newTurns: [{ role: 'user', content: text }],
          lastBotReply: [...history].reverse().find(m => m.role === 'assistant')?.content || '',
          config,
          aiClient: ai,
          systemFacts: { escalationPending },
        });
        await saveConversationState({
          userId,
          conversationId: conversation.id,
          sender: conversation.sender,
          state: extracted.state,
          extractionOk: extracted.extraction_ok,
          reflectsMessageId: extracted.extraction_ok ? latestInboundId : null,
        });
        if (extracted.extraction_ok) {
          convStateRow = { state: extracted.state, extraction_ok: true, reflects_message_id: latestInboundId };
        }
      } catch (stateErr) { logger.warn('state', `extract failed: ${stateErr.message}`); }
    }
    const conversationStateCanInject = stateEnabled
      && convStateRow.extraction_ok === true
      && convStateRow.reflects_message_id === latestInboundId;

    // Privacy-safe diagnostic trace (§27): lets a live-conversation failure be
    // debugged (which entity/reference/expectation was resolved) with NO secrets.
    if (stateEnabled) {
      try {
        logger.info('state', 'context-v2 trace', buildStateTrace(convStateRow.state, {
          tenantId: userId,
          conversationId: conversation.id,
          stateVersion: convStateRow.state_version,
          extractionOk: convStateRow.extraction_ok,
        }));
      } catch (_) { /* tracing never blocks a reply */ }
    }

    // ── Verified order data (2026-11-26). An order question is answered ONLY
    // from the store's own system, fetched now, for THIS customer (identity =
    // the WhatsApp number must own the order). No number → ask once; no
    // connected system / failure / mismatch → honest handoff. The fetched text
    // is the ONLY evidence the Claim Guard accepts for status claims.
    let orderLookup = null;
    try {
      const lastBot = [...history].reverse().find(m => m.role === 'assistant');
      const expectingRef = /رقم\s*(?:طلبك|الطلب|الطلبية|طلبيتك|الاوردر)/.test(String(lastBot?.content || ''));
      const refInText = extractOrderRef(text, { expectingRef });
      if (refInText || detectOrderIntent(text)) {
        const orderRef = refInText || customerProfile?.last_order_ref || null;
        orderLookup = orderRef
          ? await lookupOrder({ userId, orderRef, customerPhone: conversation.phone_number || conversation.sender })
          : { status: 'need_ref' };
        if (orderLookup.status === 'ok') ai.config.turnEvidence = [orderLookup.evidence];
        logger.info('commerce', `order lookup → ${orderLookup.status}`);
      }
    } catch (lookupErr) {
      orderLookup = { status: 'error', error: lookupErr.message };
      logger.warn('commerce', `order lookup failed: ${lookupErr.message}`);
    }
    const commerceBlock = buildOrderPromptBlock(orderLookup);

    let reply;
    try {
      reply = String(await ai.getReply(history, { isFirstMsg: history.filter(m => m.role === 'assistant').length === 0, customerProfile, instantAnswered: combinePrefix, escalationPending, conversationState: convStateRow.state, conversationStateCanInject, slaBreach, reviewFailure: 'throw', commerceBlock }) || '').trim();
    } catch (aiErr) {
      if (combinePrefix) {
        // Send the canned part now, but ONLY mark the trigger messages as
        // answered — the customer's real questions stay queued_for_ai so the
        // follow-up/recovery retries them (and the retry won't re-match the
        // greeting because its message is already answered).
        logger.warn('ai-worker', `AI failed but sending canned prefix as fallback: ${aiErr.message}`);
        return await sendInstantAutoReply({
          job, payload, conversation, userId,
          instantReply: combinePrefix,
          enrichedMessages: messagesCoveredByTriggers(enrichedMessages, instantMatched),
        });
      }
      throw aiErr;
    }
    if (!reply) throw new Error('AI returned empty reply');

    // ── Deterministic escalation (#177, flagged). Before prepareEscalation, let a
    // stored escalationRule that MATCHES this inbound (topic/keyword/intent) — or a
    // proven SLA breach — inject the [تحويل:] marker so the EXISTING, tested
    // escalation machinery below fires deterministically, instead of hoping the
    // LLM volunteered the marker. An unresolved/ambiguous target injects NOTHING
    // (it stays a merchant setup task — never a silent promise to the customer).
    // Escalation policy precedence (§3 step 1). A matching tenant escalation rule
    // fires a DETERMINISTIC escalation instead of hoping the LLM volunteered it.
    // Rules come from BOTH the structured config (Instruction Routing) AND a
    // runtime SHADOW of the merchant's legacy free-text botInstructions (the pure
    // classifier/router, NO DB migration) so a tenant who only ever wrote
    // "any problem → escalate" in free text is honored. Runs by DEFAULT; the
    // SUPPORT_CONTRACT_ENABLED=false kill-switch disables the shadow layer.
    let escalationPolicyMatched = false;
    const supportContractOn = process.env.SUPPORT_CONTRACT_ENABLED !== 'false';
    const routingOn = process.env.INSTRUCTION_ROUTING_ENABLED === 'true';
    let shadowRules = [];
    try { shadowRules = supportContractOn ? deriveEscalationRulesFromInstructions(config) : []; }
    catch (shadowErr) { logger.warn('routing', `shadow escalation derivation failed: ${shadowErr.message}`); }
    if (routingOn || shadowRules.length) {
      try {
        const evalConfig = shadowRules.length
          ? { ...config, escalationRules: [...(Array.isArray(config.escalationRules) ? config.escalationRules : []), ...shadowRules] }
          : config;
        const det = applyDeterministicEscalation(reply, evalConfig, {
          text,
          intent: ai.lastDebug?.qualityGate?.intent || '',
          slaBreached: slaBreach.sla_breached === true,
        });
        if (det.escalated) {
          reply = det.reply;
          escalationPolicyMatched = true;
          logger.info('routing', `deterministic escalation fired → ${det.contact?.name || 'contact'}`);
        } else if (det.alreadyMarked) {
          // A rule matched and the LLM already carried a marker — still a policy hit.
          escalationPolicyMatched = true;
        } else if (det.unresolved) {
          logger.warn('routing', 'escalation rule matched but target unresolved — no customer promise made');
        }
      } catch (detErr) {
        logger.warn('routing', `deterministic escalation failed: ${detErr.message}`);
      }
    }

    // Did the pipeline decide a human is needed (model marker, grounding
    // fallback marker, or a deterministic policy) — independent of whether a
    // WhatsApp contact is configured? Captured BEFORE the marker is stripped.
    const handoffIntended = escalationPolicyMatched || Boolean(extractEscalationRequest(reply));

    const escalation = prepareEscalation({
      reply,
      config,
      customerSender: conversation.sender,
      customerPhoneNumber: conversation.phone_number,
      inboundText: recentCustomerContext(history, text),
    });
    let customerReply = escalation.customerReply.trim();
    if (!customerReply) throw new Error('AI returned empty customer reply after escalation marker cleanup');

    if (combinePrefix) {
      customerReply = combineCannedAndAi(combinePrefix, customerReply);
    }

    // Deterministic resolved-issue reopen guard (#176, flagged). Code-level check
    // that the drafted reply isn't volunteering steps for an issue the customer
    // already confirmed resolved (and didn't re-raise). On detection, regenerate
    // once with a targeted instruction; accept only a non-reopening retry.
    if (process.env.CONVERSATION_STATE_ENABLED === 'true'
        && convStateRow.state?.resolved_issues?.length) {
      try {
        const reopen = detectResolvedReopen(customerReply, convStateRow.state.resolved_issues, text);
        if (reopen.reopened) {
          logger.warn('state', `deterministic reopen guard tripped for "${reopen.issue}" — regenerating`);
          const retryRaw = await ai.getReply([
            ...history,
            { role: 'system', content: `العميل سبق وأكّد حلّ: «${reopen.issue}». لا تقترح خطوات لحلّها ولا تُعِد فتحها؛ جاوب فقط على طلبه الحالي.` },
          ], {
            isFirstMsg: false, maxRetries: 1, customerProfile, instantAnswered: combinePrefix,
            escalationPending, conversationState: convStateRow.state, conversationStateCanInject,
          }).catch(() => '');
          const retry = String(retryRaw || '').trim();
          if (retry) {
            const retryEsc = prepareEscalation({
              reply: retry, config, customerSender: conversation.sender,
              customerPhoneNumber: conversation.phone_number, inboundText: text,
            });
            let retryCustomer = (retryEsc.customerReply || '').trim();
            if (retryCustomer) {
              if (combinePrefix) retryCustomer = combineCannedAndAi(combinePrefix, retryCustomer);
              if (!detectResolvedReopen(retryCustomer, convStateRow.state.resolved_issues, text).reopened) {
                customerReply = retryCustomer;
              }
            }
          }
        }
      } catch (reopenErr) { logger.warn('state', `reopen guard failed: ${reopenErr.message}`); }
    }

    // Reply de-duplication: if the candidate reply is near-identical to one of
    // the last few assistant replies, regenerate once with higher penalties and
    // an extra system instruction. If the regenerated reply is STILL a
    // near-duplicate (or the retry failed), we SUPPRESS it rather than sending a
    // second, differently-worded copy of the same answer — that is the Issue-1
    // duplicate the customer used to see. The inbound is still marked answered so
    // neither the follow-up nor ai-recovery regenerates yet another duplicate.
    let suppressDuplicate = false;
    try {
      let dup = await findDuplicateRecentReply({
        db,
        conversationId: conversation.id,
        candidate: customerReply,
        lookback: 6,
        threshold: 0.85,
        userId,
      });
      // Semantic dedup (#176, flagged): a candidate whose intent equals a recent
      // reply's stored intent feeds the SAME regenerate-once path; final
      // suppression still requires string similarity ≥ 0.85 (safe).
      if (!dup && process.env.SEMANTIC_DEDUP_ENABLED === 'true') {
        const candidateIntent = ai.lastDebug?.qualityGate?.intent || '';
        if (candidateIntent) {
          const recent = await loadRecentAssistantReplies({ database: db, userId, conversationId: conversation.id, limit: 6 });
          const semanticMatch = recent.find(r => r.content && isSemanticDuplicate({
            candidateIntent, recentReplyIntents: [r.intent], hasNewCustomerTurnSinceLastAssistant: false,
          }));
          if (semanticMatch) {
            dup = { content: semanticMatch.content, similarity: replySimilarity(customerReply, semanticMatch.content) };
            logger.warn('dedup', `semantic intent match "${candidateIntent}" — regenerating`);
          }
        }
      }
      if (dup) {
        logger.warn('dedup', 'duplicate assistant reply detected — regenerating', {
          similarity: Number(dup.similarity).toFixed(3),
        });
        const retryHistory = [
          ...history,
          { role: 'system', content: 'تجنّب صياغة آخر رد بالضبط، أعد بكلمات مختلفة.' },
        ];
        const retryRaw = await ai.getReply(retryHistory, {
          isFirstMsg: false,
          maxRetries: 1,
          presencePenalty: 0.9,
          frequencyPenalty: 0.6,
          customerProfile,
          instantAnswered: combinePrefix,
          escalationPending,
          conversationState: convStateRow.state,
          conversationStateCanInject,
        }).catch(() => '');
        const retry = String(retryRaw || '').trim();
        let regenerated = null;
        if (retry) {
          const retryEscalation = prepareEscalation({
            reply: retry,
            config,
            customerSender: conversation.sender,
            customerPhoneNumber: conversation.phone_number,
            inboundText: text,
          });
          let retryCustomer = (retryEscalation.customerReply || '').trim();
          if (retryCustomer) {
            if (combinePrefix) {
              retryCustomer = combineCannedAndAi(combinePrefix, retryCustomer);
            }
            regenerated = retryCustomer;
          }
        }

        // Re-check the OUTCOME against the matched reply. If regeneration
        // produced a genuinely different reply, send it. Otherwise (retry empty
        // OR still ≥ threshold similar to the duplicate) suppress entirely.
        const candidateAfterRetry = regenerated || customerReply;
        const stillDuplicate = replySimilarity(candidateAfterRetry, dup.content) >= 0.85;
        if (regenerated && !stillDuplicate) {
          customerReply = regenerated;
        } else {
          suppressDuplicate = true;
        }
      }
    } catch (dedupErr) {
      logger.warn('dedup', `dedup check failed: ${dedupErr.message}`);
    }

    if (suppressDuplicate) {
      // Mark the inbound answered so the just-sent earlier reply stands and no
      // retry/recovery/follow-up regenerates another near-duplicate. No outbound
      // is enqueued; the completed-handler skips follow-up on a skipped result.
      await markInboundMessagesAnswered({
        userId,
        conversationId: conversation.id,
        messageIds: enrichedMessages.map(message => message.id),
      });
      await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
        status: 'skipped_duplicate',
        finished_at: new Date(),
        attempts: job.attemptsMade + 1,
      });
      logger.warn('dedup', 'near-duplicate reply suppressed (not sent) after failed regeneration');
      return { skipped: true, reason: 'duplicate_suppressed' };
    }

    // Generation reference for the atomic send-time stale guard: the MAX
    // DB-sourced inbound sequence this reply answered (integer, no clock skew).
    const generatedAgainstSeq = enrichedMessages.reduce((max, m) => {
      const seq = Number(m.inbound_seq);
      return Number.isFinite(seq) && seq > max ? seq : max;
    }, Number.NEGATIVE_INFINITY);
    const generatedAgainstSeqValue = Number.isFinite(generatedAgainstSeq) ? generatedAgainstSeq : null;

    // Blocker 1 — REAL escalation BEFORE any customer acknowledgement. Forward the
    // team escalation first and learn whether it truly landed. A stable per-
    // generation key (conversationId + inbound seq) keeps retries idempotent. A
    // genuine enqueue failure throws → the job retries safely (nothing customer-
    // facing has been enqueued yet), never a false "reached the team" promise.
    // ── SHADOW MODE: stop here — no team escalation, no handoff/pause, no send.
    // The contract still runs (as if the handoff were real) so the stored draft
    // is exactly what the customer WOULD have received.
    if (isShadowMode(config)) {
      const wouldHandoff = handoffIntended || Boolean(escalation.ownerMessage);
      let shadowDraft = customerReply;
      try {
        shadowDraft = reconcileSupportReply({
          reply: customerReply, config, escalationEnqueued: wouldHandoff,
          escalationPolicyMatched: escalationPolicyMatched && wouldHandoff, customerText: text,
        }).reply;
      } catch (_) { shadowDraft = buildNeutralAck(); }
      const qa = ai.lastDebug?.qualityGate || {};
      return await finishShadow({
        job, userId, conversation, text, draft: shadowDraft,
        decision: wouldHandoff ? 'handoff' : 'answer',
        audit: {
          model: ai.lastDebug?.model || null,
          fallbackModelUsed: ai.lastDebug?.fallbackModelUsed || null,
          unsupportedClaims: Array.isArray(qa.unsupportedClaims) ? qa.unsupportedClaims.slice(0, 10) : [],
          qualityDecision: qa.decision || null,
          policyMatched: escalationPolicyMatched,
        },
        enrichedMessages, jobStartedAt, logger,
      });
    }

    const escBaseKey = `${conversation.id}-${generatedAgainstSeqValue == null ? (payload.messageId || 'na') : generatedAgainstSeqValue}`;
    let escalationDelivered = false;
    if (escalation.ownerMessage) {
      const escResult = await forwardTeamEscalation({ escalation, config, conversation, userId, text, escBaseKey, logger });
      escalationDelivered = escResult.delivered === true;
    }

    // Human Handoff record (2026-11-26): every handoff is ALSO a tenant-scoped
    // inbox item with its reason + a digest for staff, and (by default) pauses
    // the AI for THIS conversation until a human answers. The inbox is a real
    // destination, so a tenant with no WhatsApp contact still gets a truthful
    // "I'll check and get back to you" (SLA reminders escalate if unattended).
    if (handoffIntended || escalation.ownerMessage) {
      const qa = ai.lastDebug?.qualityGate || {};
      const commerceDown = orderLookup && ['error', 'not_connected', 'identity_mismatch'].includes(orderLookup.status);
      const reason = commerceDown ? HANDOFF_REASONS.COMMERCE_UNAVAILABLE
        : (qa.hardFallback === true || (Array.isArray(qa.unsupportedClaims) && qa.unsupportedClaims.length))
        ? HANDOFF_REASONS.UNVERIFIED_CLAIM
        : (customerRequestedEscalation(text) || detectEscalationIntent(text)) ? HANDOFF_REASONS.CUSTOMER_REQUEST
          : escalationPolicyMatched ? HANDOFF_REASONS.POLICY_RULE
            : HANDOFF_REASONS.AI_ESCALATION;
      const handoff = await openHandoff({
        userId,
        conversationId: conversation.id,
        sender: conversation.sender,
        reason,
        question: text,
        summary: buildConversationDigest(history),
        details: {
          unsupportedClaims: Array.isArray(qa.unsupportedClaims) ? qa.unsupportedClaims.slice(0, 10) : [],
          teamNotified: escalationDelivered,
          contact: escalation.ownerMessage?.contact?.name || null,
        },
        config,
        // Pause the AI only when a human was actually notified (team contact).
        // With the dashboard inbox as the ONLY destination nobody may be
        // watching, so the bot must not go silent for hours (review finding).
        ...(escalationDelivered ? {} : { pausesAi: false }),
      });
      if (handoff.ok && !escalationDelivered) {
        escalationDelivered = true;
        logger.info('handoff', 'no WhatsApp team contact — handoff recorded in the dashboard inbox');
      }
    }

    // Blocker 2 + 6 — the Customer-Service Contract is the LAST deterministic gate:
    // it runs AFTER every regeneration (reopen-guard, semantic dedup, retries) so
    // nothing bypasses it, and it is fail-CLOSED — if it throws, the dangerous draft
    // must NOT continue; we fall back to a neutral acknowledgement that claims
    // neither a solution nor a handoff. escalationEnqueued reflects the REAL result
    // above (not merely that a target resolved), so no ack claims a handoff that did
    // not actually happen.
    try {
      const contract = reconcileSupportReply({
        reply: customerReply,
        config,
        escalationEnqueued: escalationDelivered,
        escalationPolicyMatched: escalationPolicyMatched && escalationDelivered,
        customerText: text,
      });
      if (contract.reply !== customerReply) {
        logger.info('contract', `support contract → ${contract.decision} [${contract.diagnostics.join(',') || 'none'}]`);
        customerReply = contract.reply;
      }
    } catch (contractErr) {
      logger.warn('contract', `support contract failed — fail-closed to neutral ack: ${contractErr.message}`);
      customerReply = buildNeutralAck();
    }

    const replyMessageId = await storeAssistantMessage({
      userId,
      conversationId: conversation.id,
      sender: conversation.sender,
      reply: customerReply,
      jobId: job.id,
      qualityGateAudit: ai.lastDebug?.qualityGate,
      generatedAgainstSeq: generatedAgainstSeqValue,
      replyIntent: ai.lastDebug?.qualityGate?.intent || null,
    });
    const replyDelayMs = resolveReplyDelayMs(config);

    // B1 (anti-duplicate): mark the inbound answered BEFORE enqueue. If the
    // worker is killed (deploy/SIGTERM), loses its BullMQ lock, or the enqueue
    // throws, the inbound must NOT stay 'queued_for_ai' — otherwise a retry or
    // ai-recovery regenerates a SECOND reply with a fresh replyMessageId that
    // escapes the per-replyMessageId dedup guard (the production duplicate).
    await markInboundMessagesAnswered({
      userId,
      conversationId: conversation.id,
      messageIds: enrichedMessages.map(message => message.id),
    });

    await enqueueOutgoingWhatsapp({
      userId,
      tenantId: userId,
      channelId: 'whatsapp',
      customerId: conversation.sender,
      conversationId: conversation.id,
      messageId: payload.messageId,
      providerMessageId: payload.providerMessageId,
      replyMessageId,
      sender: conversation.sender,
      reply: customerReply,
      replyDelayMs,
      replyDelayPreset: config.replyDelayPreset,
      source: 'ai_reply',
      preSendReviewRequired: true,
      handoffAcknowledgement: escalationDelivered,
      generatedAgainstSeq: generatedAgainstSeqValue,
      // The pre-send boundary re-checks grounding with a FRESH tenant config;
      // it must see the same approved knowledge matched now and the verified
      // turn evidence, or a correct answer would be blocked there.
      groundingContext: buildGroundingContext(config, ai.config, text),
    }, {
      jobKey: String(replyMessageId),
      delay: replyDelayMs,
    });
    outgoingEnqueued = true;

    // Fire-and-forget profile extraction. Never awaited, never throws — the
    // helper schedules a setImmediate and swallows every error internally.
    try {
      extractCustomerProfileAsync({
        conversationId: conversation.id,
        userId,
        customerText: text,
      });
    } catch (_profileErr) {
      // defensive: extractAsync itself shouldn't throw, but we guard anyway.
    }

    await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
      status: 'completed',
      finished_at: new Date(),
      attempts: job.attemptsMade + 1,
    });

    return { replyMessageId, queuedForSend: true };
  } catch (err) {
    await markInboundMessageFailed({
      userId: payload.userId,
      conversationId: payload.conversationId,
      messageId: payload.messageId,
      error: err,
    }).catch(() => {});

    // Final-attempt fallback: when BullMQ has exhausted its retries we send a
    // brief reassurance message so the customer isn't left in silence. We
    // mark the job completed (return instead of throw) so BullMQ does not
    // retry — and the deterministic jobKey makes the enqueue idempotent.
    const attempts = Number(job?.attemptsMade) || 0;
    // Follow the queue's REAL attempt budget (QUEUE_JOB_ATTEMPTS), not a
    // hardcoded 3 — otherwise a raised budget sent the fallback mid-retries.
    const maxAttempts = Math.max(1, Number(job?.opts?.attempts) || parseInt(process.env.QUEUE_JOB_ATTEMPTS || '3', 10) || 3);
    const isFinalAttempt = attempts + 1 >= maxAttempts;
    // Anti-duplicate (Path 3): never send the fallback ON TOP of a real reply
    // that was already enqueued this run — that produced "real reply + لحظات من فضلك".
    if (isFinalAttempt && !outgoingEnqueued) {
      try {
        const config = await resolveConfigForAI(payload.userId).catch(() => ({}));
        const fallbackText =
          (config && config.fallbackMessage) ||
          'لحظات من فضلك، نراجع طلبك ونرجعلك بأقرب وقت 🌷';
        const sender = payload.sender || null;
        const fallbackKey = `fallback:${payload.messageId || job?.id || crypto.randomUUID()}`;

        await enqueueOutgoingWhatsapp({
          userId: payload.userId,
          tenantId: payload.userId,
          channelId: payload.channelId || 'whatsapp',
          customerId: payload.customerId || payload.sender,
          conversationId: payload.conversationId,
          messageId: payload.messageId,
          providerMessageId: payload.providerMessageId,
          sender,
          reply: fallbackText,
          source: 'ai_failure_fallback',
          // A fixed, merchant-approved holding text carries no facts. Requiring
          // an LLM pre-send review here made the fallback itself fail during the
          // very AI outage it exists for (send_failed → customer in silence).
          preSendReviewRequired: false,
        }, {
          jobKey: fallbackKey,
        });

        // Retire the WHOLE pending batch, not just payload.messageId (the first
        // message of a debounced batch): otherwise recovery re-ran each sibling
        // and every run sent ANOTHER fallback under a new key during one outage.
        await markConversationBatchFailed({
          userId: payload.userId,
          conversationId: payload.conversationId,
          error: err,
        }).catch(() => {});
        // The questions are NOT answered — put them in front of a human.
        await openHandoff({
          userId: payload.userId,
          conversationId: payload.conversationId,
          sender: payload.sender || '',
          reason: HANDOFF_REASONS.AI_UNAVAILABLE,
          question: String(payload.text || '').slice(0, 500),
          details: { error: String(err?.message || err).slice(0, 300), attempts: attempts + 1 },
          config,
        }).catch(() => {});

        logger.warn('fallback', 'AI exhausted retries — sent ai_failure_fallback', {
          attempts,
          error: err?.message,
        });

        // Best-effort owner notification. The notify service exposes only an
        // SMTP mailer today; if SMTP isn't configured we silently no-op.
        try {
          const { createMailer } = require('../services/notify/mailer');
          const mailer = createMailer();
          const ownerEmail = process.env.OWNER_ALERT_EMAIL || process.env.ADMIN_ALERT_EMAIL;
          if (mailer && ownerEmail) {
            await mailer.sendMail({
              to: ownerEmail,
              subject: 'AI worker exhausted retries — fallback sent',
              text: `userId=${payload.userId}\nconversationId=${payload.conversationId}\nmessageId=${payload.messageId}\nerror=${err?.message || err}`,
            }).catch(() => {});
          }
        } catch (_notifyErr) {
          // notify is best-effort
        }

        await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
          status: 'completed_with_fallback',
          finished_at: new Date(),
          attempts: attempts + 1,
          last_error: err?.message || String(err),
        }).catch(() => {});

        return { fallbackSent: true, source: 'ai_failure_fallback' };
      } catch (fallbackErr) {
        logger.error('fallback', `fallback send failed: ${fallbackErr.message}`);
        // fall through to throw so BullMQ records the failure
      }
    }

    throw err;
  }
}

function createWorker() {
  const connection = createRedisConnection();
  return new Worker(QUEUE_NAMES.aiReplies, processAiReply, {
    connection,
    concurrency: CONCURRENCY,
    limiter: {
      max: RATE_LIMIT_MAX,
      duration: RATE_LIMIT_DURATION_MS,
    },
    lockDuration: LOCK_DURATION_MS,
  });
}

async function main() {
  installProcessSafetyNet({ processName: WORKER_NAME });
  await waitForDatabaseReady({
    logger: {
      warn: (stage, message) => console.warn(`${new Date().toISOString()} [${WORKER_NAME}] [${stage}] ${message}`),
      info: (stage, message) => console.log(`${new Date().toISOString()} [${WORKER_NAME}] [${stage}] ${message}`),
    },
  });

  const worker = createWorker();

  worker.on('completed', async (job, returnvalue) => {
    console.log(`${new Date().toISOString()} [${WORKER_NAME}] completed ${job.id}`);
    // Self-healing follow-up (FIX 1): a message that arrived while this job was
    // `active` would otherwise be stranded (singleton jobId no-op). The job is
    // in `completed` state here, so a fresh enqueue's ensureReusableQueueJobId
    // will remove it and the add will succeed. Never crash the worker.
    //
    // Skip the follow-up when the job SKIPPED work (escalation mute / no quota):
    // those paths intentionally leave the inbound rows `queued_for_ai` without
    // answering them, so re-enqueueing here would spin a tight loop for the
    // whole mute window. The slower ai-recovery loop (60s) still reprocesses
    // them once the skip condition clears.
    if (returnvalue && returnvalue.skipped) return;
    try {
      const data = job?.data || {};
      // Use the SAME per-merchant grouping window for the follow-up re-enqueue
      // as the initial ingest. Load the config cheaply with fail-open: a missing
      // config falls back to the global default debounce.
      const followupCfg = await resolveConfigForAI(data.userId).catch(() => ({}));
      const result = await enqueueFollowupIfPending({
        userId: data.userId,
        conversationId: data.conversationId,
        debounceMs: resolveDebounceMs(followupCfg),
      });
      if (result.enqueued) {
        console.log(
          `${new Date().toISOString()} [${WORKER_NAME}] re-enqueued follow-up for conversation=${data.conversationId} (${result.pending} pending)`,
        );
      }
    } catch (err) {
      console.warn(
        `${new Date().toISOString()} [${WORKER_NAME}] follow-up enqueue failed for ${job?.id}: ${err.message}`,
      );
    }
  });

  worker.on('failed', async (job, err) => {
    console.error(`${new Date().toISOString()} [${WORKER_NAME}] failed ${job?.id}: ${err.message}`);
    if (job?.id) {
      await updateJobStatus(QUEUE_NAMES.aiReplies, job.id, {
        status: 'failed',
        last_error: err.message,
        attempts: job.attemptsMade,
      }).catch(() => {});
    }
  });

  const shutdown = async (signal) => {
    console.log(`${new Date().toISOString()} [${WORKER_NAME}] ${signal} shutdown`);
    await worker.close();
    await db.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error(`${new Date().toISOString()} [${WORKER_NAME}] fatal: ${err.stack || err.message}`);
    await db.close().catch(() => {});
    process.exit(1);
  });
}

module.exports = {
  CONCURRENCY,
  LOCK_DURATION_MS,
  buildCombinedInboundText,
  createWorker,
  enqueueFollowupIfPending,
  enrichInboundMessagesWithMedia,
  sendInstantAutoReply,
  getConversationEscalationStats,
  getPendingEscalation,
  isConversationEscalationMuted,
  isTransientDatabaseError,
  loadPendingInboundMessages,
  loadRecentAssistantReplies,
  markInboundMessageFailed,
  markInboundMessagesShadowed,
  buildGroundingContext,
  markConversationBatchFailed,
  markInboundMessagesAnswered,
  markConversationMessagesAutoReplyDisabled,
  markConversationMessagesMutedSkipped,
  messagesCoveredByTriggers,
  markInboundMessagesQuotaExceeded,
  recentCustomerContext,
  storeAssistantMessage,
  processAiReply,
  waitForDatabaseReady,
};
