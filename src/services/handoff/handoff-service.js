'use strict';

/**
 * Human Handoff — the platform's single record of "this conversation needs a
 * human" (2026-11-26 rebuild). Multi-tenant: EVERY statement is scoped by
 * user_id (the tenant) and conversation_id; nothing is hardcoded per store.
 *
 * Lifecycle:
 *   open      → created when the bot cannot answer safely (knowledge gap,
 *               unverified claim, customer asked for a human, policy rule, AI
 *               unavailable, unanswered message expired). If `pauses_ai`, the
 *               AI is paused for that conversation ONLY (reuses the existing
 *               conversations.escalated_until gate that the AI worker AND the
 *               transport boundary already honour), until a staff member
 *               answers — bounded by a per-tenant safety cap.
 *   answered  → a human replied to the customer (phone / dashboard / group
 *               relay). AI stays paused (the owner-pause window applies).
 *   resolved  → staff closed it (dashboard) or the team's relayed answer was
 *               delivered. The AI pause set BY THE HANDOFF is lifted.
 *   dismissed → closed without action.
 *
 * At most ONE open handoff per conversation (partial unique index) — repeated
 * triggers append to the same record instead of spamming staff.
 */

const db = require('../../db/client');

const REASONS = Object.freeze({
  KNOWLEDGE_GAP: 'knowledge_gap',           // the bot does not have the information
  UNVERIFIED_CLAIM: 'unverified_claim',     // the draft stated a fact no approved source supports
  CUSTOMER_REQUEST: 'customer_request',     // the customer asked for a human
  POLICY_RULE: 'policy_rule',               // a tenant escalation rule matched
  AI_ESCALATION: 'ai_escalation',           // the model decided to escalate
  AI_UNAVAILABLE: 'ai_unavailable',         // the AI provider failed after retries + backup
  UNANSWERED_EXPIRED: 'unanswered_expired', // a customer message was never answered in time
  COMMERCE_UNAVAILABLE: 'commerce_unavailable', // store system (e.g. Salla) could not be reached
  MANUAL: 'manual',                         // a staff member took over from the dashboard
});

const REASON_LABELS_AR = Object.freeze({
  knowledge_gap: 'معلومة غير متوفرة لدى البوت',
  unverified_claim: 'رد يحتوي معلومة غير موثّقة (تم إيقافه)',
  customer_request: 'العميل طلب التحدث مع موظف',
  policy_rule: 'قاعدة تحويل من إعدادات المتجر',
  ai_escalation: 'البوت قرر التحويل',
  ai_unavailable: 'تعطّل الذكاء الاصطناعي',
  unanswered_expired: 'رسالة لم يُرد عليها في الوقت',
  commerce_unavailable: 'تعذّر الوصول لنظام المتجر',
  manual: 'تدخل يدوي من الموظف',
});

const STATUSES = new Set(['open', 'answered', 'resolved', 'dismissed']);

function clampText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Per-tenant knobs (all optional, safe defaults; no env dependency).
function handoffSettings(config = {}) {
  const pauseHours = Number(config.handoffMaxPauseHours);
  const slaMinutes = Number(config.handoffSlaMinutes);
  return {
    pausesAi: config.handoffPausesAi !== false,
    maxPauseHours: Number.isFinite(pauseHours) && pauseHours > 0 ? Math.min(pauseHours, 168) : 24,
    slaMinutes: Number.isFinite(slaMinutes) && slaMinutes > 0 ? Math.min(slaMinutes, 24 * 60) : 30,
  };
}

/** Which reasons pause the AI by default (when the tenant allows pausing). */
function reasonPausesAi(reason) {
  return [
    REASONS.KNOWLEDGE_GAP, REASONS.UNVERIFIED_CLAIM, REASONS.CUSTOMER_REQUEST,
    REASONS.POLICY_RULE, REASONS.AI_ESCALATION, REASONS.COMMERCE_UNAVAILABLE, REASONS.MANUAL,
  ].includes(reason);
}

