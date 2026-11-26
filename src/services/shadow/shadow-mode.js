'use strict';

/**
 * Shadow Mode (2026-11-26 rebuild) — the AI reads customer messages and runs
 * the FULL reply pipeline (prompt, grounding, quality gate, contract) but
 * NOTHING is sent and no side effect fires (no team escalation, no pause).
 * The draft is stored for staff; when a human then answers the customer, the
 * human reply is linked to the pending draft and an automatic similarity score
 * is computed. Staff can also grade each draft (good / bad). This is the safe
 * pre-launch measurement the owner asked for before turning replies on.
 *
 * Per tenant: config.aiMode = 'shadow' (default 'live'). Tenant-scoped SQL only.
 */

const db = require('../../db/client');

const LINK_WINDOW_HOURS = 6;
const VERDICTS = new Set(['good', 'bad', 'match', 'differs']);

function isShadowMode(config = {}) {
  return String(config?.aiMode || '').trim().toLowerCase() === 'shadow';
}

function normalizeForSimilarity(text) {
  return String(text || '')
    .replace(/\[تحويل:[^\]]*\]/g, ' ')
    .replace(/[ًٌٍَُِّْـ]/g, '')
    .replace(/[إأآا]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function trigrams(text) {
  const t = ` ${normalizeForSimilarity(text)} `;
  const out = new Set();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
}

/** Character-trigram Jaccard similarity in [0,1] (dialect/spelling tolerant). */
function textSimilarity(a, b) {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

// Numbers are where a "similar-looking" draft can still be dangerously wrong:
// if the draft states a number the human did not, it never counts as a match.
function numbersOf(text) {
  return new Set((normalizeForSimilarity(text).match(/\d+(?:\.\d+)?/g) || []));
}

function autoVerdict(draft, humanReply) {
  const sim = textSimilarity(draft, humanReply);
  const dn = numbersOf(draft);
  const hn = numbersOf(humanReply);
  const conflictingNumbers = [...dn].some(n => !hn.has(n)) && hn.size > 0;
  return { similarity: Math.round(sim * 1000) / 1000, verdict: (!conflictingNumbers && sim >= 0.35) ? 'match' : 'differs' };
}

async function recordShadowDraft({
  database = db, userId, conversationId, channelId = 'whatsapp', customerText = '', draft = '',
  decision = 'answer', audit = {}, latencyMs = null,
} = {}) {
  if (!userId || !conversationId || !database?.isConfigured?.()) return { id: null };
  const r = await database.query(
    `INSERT INTO ai_shadow_drafts (user_id, conversation_id, channel_id, customer_text, draft, decision, audit, latency_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING id`,
    [userId, conversationId, channelId, String(customerText).slice(0, 4000), String(draft).slice(0, 4000),
      String(decision).slice(0, 40), JSON.stringify(audit || {}), Number.isFinite(latencyMs) ? Math.round(latencyMs) : null],
  );
  return { id: r.rows[0]?.id || null };
}

/** Attach the human's actual reply to the latest pending draft of this conversation. */
async function linkHumanReplyToShadow({ database = db, userId, conversationId, humanReply } = {}) {
  const reply = String(humanReply || '').trim();
  if (!userId || !conversationId || !reply || !database?.isConfigured?.()) return { linked: false };
  try {
    const pending = await database.query(
      `SELECT id, draft FROM ai_shadow_drafts
        WHERE user_id = $1 AND conversation_id = $2 AND human_reply IS NULL
          AND created_at > NOW() - ($3 * INTERVAL '1 hour')
        ORDER BY created_at DESC LIMIT 1`,
      [userId, conversationId, LINK_WINDOW_HOURS],
    );
    const row = pending.rows[0];
    if (!row) return { linked: false };
    const { similarity, verdict } = autoVerdict(row.draft, reply);
    await database.query(
      `UPDATE ai_shadow_drafts
          SET human_reply = $3, human_replied_at = NOW(), similarity = $4, verdict = COALESCE(verdict, $5)
        WHERE id = $1 AND user_id = $2`,
      [row.id, userId, reply.slice(0, 4000), similarity, verdict],
    );
    return { linked: true, id: row.id, similarity, verdict };
  } catch (_err) {
    return { linked: false };
  }
}

async function setShadowVerdict({ database = db, userId, draftId, verdict } = {}) {
  if (!userId || !draftId || !VERDICTS.has(verdict) || !database?.isConfigured?.()) return { updated: 0 };
  const r = await database.query(
    `UPDATE ai_shadow_drafts SET verdict = $3 WHERE id = $1 AND user_id = $2`,
    [draftId, userId, verdict],
  );
  return { updated: r.rowCount || 0 };
}

async function listShadowDrafts({ database = db, userId, limit = 100 } = {}) {
  if (!userId || !database?.isConfigured?.()) return [];
  const r = await database.query(
    `SELECT d.id, d.conversation_id, d.customer_text, d.draft, d.decision, d.audit, d.human_reply,
            d.human_replied_at, d.similarity, d.verdict, d.latency_ms, d.created_at, c.sender, c.phone_number
       FROM ai_shadow_drafts d
       LEFT JOIN conversations c ON c.id = d.conversation_id AND c.user_id = d.user_id
      WHERE d.user_id = $1
      ORDER BY d.created_at DESC
      LIMIT $2`,
    [userId, Math.max(1, Math.min(500, Number(limit) || 100))],
  );
  return r.rows;
}

async function shadowStats({ database = db, userId, days = 14 } = {}) {
  if (!userId || !database?.isConfigured?.()) return null;
  const r = await database.query(
    `SELECT COUNT(*)::int AS drafts,
            COUNT(*) FILTER (WHERE human_reply IS NOT NULL)::int AS compared,
            COUNT(*) FILTER (WHERE verdict IN ('match', 'good'))::int AS agreed,
            COUNT(*) FILTER (WHERE verdict IN ('differs', 'bad'))::int AS disagreed,
            COUNT(*) FILTER (WHERE decision = 'handoff')::int AS would_handoff,
            ROUND(AVG(similarity)::numeric, 3)::float AS avg_similarity,
            ROUND(AVG(latency_ms))::int AS avg_latency_ms
       FROM ai_shadow_drafts
      WHERE user_id = $1 AND created_at > NOW() - ($2 * INTERVAL '1 day')`,
    [userId, Math.max(1, Math.min(90, Number(days) || 14))],
  );
  return r.rows[0] || null;
}

module.exports = {
  isShadowMode,
  textSimilarity,
  autoVerdict,
  recordShadowDraft,
  linkHumanReplyToShadow,
  setShadowVerdict,
  listShadowDrafts,
  shadowStats,
};
