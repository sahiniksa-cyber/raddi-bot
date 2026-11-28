'use strict';

/**
 * Customer-care routes (2026-11-26 rebuild): Human Handoff inbox, per-
 * conversation AI switch, knowledge approval, Shadow Mode review, AI mode and
 * the AI quality dashboard. Every route is authenticated and scoped to the
 * signed-in merchant (req.session.userId) — ids from the client are only ever
 * used together with that tenant id.
 */

const express = require('express');
const db = require('../db/client');
const H = require('../services/handoff/handoff-service');
const K = require('../services/handoff/knowledge-candidates');
const S = require('../services/shadow/shadow-mode');
const { computeQualityMetrics } = require('../services/quality/quality-metrics');

const AI_MODES = new Set(['live', 'shadow']);

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function positiveId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function audit(database, userId, action, detail) {
  try {
    await database.query(
      `INSERT INTO admin_audit_log (admin_user_id, action, target_user_id, detail) VALUES ($1, $2, $1, $3::jsonb)`,
      [userId, action, JSON.stringify(detail || {})],
    );
  } catch (_) { /* audit is best-effort, never blocks the action */ }
}

function createCareRoutes(deps = {}) {
  const router = express.Router();
  const requireAuth = deps.requireAuth || ((req, res, next) => next());
  const database = deps.database || db;
  const getUserBot = deps.getUserBot || null;

  // ── Human Handoff inbox ────────────────────────────────────────────────
  router.get('/api/handoffs', requireAuth, asyncRoute(async (req, res) => {
    const status = ['active', 'open', 'answered', 'resolved', 'dismissed'].includes(req.query?.status) ? req.query.status : 'active';
    const handoffs = await H.listHandoffs({ database, userId: req.session.userId, status });
    res.json({ success: true, handoffs });
  }));

  router.post('/api/handoffs/:id/resolve', requireAuth, asyncRoute(async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'invalid id' });
    const dismiss = req.body?.dismiss === true;
    const result = await H.resolveHandoff({
      database,
      userId: req.session.userId,
      handoffId: id,
      by: 'dashboard',
      answer: String(req.body?.answer || ''),
      resumeAi: req.body?.resumeAi !== false,
      status: dismiss ? 'dismissed' : 'resolved',
    });
    if (result.updated && String(req.body?.answer || '').trim() && !dismiss) {
      const row = (await database.query(
        `SELECT question, conversation_id FROM conversation_handoffs WHERE id = $1 AND user_id = $2`, [id, req.session.userId],
      )).rows[0];
      if (row?.question) {
        await K.proposeCandidate({ database, userId: req.session.userId, question: row.question, answer: req.body.answer, source: 'dashboard', handoffId: id, conversationId: row.conversation_id });
      }
    }
    await audit(database, req.session.userId, dismiss ? 'handoff_dismissed' : 'handoff_resolved', { handoffId: id });
    res.json({ success: result.updated > 0, ...result });
  }));

  // ── Per-conversation AI switch ─────────────────────────────────────────
  router.post('/api/conversations/:id/ai', requireAuth, asyncRoute(async (req, res) => {
    const conversationId = String(req.params.id || '');
    if (!UUID_RE.test(conversationId)) return res.status(400).json({ success: false, message: 'invalid id' });
    const enabled = req.body?.enabled === true;
    const result = await H.setConversationAi({ database, userId: req.session.userId, conversationId, enabled });
    if (!enabled && result.updated) {
      await H.openHandoff({
        database, userId: req.session.userId, conversationId, reason: H.REASONS.MANUAL,
        question: 'تم إيقاف الرد الآلي يدوياً من لوحة التحكم', pausesAi: false,
      });
    }
    await audit(database, req.session.userId, enabled ? 'conversation_ai_on' : 'conversation_ai_off', { conversationId });
    res.json({ success: result.updated > 0, enabled });
  }));

  // ── Knowledge approval ─────────────────────────────────────────────────
  router.get('/api/knowledge-candidates', requireAuth, asyncRoute(async (req, res) => {
    const candidates = await K.listCandidates({ database, userId: req.session.userId, status: req.query?.status || 'pending' });
    res.json({ success: true, candidates });
  }));

  router.post('/api/knowledge-candidates/:id/review', requireAuth, asyncRoute(async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'invalid id' });
    const result = await K.reviewCandidate({
      database,
      userId: req.session.userId,
      candidateId: id,
      approve: req.body?.approve === true,
      question: req.body?.question,
      answer: req.body?.answer,
      reviewer: 'merchant',
    });
    await audit(database, req.session.userId, req.body?.approve === true ? 'knowledge_approved' : 'knowledge_rejected', { candidateId: id });
    res.json({ success: result.updated > 0, ...result });
  }));

  // ── AI mode (live / shadow) ────────────────────────────────────────────
  router.get('/api/ai-mode', requireAuth, asyncRoute(async (req, res) => {
    const r = await database.query(`SELECT config->>'aiMode' AS mode FROM bot_configs WHERE user_id = $1`, [req.session.userId]);
    res.json({ success: true, mode: AI_MODES.has(r.rows[0]?.mode) ? r.rows[0].mode : 'live' });
  }));

  router.post('/api/ai-mode', requireAuth, asyncRoute(async (req, res) => {
    const mode = String(req.body?.mode || '');
    if (!AI_MODES.has(mode)) return res.status(400).json({ success: false, message: 'mode must be live or shadow' });
    await database.query(
      `INSERT INTO bot_configs (user_id, config) VALUES ($1, jsonb_build_object('aiMode', $2::text))
       ON CONFLICT (user_id) DO UPDATE SET config = bot_configs.config || jsonb_build_object('aiMode', $2::text), updated_at = NOW()`,
      [req.session.userId, mode],
    );
    await audit(database, req.session.userId, 'ai_mode_changed', { mode });
    res.json({ success: true, mode });
  }));

  // ── Shadow drafts ──────────────────────────────────────────────────────
  router.get('/api/shadow-drafts', requireAuth, asyncRoute(async (req, res) => {
    const [drafts, stats] = await Promise.all([
      S.listShadowDrafts({ database, userId: req.session.userId, limit: 100 }),
      S.shadowStats({ database, userId: req.session.userId }),
    ]);
    res.json({ success: true, drafts, stats });
  }));

  router.post('/api/shadow-drafts/:id/verdict', requireAuth, asyncRoute(async (req, res) => {
    const id = positiveId(req.params.id);
    const verdict = String(req.body?.verdict || '');
    if (!id || !['good', 'bad'].includes(verdict)) return res.status(400).json({ success: false, message: 'invalid' });
    const result = await S.setShadowVerdict({ database, userId: req.session.userId, draftId: id, verdict });
    res.json({ success: result.updated > 0 });
  }));

  // ── AI quality dashboard ───────────────────────────────────────────────
  router.get('/api/quality-metrics', requireAuth, asyncRoute(async (req, res) => {
    const metrics = await computeQualityMetrics({ database, userId: req.session.userId, days: req.query?.days });
    let whatsapp = 'unknown';
    try {
      const bot = getUserBot ? await getUserBot(req.session.userId) : null;
      whatsapp = bot?.appState?.status || 'unknown';
    } catch (_) { whatsapp = 'unknown'; }
    let commerce = 'not_connected';
    try {
      const { lookupOrder } = require('../services/commerce/order-lookup');
      const probe = await lookupOrder({ userId: req.session.userId, orderRef: '0', customerPhone: '0' });
      commerce = probe.status === 'not_connected' ? 'not_connected' : (probe.status === 'error' ? 'error' : 'connected');
    } catch (_) { commerce = 'error'; }
    res.json({ success: true, metrics, connections: { whatsapp, commerce } });
  }));

  return router;
}

module.exports = { createCareRoutes };