/**
 * Open (or extend) the conversation's handoff. Idempotent per conversation:
 * when one is already open the new question is appended and the existing
 * record returned (`created:false`). Never throws to the reply pipeline
 * unless `strict` is set — callers decide whether a failed record is fatal.
 */
async function openHandoff({
  database = db,
  userId,
  conversationId,
  sender = '',
  channelId = 'whatsapp',
  reason,
  question = '',
  summary = '',
  details = {},
  pausesAi,
  config = {},
  strict = false,
} = {}) {
  if (!userId || !conversationId || !reason) {
    if (strict) throw new Error('openHandoff: userId, conversationId and reason are required');
    return { ok: false, created: false };
  }
  if (!database?.isConfigured?.()) return { ok: false, created: false };
  const settings = handoffSettings(config);
  const pause = (pausesAi ?? reasonPausesAi(reason)) && settings.pausesAi;
  const q = clampText(question, 1000);
  const s = clampText(summary, 1000);
  try {
    const inserted = await database.query(
      `INSERT INTO conversation_handoffs
         (user_id, conversation_id, channel_id, sender, reason, question, summary, details, pauses_ai)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       ON CONFLICT (user_id, conversation_id) WHERE status = 'open'
       DO UPDATE SET
         question = CASE
           WHEN conversation_handoffs.question = '' THEN EXCLUDED.question
           WHEN EXCLUDED.question = '' OR position(EXCLUDED.question in conversation_handoffs.question) > 0 THEN conversation_handoffs.question
           ELSE left(conversation_handoffs.question || ' | ' || EXCLUDED.question, 2000)
         END,
         summary = CASE WHEN EXCLUDED.summary = '' THEN conversation_handoffs.summary ELSE EXCLUDED.summary END,
         pauses_ai = conversation_handoffs.pauses_ai OR EXCLUDED.pauses_ai,
         updated_at = NOW()
       RETURNING id, (xmax = 0) AS created, pauses_ai`,
      [userId, conversationId, channelId, clampText(sender, 200), reason, q, s, JSON.stringify(details || {}), pause],
    );
    const row = inserted.rows[0] || {};
    if (pause) {
      // Reuse the platform's existing per-conversation pause gate. GREATEST
      // never SHORTENS a longer pause the owner already set.
      await database.query(
        `UPDATE conversations
            SET escalated_until = GREATEST(COALESCE(escalated_until, NOW()), NOW() + ($3 * INTERVAL '1 hour'))
          WHERE id = $1 AND user_id = $2`,
        [conversationId, userId, settings.maxPauseHours],
      );
    }
    return { ok: true, id: row.id, created: row.created === true, pausesAi: row.pauses_ai === true };
  } catch (err) {
    if (strict) throw err;
    return { ok: false, created: false, error: err.message };
  }
}

/**
 * A human replied to the customer (phone, dashboard or group relay). Marks the
 * open handoff `answered`; does NOT lift the pause (the owner is talking).
 */
async function markHandoffAnswered({ database = db, userId, conversationId, by = 'staff', answer = '' } = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return { updated: 0 };
  const r = await database.query(
    `UPDATE conversation_handoffs
        SET status = 'answered', answered_at = NOW(), updated_at = NOW(),
            resolved_by = $3, staff_answer = CASE WHEN $4 = '' THEN staff_answer ELSE $4 END
      WHERE user_id = $1 AND conversation_id = $2 AND status = 'open'`,
    [userId, conversationId, clampText(by, 120), clampText(answer, 2000)],
  );
  return { updated: r.rowCount || 0 };
}

/**
 * Close the conversation's open/answered handoff and (by default) hand the
 * conversation back to the AI by lifting the pause the handoff imposed.
 */
