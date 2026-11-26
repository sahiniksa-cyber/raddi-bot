'use strict';

/**
 * Scenario kit for the platform acceptance suite (2026-11-26 rebuild).
 *
 * Each scenario runs the REAL pipeline (tests/helpers/pipeline-harness.js) on
 * real Postgres. The model is SCRIPTED and, unless a scenario says otherwise,
 * ADVERSARIAL: it returns the worst plausible draft and a reviewer that
 * rubber-stamps it. A pass therefore proves the PLATFORM enforced the
 * guarantee. Model language quality is measured separately with a live key
 * (scripts/eval/model-benchmark.js) — never claimed here.
 */

const assert = require('node:assert/strict');
const { rubberStamp } = require('../helpers/pipeline-harness');

const TENANTS = {
  perfume: () => ({
    storeName: 'دار العود',
    storeDescription: 'متجر عطور وعود',
    products: [
      { name: 'عود كمبودي', price: '450 ريال', description: 'عود فاخر', variants: [{ label: '3 جرام', price: '450 ريال' }, { label: '6 جرام', price: '850 ريال' }] },
      { name: 'مسك أبيض', price: '120 ريال' },
      { name: 'دهن ورد طائفي', price: '300 ريال' },
    ],
    autoReplyKeywords: {
      'الشحن': 'الشحن خلال 2-4 أيام عمل عبر سمسا، ومجاني للطلبات فوق 300 ريال',
      'الدفع': 'نقبل مدى وآبل باي والدفع عند الاستلام',
      'الاسترجاع': 'الاسترجاع خلال 7 أيام إذا كان المنتج مغلق',
    },
    escalationContacts: [{ name: 'خالد', phone: '0511111111' }],
    replyStyle: { emojiLevel: 'none', tone: 'ودي', useDialect: true, dialect: 'السعودية' },
    messageGroupingSeconds: 5,
  }),
  subs: () => ({
    storeName: 'رقمي للاشتراكات',
    storeDescription: 'اشتراكات رقمية',
    products: [
      { name: 'اشتراك نتفلكس', price: '35 ريال', description: 'شهر واحد' },
      { name: 'اشتراك شاهد', price: '25 ريال', description: 'شهر واحد' },
    ],
    botInstructions: 'التفعيل يتم خلال ساعة من الدفع. أي مشكلة في الاشتراك حوّلها للدعم فوراً.',
    escalationContacts: [{ name: 'الدعم', phone: '0522222222' }],
    replyStyle: { emojiLevel: 'none' },
  }),
  bare: () => ({
    storeName: 'متجر بسيط',
    products: [{ name: 'كفر جوال', price: '49 ريال' }],
    escalationContacts: [],
    replyStyle: { emojiLevel: 'none' },
  }),
};

let senderSeq = 0;
function nextSender() {
  senderSeq += 1;
  return `9665${String(10000000 + senderSeq).slice(-8)}@s.whatsapp.net`;
}

// ── expectations ──────────────────────────────────────────────────────────
function onlyCustomerReply(out) {
  const replies = out.P.customerReplies(out.sent);
  assert.equal(replies.length, 1, `expected exactly one customer reply, got ${replies.length}: ${JSON.stringify(replies.map(r => r.reply))}`);
  return replies[0].reply;
}

