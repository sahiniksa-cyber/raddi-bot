'use strict';

/**
 * Knowledge candidates — a staff answer becomes store knowledge ONLY after a
 * human reviews and approves it (2026-11-26 rebuild). Tenant-scoped.
 *
 *   proposeCandidate()  ← a handoff resolved with a staff answer (group relay,
 *                          dashboard reply, owner phone reply)
 *   reviewCandidate()   ← the merchant approves (optionally edits) / rejects
 *   loadApprovedKnowledge() → entries the knowledge retrieval may use
 *
 * Approved entries are written to the existing `learned_replies` table with
 * status 'approved' (distinct from the auto-harvested, UNreviewed 'active'
 * rows, whose injection stays behind LEARNED_REPLIES_INJECTION_ENABLED).
 */

const db = require('../../db/client');
const { normalizeQuestion } = require('../learning/owner-reply-learner');

const MAX_APPROVED = 200;

function clean(value, max) {
  return String(value || '').replace(/\[تحويل:[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

async function proposeCandidate({
  database = db, userId, question, answer, source = 'handoff', handoffId = null, conversationId = null,
} = {}) {
  const q = clean(question, 1000);
  const a = clean(answer, 2000);
  if (!userId || q.length < 3 || a.length < 2 || !database?.isConfigured?.()) return { proposed: false };
  // Do not queue the same pending Q twice for the same tenant.
  const dup = await database.query(
    `SELECT id FROM knowledge_candidates WHERE user_id = $1 AND status = 'pending' AND question = $2 LIMIT 1`,
    [userId, q],
  );
  if (dup.rows.length) return { proposed: false, duplicate: true, id: dup.rows[0].id };
  const r = await database.query(
    `INSERT INTO knowledge_candidates (user_id, question, answer, source, handoff_id, conversation_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [userId, q, a, clean(source, 40) || 'handoff', handoffId, conversationId],
  );
  return { proposed: true, id: r.rows[0]?.id };
}

async function listCandidates({ database = db, userId, status = 'pending', limit = 100 } = {}) {
  if (!userId || !database?.isConfigured?.()) return [];
  const r = await database.query(
    `SELECT id, question, answer, source, handoff_id, conversation_id, status, created_at, reviewed_at, reviewed_by
       FROM knowledge_candidates
      WHERE user_id = $1 AND status = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [userId, ['pending', 'approved', 'rejected'].includes(status) ? status : 'pending', Math.max(1, Math.min(500, Number(limit) || 100))],
  );
  return r.rows;
}

/**
 * Approve (optionally with an edited question/answer) or reject. Approval
 * upserts the pair into learned_replies as status 'approved' — the newest
 * approved answer for the same normalized question WINS (recency + human
 * review = highest authority among learned knowledge).
 */
async function reviewCandidate({
  database = db, userId, candidateId, approve, question, answer, reviewer = 'merchant',
} = {}) {
  if (!userId || !candidateId || !database?.isConfigured?.()) return { updated: 0 };
  const current = await database.query(
    `SELECT id, question, answer, conversation_id FROM knowledge_candidates WHERE id = $1 AND user_id = $2 AND status = 'pending'`,
    [candidateId, userId],
  );
  const row = current.rows[0];
  if (!row) return { updated: 0 };
  if (!approve) {
    await database.query(
      `UPDATE knowledge_candidates SET status = 'rejected', reviewed_at = NOW(), reviewed_by = $3 WHERE id = $1 AND user_id = $2`,
      [candidateId, userId, clean(reviewer, 120)],
    );
    return { updated: 1, status: 'rejected' };
  }
  const q = clean(question || row.question, 1000);
  const a = clean(answer || row.answer, 2000);
  if (q.length < 3 || a.length < 2) return { updated: 0, error: 'empty' };
  const normalized = normalizeQuestion(q) || q;
  await database.query(
    `INSERT INTO learned_replies (user_id, question, answer, normalized_question, source_conversation_id, status)
     VALUES ($1, $2, $3, $4, $5, 'approved')
     ON CONFLICT (user_id, normalized_question)
     DO UPDATE SET question = EXCLUDED.question, answer = EXCLUDED.answer, status = 'approved', created_at = NOW()`,
    [userId, q, a, normalized, row.conversation_id || null],
  );
  await database.query(
    `UPDATE knowledge_candidates SET status = 'approved', question = $3, answer = $4, reviewed_at = NOW(), reviewed_by = $5
      WHERE id = $1 AND user_id = $2`,
    [candidateId, userId, q, a, clean(reviewer, 120)],
  );
  return { updated: 1, status: 'approved' };
}

/** Human-approved knowledge for retrieval (independent of auto-learning flags). */
async function loadApprovedKnowledge({ database = db, userId } = {}) {
  if (!userId || !database?.isConfigured?.()) return [];
  try {
    const r = await database.query(
      `SELECT question, answer FROM learned_replies
        WHERE user_id = $1 AND status = 'approved'
        ORDER BY created_at DESC
        LIMIT $2`,
      [userId, MAX_APPROVED],
    );
    return r.rows.map(row => ({
      keyword: String(row.question || ''),
      reply: `إذا سُئلت "${row.question}" فالجواب المعتمد من المتجر: ${row.answer}`,
      approved: true,
    }));
  } catch (_err) {
    return []; // fail-open: knowledge loading never blocks a reply
  }
}

module.exports = { proposeCandidate, listCandidates, reviewCandidate, loadApprovedKnowledge };