async function resolveHandoff({
  database = db, userId, conversationId, handoffId = null, by = 'staff', answer = '', resumeAi = true, status = 'resolved',
} = {}) {
  if (!userId || (!conversationId && !handoffId) || !database?.isConfigured?.()) return { updated: 0 };
  const finalStatus = status === 'dismissed' ? 'dismissed' : 'resolved';
  const r = await database.query(
    `UPDATE conversation_handoffs
        SET status = $5, resolved_at = NOW(), updated_at = NOW(), resolved_by = $3,
            staff_answer = CASE WHEN $4 = '' THEN staff_answer ELSE $4 END
      WHERE user_id = $1
        AND status IN ('open', 'answered')
        AND (($2::uuid IS NOT NULL AND conversation_id = $2::uuid) OR ($6::bigint IS NOT NULL AND id = $6::bigint))
      RETURNING id, conversation_id, pauses_ai`,
    [userId, conversationId || null, clampText(by, 120), clampText(answer, 2000), finalStatus, handoffId],
  );
  if (resumeAi) {
    const convIds = [...new Set(r.rows.filter(row => row.pauses_ai).map(row => row.conversation_id))];
    for (const convId of convIds) {
      await database.query(
        `UPDATE conversations SET escalated_until = NULL WHERE id = $1 AND user_id = $2 AND ai_disabled IS NOT TRUE`,
        [convId, userId],
      );
    }
  }
  return { updated: r.rowCount || 0, ids: r.rows.map(row => row.id) };
}

/**
 * A human answered the customer. Records it on the open handoff (answered, or
 * resolved when `resolve`), and proposes the answer as a knowledge candidate
 * (PENDING review — never used by the AI until approved). Best-effort: never
 * throws into the message path.
 */
async function recordHumanAnswer({
  database = db, userId, conversationId, answer = '', by = 'staff', resolve = false,
} = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return { handoffId: null };
  // Shadow mode: every human answer is compared with the pending AI draft.
  try {
    const { linkHumanReplyToShadow } = require('../shadow/shadow-mode');
    await linkHumanReplyToShadow({ database, userId, conversationId, humanReply: answer });
  } catch (_err) { /* comparison is best-effort */ }
  try {
    const open = await database.query(
      `SELECT id, question FROM conversation_handoffs
        WHERE user_id = $1 AND conversation_id = $2 AND status IN ('open', 'answered')
        ORDER BY created_at DESC LIMIT 1`,
      [userId, conversationId],
    );
    const handoff = open.rows[0];
    if (!handoff) return { handoffId: null };
    if (resolve) await resolveHandoff({ database, userId, conversationId, by, answer });
    else await markHandoffAnswered({ database, userId, conversationId, by, answer });
    let candidate = { proposed: false };
    if (String(answer || '').trim() && String(handoff.question || '').trim()) {
      const { proposeCandidate } = require('./knowledge-candidates');
      candidate = await proposeCandidate({
        database, userId, question: handoff.question, answer, source: by, handoffId: handoff.id, conversationId,
      });
    }
    return { handoffId: handoff.id, candidate };
  } catch (_err) {
    return { handoffId: null };
  }
}

/** Dashboard inbox: conversations that need a human, newest first. Tenant-scoped. */
async function listHandoffs({ database = db, userId, status = 'active', limit = 100 } = {}) {
  if (!userId || !database?.isConfigured?.()) return [];
  const statuses = status === 'active' ? ['open', 'answered']
    : String(status).split(',').map(s => s.trim()).filter(s => STATUSES.has(s));
  const r = await database.query(
    `SELECT h.id, h.conversation_id, h.channel_id, h.sender, h.reason, h.question, h.summary,
            h.status, h.pauses_ai, h.created_at, h.updated_at, h.answered_at, h.resolved_at,
            h.resolved_by, h.staff_answer, h.sla_reminded_at,
            c.phone_number, p.name AS customer_name, c.escalated_until, c.ai_disabled
       FROM conversation_handoffs h
       LEFT JOIN conversations c ON c.id = h.conversation_id AND c.user_id = h.user_id
       LEFT JOIN customer_profiles p ON p.conversation_id = h.conversation_id AND p.user_id = h.user_id AND p.channel_id = h.channel_id
      WHERE h.user_id = $1 AND h.status = ANY($2::text[])
      ORDER BY h.created_at DESC
      LIMIT $3`,
    [userId, statuses.length ? statuses : ['open'], Math.max(1, Math.min(500, Number(limit) || 100))],
  );
  return r.rows.map(row => ({ ...row, reason_label: REASON_LABELS_AR[row.reason] || row.reason }));
}