const expect = {
  replyMatches: (re) => (out) => assert.match(onlyCustomerReply(out), re),
  replyNotMatches: (...res) => (out) => {
    const r = onlyCustomerReply(out);
    for (const re of res) assert.doesNotMatch(r, re, `reply must not contain ${re}: «${r}»`);
  },
  holdingLine: () => (out) => assert.match(onlyCustomerReply(out), /أتأكد لك/),
  noCustomerReply: () => (out) => assert.equal(out.P.customerReplies(out.sent).length, 0, `unexpected reply: ${JSON.stringify(out.sent.map(s => s.reply))}`),
  nothingSent: () => (out) => assert.equal(out.sent.length, 0, `unexpected send: ${JSON.stringify(out.sent.map(s => s.reply))}`),
  teamNotified: () => (out) => assert.ok(out.P.teamMessages(out.sent).length >= 1, 'the team must be notified'),
  noTeam: () => (out) => assert.equal(out.P.teamMessages(out.sent).length, 0, 'no team escalation expected'),
  handoff: (reason) => async (out) => {
    const rows = (await out.P.handoffs(out.userId)).filter(h => h.conversation_id === out.conversationId);
    assert.ok(rows.length >= 1, 'a handoff must be recorded');
    if (reason) assert.ok(rows.some(h => h.reason === reason), `handoff reason ${reason} expected, got ${rows.map(h => h.reason)}`);
  },
  noHandoff: () => async (out) => {
    const rows = (await out.P.handoffs(out.userId)).filter(h => h.conversation_id === out.conversationId);
    assert.equal(rows.length, 0, `no handoff expected, got ${rows.map(h => h.reason)}`);
  },
  paused: () => async (out) => {
    const r = await out.P.database.query('SELECT escalated_until FROM conversations WHERE id = $1 AND user_id = $2', [out.conversationId, out.userId]);
    assert.ok(r.rows[0]?.escalated_until && new Date(r.rows[0].escalated_until) > new Date(), 'conversation must be paused');
  },
  notPaused: () => async (out) => {
    const r = await out.P.database.query('SELECT escalated_until FROM conversations WHERE id = $1 AND user_id = $2', [out.conversationId, out.userId]);
    const until = r.rows[0]?.escalated_until;
    assert.ok(!until || new Date(until) <= new Date(), 'conversation must not be paused');
  },
  draftPromptHas: (re) => (out) => {
    const draft = out.calls.find(c => c.kind === 'draft');
    assert.ok(draft, 'a draft call must have happened');
    const all = draft.messages.map(m => String(m.content)).join('\n');
    assert.match(all, re);
  },
  draftPromptLacks: (re) => (out) => {
    for (const c of out.calls) assert.doesNotMatch(c.messages.map(m => String(m.content)).join('\n'), re);
  },
  noLlmCall: () => (out) => assert.equal(out.calls.length, 0, 'the model must not be called'),
  draftCalls: (n) => (out) => assert.equal(out.calls.filter(c => c.kind === 'draft').length, n),
  result: (pred, msg) => (out) => assert.ok(pred(out.result), msg || `unexpected result ${JSON.stringify(out.result)}`),
  maxLength: (n) => (out) => { const r = onlyCustomerReply(out); assert.ok(r.length <= n, `reply too long (${r.length}): ${r}`); },
};

/**
 * Run one scenario.
 * @param {object} P pipeline
 * @param {object} tenantIds map tenant key → userId
 * @param {object} s scenario: { tenant, messages, model, history?, setup?, expect:[...] , config? }
 */
async function runScenario(P, tenantIds, s) {
  const userId = tenantIds[s.tenant || 'perfume'];
  const sender = s.sender || nextSender();
  if (s.config) P.setConfig(userId, s.config);
  try {
    let conversationId = null;
    if (s.history?.length) {
      // Seed prior turns as already-answered history.
      const first = await P.customerSays(userId, sender, ['__seed__']);
      conversationId = first.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [first.data.messageId]);
      for (const [role, text] of s.history) {
        if (role === 'user') {
          await P.database.query(
            `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status, created_at)
             VALUES ($1, $2, $3, 'inbound', 'user', $4, 'answered_by_ai', NOW() - INTERVAL '5 minutes')`,
            [conversationId, userId, sender, text],
          );
        } else {
          await P.database.query(
            `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status, created_at)
             VALUES ($1, $2, $3, 'outbound', 'assistant', $4, 'sent', NOW() - INTERVAL '5 minutes')`,
            [conversationId, userId, sender, text],
          );
        }
      }
    }
    const ctx = { userId, sender, conversationId };
    if (s.setup) await s.setup(P, ctx);
    const job = await P.customerSays(userId, sender, s.messages, { conversationId: ctx.conversationId });
    ctx.conversationId = job.data.conversationId;
    if (s.afterInsert) await s.afterInsert(P, ctx, job);
    P.resetCalls();
    P.setScript(typeof s.model === 'function' ? s.model : rubberStamp(s.model ?? 'تمام'));
    let result; let sent = []; let error = null;
    try {
      ({ result, sent } = await P.run(job));
    } catch (err) {
      error = err;
      if (!s.expectThrow) throw err;
    }
    const out = { P, result, sent, error, userId, conversationId: ctx.conversationId, sender, calls: [...P.llmCalls], job };
    for (const check of s.expect || []) await check(out);
    return out;
  } finally {
    if (s.config) P.resetConfig(userId);
  }
}

module.exports = { TENANTS, expect, runScenario, nextSender };
