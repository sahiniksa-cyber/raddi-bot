'use strict';

/**
 * AI quality dashboard metrics (2026-11-26 rebuild). Every number is computed
 * from stored data for ONE tenant (user_id) over a window — no estimates.
 *
 *   conversations        conversations with a customer message in the window
 *   aiResolved           of those: the AI answered and NO handoff was opened
 *   handedOff            conversations with a handoff opened in the window (+ by reason)
 *   unanswered           the latest questions the bot could not answer (handoff questions)
 *   corrected            AI replies the safety layers had to repair / block
 *   responseTime         AI processing time (inbound → reply ready) and time to
 *                        delivery (inbound → sent, includes the tenant's human-like delay)
 *   cost                 AI spend (ai_usage)
 *   errors               AI failures / send failures
 *   shadow               shadow-mode agreement with human replies
 *   quality              staff grades (good/bad) on shadow drafts
 */

const db = require('../../db/client');
const { REASON_LABELS_AR } = require('../handoff/handoff-service');

function clampDays(days) {
  const n = Number(days);
  return Number.isFinite(n) ? Math.max(1, Math.min(90, Math.round(n))) : 7;
}

function pct(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

async function computeQualityMetrics({ database = db, userId, days = 7 } = {}) {
  if (!userId || !database?.isConfigured?.()) return null;
  const d = clampDays(days);
  const q = (sql, params = []) => database.query(sql, [userId, d, ...params]);
  const WINDOW = `NOW() - ($2 * INTERVAL '1 day')`;

  const [convs, resolved, handoffs, byReason, unanswered, corrected, timing, cost, errors, shadowRow] = await Promise.all([
    q(`SELECT COUNT(DISTINCT conversation_id)::int AS n
         FROM messages WHERE user_id = $1 AND direction = 'inbound' AND created_at > ${WINDOW}`),
    q(`SELECT COUNT(DISTINCT m.conversation_id)::int AS n
         FROM messages m
        WHERE m.user_id = $1 AND m.direction = 'inbound' AND m.status = 'answered_by_ai' AND m.created_at > ${WINDOW}
          AND NOT EXISTS (SELECT 1 FROM conversation_handoffs h
                           WHERE h.user_id = m.user_id AND h.conversation_id = m.conversation_id AND h.created_at > ${WINDOW})`),
    q(`SELECT COUNT(DISTINCT conversation_id)::int AS conversations, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'open')::int AS open,
              COUNT(*) FILTER (WHERE status = 'open' AND sla_reminder_count > 0)::int AS overdue,
              ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(answered_at, resolved_at) - created_at))) FILTER (WHERE COALESCE(answered_at, resolved_at) IS NOT NULL))::int AS avg_human_response_s
         FROM conversation_handoffs WHERE user_id = $1 AND created_at > ${WINDOW}`),
    q(`SELECT reason, COUNT(*)::int AS n FROM conversation_handoffs
        WHERE user_id = $1 AND created_at > ${WINDOW} GROUP BY reason ORDER BY n DESC`),
    q(`SELECT question, reason, created_at, status FROM conversation_handoffs
        WHERE user_id = $1 AND created_at > ${WINDOW} AND reason IN ('knowledge_gap', 'unverified_claim', 'ai_escalation', 'commerce_unavailable')
          AND question <> ''
        ORDER BY created_at DESC LIMIT 20`),
    q(`SELECT COUNT(*)::int AS ai_replies,
              COUNT(*) FILTER (WHERE raw_payload->'qualityGate'->>'decision' IN ('repair', 'clarify', 'escalate'))::int AS repaired,
              COUNT(*) FILTER (WHERE (raw_payload->'qualityGate'->>'hardFallback')::boolean IS TRUE)::int AS blocked_unverified
         FROM messages
        WHERE user_id = $1 AND direction = 'outbound' AND role = 'assistant'
          AND raw_payload ? 'qualityGate' AND created_at > ${WINDOW}`),
    q(`SELECT ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY ready_s))::int AS p50_ready_s,
              ROUND(percentile_cont(0.9) WITHIN GROUP (ORDER BY ready_s))::int AS p90_ready_s,
              ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY sent_s))::int AS p50_sent_s,
              ROUND(percentile_cont(0.9) WITHIN GROUP (ORDER BY sent_s))::int AS p90_sent_s,
              COUNT(*)::int AS samples
         FROM (
           SELECT EXTRACT(EPOCH FROM (a.created_at - i.created_at)) AS ready_s,
                  EXTRACT(EPOCH FROM ((a.raw_payload->>'sentAt')::timestamptz - i.created_at)) AS sent_s
             FROM messages a
             JOIN LATERAL (
               SELECT created_at FROM messages i
                WHERE i.user_id = a.user_id AND i.conversation_id = a.conversation_id
                  AND i.direction = 'inbound' AND i.created_at <= a.created_at
                ORDER BY i.created_at DESC LIMIT 1
             ) i ON TRUE
            WHERE a.user_id = $1 AND a.direction = 'outbound' AND a.role = 'assistant'
              AND a.raw_payload ? 'qualityGate' AND a.created_at > ${WINDOW}
         ) t`),
    q(`SELECT COALESCE(SUM(cost_usd), 0)::float AS usd, COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens, COUNT(*)::int AS calls
         FROM ai_usage WHERE user_id = $1 AND created_at > ${WINDOW}`),
    q(`SELECT COUNT(*) FILTER (WHERE direction = 'inbound' AND status = 'ai_failed')::int AS ai_failed,
              COUNT(*) FILTER (WHERE direction = 'outbound' AND status IN ('send_failed', 'failed'))::int AS send_failed
         FROM messages WHERE user_id = $1 AND created_at > ${WINDOW}`),
    q(`SELECT COUNT(*)::int AS drafts,
              COUNT(*) FILTER (WHERE human_reply IS NOT NULL)::int AS compared,
              COUNT(*) FILTER (WHERE verdict IN ('match', 'good'))::int AS agreed,
              COUNT(*) FILTER (WHERE verdict = 'good')::int AS graded_good,
              COUNT(*) FILTER (WHERE verdict = 'bad')::int AS graded_bad,
              COUNT(*) FILTER (WHERE decision = 'handoff')::int AS would_handoff
         FROM ai_shadow_drafts WHERE user_id = $1 AND created_at > ${WINDOW}`),
  ]);

  const conversations = convs.rows[0]?.n || 0;
  const aiResolved = resolved.rows[0]?.n || 0;
  const h = handoffs.rows[0] || {};
  const c = corrected.rows[0] || {};
  const s = shadowRow.rows[0] || {};
  const graded = (s.graded_good || 0) + (s.graded_bad || 0);

  return {
    windowDays: d,
    conversations,
    aiResolved,
    aiResolvedRate: pct(aiResolved, conversations),
    handedOff: h.conversations || 0,
    handoffRate: pct(h.conversations || 0, conversations),
    handoffsOpen: h.open || 0,
    handoffsOverdue: h.overdue || 0,
    avgHumanResponseSeconds: h.avg_human_response_s ?? null,
    handoffsByReason: byReason.rows.map(r => ({ reason: r.reason, label: REASON_LABELS_AR[r.reason] || r.reason, count: r.n })),
    unansweredQuestions: unanswered.rows.map(r => ({
      question: r.question, reason: r.reason, label: REASON_LABELS_AR[r.reason] || r.reason, at: r.created_at, status: r.status,
    })),
    aiReplies: c.ai_replies || 0,
    correctedReplies: c.repaired || 0,
    blockedUnverified: c.blocked_unverified || 0,
    correctedRate: pct(c.repaired || 0, c.ai_replies || 0),
    responseTime: timing.rows[0] || {},
    cost: cost.rows[0] || { usd: 0, input_tokens: 0, output_tokens: 0, calls: 0 },
    errors: errors.rows[0] || { ai_failed: 0, send_failed: 0 },
    shadow: {
      drafts: s.drafts || 0,
      compared: s.compared || 0,
      agreementRate: pct(s.agreed || 0, s.compared || 0),
      wouldHandoff: s.would_handoff || 0,
    },
    quality: {
      graded,
      goodRate: pct(s.graded_good || 0, graded),
    },
  };
}

module.exports = { computeQualityMetrics };