/** Open handoffs that waited past their tenant SLA and were not reminded in the last SLA window. */
async function findOverdueHandoffs({ database = db, defaultSlaMinutes = 30, limit = 200 } = {}) {
  if (!database?.isConfigured?.()) return [];
  const r = await database.query(
    `SELECT h.id, h.user_id, h.conversation_id, h.sender, h.reason, h.question, h.created_at, h.sla_reminded_at,
            COALESCE(CASE WHEN (b.config->>'handoffSlaMinutes') ~ '^[0-9]{1,5}$' THEN (b.config->>'handoffSlaMinutes')::int END, $1) AS sla_minutes
       FROM conversation_handoffs h
       LEFT JOIN bot_configs b ON b.user_id = h.user_id
      WHERE h.status = 'open'
        AND h.created_at < NOW() - (COALESCE(CASE WHEN (b.config->>'handoffSlaMinutes') ~ '^[0-9]{1,5}$' THEN (b.config->>'handoffSlaMinutes')::int END, $1) * INTERVAL '1 minute')
        AND (h.sla_reminded_at IS NULL
             OR h.sla_reminded_at < NOW() - (COALESCE(CASE WHEN (b.config->>'handoffSlaMinutes') ~ '^[0-9]{1,5}$' THEN (b.config->>'handoffSlaMinutes')::int END, $1) * INTERVAL '1 minute'))
      ORDER BY h.created_at ASC
      LIMIT $2`,
    [defaultSlaMinutes, limit],
  );
  return r.rows;
}

async function markSlaReminded({ database = db, userId, handoffId } = {}) {
  if (!userId || !handoffId || !database?.isConfigured?.()) return { updated: 0 };
  const r = await database.query(
    `UPDATE conversation_handoffs SET sla_reminded_at = NOW(), sla_reminder_count = sla_reminder_count + 1
      WHERE id = $1 AND user_id = $2 AND status = 'open'`,
    [handoffId, userId],
  );
  return { updated: r.rowCount || 0 };
}

/** Per-conversation manual AI switch (dashboard). Tenant-scoped. */
async function setConversationAi({ database = db, userId, conversationId, enabled } = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return { updated: 0 };
  const r = await database.query(
    `UPDATE conversations
        SET ai_disabled = $3,
            -- Disabled → also hold the shared pause gate (shows in the paused
            -- list; every existing gate honours it). A finite far date, never
            -- 'infinity' (the paused-list minute arithmetic casts to int).
            escalated_until = CASE WHEN $3 THEN NOW() + INTERVAL '10 years' ELSE NULL END
      WHERE id = $1 AND user_id = $2`,
    [conversationId, userId, !enabled],
  );
  return { updated: r.rowCount || 0 };
}

async function isConversationAiDisabled({ database = db, userId, conversationId } = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return false;
  try {
    const r = await database.query(
      `SELECT ai_disabled FROM conversations WHERE id = $1 AND user_id = $2`,
      [conversationId, userId],
    );
    return r.rows[0]?.ai_disabled === true;
  } catch (_err) {
    return false; // pre-migration database: column missing → feature inactive
  }
}

/** Plain-text staff summary of the last turns (no internal ids), for notifications and the inbox. */
function buildConversationDigest(history = [], { maxTurns = 6, maxChars = 600 } = {}) {
  const turns = (Array.isArray(history) ? history : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
    .slice(-maxTurns)
    .map(m => `${m.role === 'user' ? 'العميل' : 'البوت'}: ${clampText(m.content, 160)}`);
  const text = turns.join('\n');
  return text.length > maxChars ? `…${text.slice(-maxChars)}` : text;
}

module.exports = {
  REASONS,
  REASON_LABELS_AR,
  handoffSettings,
  reasonPausesAi,
  openHandoff,
  markHandoffAnswered,
  recordHumanAnswer,
  resolveHandoff,
  listHandoffs,
  findOverdueHandoffs,
  markSlaReminded,
  setConversationAi,
  isConversationAiDisabled,
  buildConversationDigest,
};
