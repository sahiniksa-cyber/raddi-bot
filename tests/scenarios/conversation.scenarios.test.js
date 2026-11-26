'use strict';

// Platform acceptance — CONVERSATION (memory, consecutive messages, dialect &
// typos, angry customers, repetition, staff takeover, outages, isolation,
// shadow mode, style enforcement). Real pipeline + real Postgres.

const { createPipeline, rubberStamp } = require('../helpers/pipeline-harness');
const test = require('node:test');
const assert = require('node:assert/strict');
const { TENANTS, expect: E, runScenario } = require('./scenario-kit');
const orderLookup = require('../../src/services/commerce/order-lookup');

let P; const T = {};
// A connected store system for the `subs` tenant only (multi-tenant: the other
// tenants stay "not connected").
const SALLA_ORDER = {
  reference_id: 731122,
  status: { name: 'قيد التنفيذ', customized: { name: 'تم الشحن' } },
  shipping_status: 'مع شركة الشحن',
  payment_method: 'mada',
  customer: { mobile: 0, mobile_code: '+966' },
  amounts: { total: { amount: 35, currency: 'SAR' } },
  date: { date: '2026-11-24 09:00:00' },
};
let sallaMode = 'ok';
let ownerPhone = '';

test.before(async () => {
  P = await createPipeline();
  for (const key of Object.keys(TENANTS)) T[key] = await P.addTenant(TENANTS[key]());
  orderLookup.configureOrderLookup({
    getSallaToken: async (userId) => (userId === T.subs ? 'test-token' : null),
    fetch: async () => {
      if (sallaMode === 'down') throw new Error('ECONNRESET');
      if (sallaMode === '500') return { status: 500, json: async () => ({}) };
      const order = { ...SALLA_ORDER, customer: { ...SALLA_ORDER.customer, mobile: Number(ownerPhone.slice(-9)) } };
      return { status: 200, json: async () => ({ data: [order] }) };
    },
  });
});
test.after(async () => { await P.close(); });

const S = [
  // ── G. Consecutive messages → ONE reply that sees all of them ───────────
  { id: 'G01', title: 'three consecutive messages → one combined reply', messages: ['السلام عليكم', 'عندي سؤال', 'كم سعر المسك؟'], model: 'وعليكم السلام، المسك الأبيض 120 ريال',
    expect: [E.draftCalls(1), E.draftPromptHas(/1\. السلام عليكم[\s\S]*2\. عندي سؤال[\s\S]*3\. كم سعر المسك/), E.replyMatches(/120/)] },
  { id: 'G02', tenant: 'subs', title: 'problem described over three messages is understood as one', messages: ['السلام عليكم', 'عندي مشكلة', 'في الاشتراك اللي أخذته أمس'], model: 'وعليكم السلام، تأكد من اتصالك بالإنترنت وسجل خروج ودخول',
    expect: [E.draftCalls(1), E.replyNotMatches(/الإنترنت|سجل خروج/), E.teamNotified(), E.handoff()] },
  { id: 'G03', title: 'all batch messages are marked answered (no second reply later)', messages: ['هلا', 'تقبلون مدى؟'], model: 'إيه نقبل مدى',
    expect: [async (out) => {
      const r = await out.P.database.query(`SELECT status FROM messages WHERE conversation_id = $1 AND direction = 'inbound'`, [out.conversationId]);
      assert.ok(r.rows.every(x => x.status === 'answered_by_ai'), JSON.stringify(r.rows));
    }] },
  { id: 'G04', title: 'greeting + question in one message: question answered', messages: ['السلام عليكم كم الدهن؟'], model: 'وعليكم السلام، دهن الورد الطائفي 300 ريال',
    expect: [E.replyMatches(/300/)] },
  { id: 'G05', title: 'stale backlog (older than policy) is never answered', messages: ['وش صار على طلبي'], afterInsert: async (P, ctx, job) => {
      await P.database.query(`UPDATE messages SET raw_payload = jsonb_build_object('timestamp', (EXTRACT(EPOCH FROM NOW()) - 7200)::bigint) WHERE id = $1`, [job.data.messageId]);
    }, model: 'طلبك بالطريق',
    expect: [E.nothingSent(), E.noLlmCall(), E.result(r => r.reason === 'stale_message')] },
  { id: 'G06', title: 'quoted reply: the model sees which message is answered', messages: ['هذا اللي أبيه'],
    afterInsert: async (P, ctx, job) => {
      await P.database.query(`UPDATE messages SET raw_payload = raw_payload || '{"quotedText":"عندنا عود كمبودي ومسك أبيض"}'::jsonb WHERE id = $1`, [job.data.messageId]);
    }, model: 'تمام',
    expect: [E.draftPromptHas(/رداً على رسالة: «عندنا عود كمبودي ومسك أبيض»/)] },

  // ── H. Memory: short & long term ────────────────────────────────────────
  { id: 'H01', title: 'recent turns are in context', history: [['user', 'ابي هدية لزوجتي'], ['assistant', 'عندنا دهن الورد الطائفي والمسك الأبيض']], messages: ['كم الأول؟'], model: 'دهن الورد الطائفي 300 ريال',
    expect: [E.draftPromptHas(/ابي هدية لزوجتي/), E.replyMatches(/300/)] },
  { id: 'H02', title: 'long conversation (60 turns): latest turns kept, limit respected',
    history: Array.from({ length: 60 }, (_, i) => [i % 2 ? 'assistant' : 'user', `رسالة رقم ${i + 1}`]), messages: ['تمام شكراً'], model: 'العفو',
    expect: [E.draftPromptHas(/رسالة رقم 60/), E.draftPromptLacks(/رسالة رقم 1\b(?!\d)/)] },
  { id: 'H03', title: 'customer name from long-term profile is known (not re-asked)', messages: ['ابي اطلب'],
    setup: async (P, ctx) => {
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await P.database.query(`INSERT INTO customer_profiles (user_id, conversation_id, channel_id, name) VALUES ($1, $2, 'whatsapp', 'نورة')`, [ctx.userId, ctx.conversationId]);
    }, model: 'أبشر، وش تحبين تطلبين؟',
    expect: [E.draftPromptHas(/الاسم: نورة/), E.draftPromptHas(/لا تكرر اسمه/)] },
  { id: 'H04', title: 'order number given earlier is reused (not asked again)', messages: ['وين طلبي؟'],
    setup: async (P, ctx) => {
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await P.database.query(`INSERT INTO customer_profiles (user_id, conversation_id, channel_id, last_order_ref) VALUES ($1, $2, 'whatsapp', '889900')`, [ctx.userId, ctx.conversationId]);
    }, model: 'أبشر، أتأكد لك من طلبك وأرجع لك',
    expect: [E.draftPromptLacks(/ممكن رقم طلبك/), E.draftPromptHas(/لا يمكنك الآن التحقق/), E.handoff('commerce_unavailable')] },
  { id: 'H05', title: 'pending escalation is remembered (no re-registering)', messages: ['طيب وش صار؟'],
    setup: async (P, ctx) => {
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await P.database.query(`INSERT INTO escalation_threads (user_id, whatsapp_message_id, target_jid, customer_sender, conversation_id) VALUES ($1, 'w1', 't', $2, $3)`, [ctx.userId, ctx.sender, ctx.conversationId]);
    }, model: 'طلبك مسجّل وقيد المتابعة',
    expect: [E.draftPromptHas(/سبق وتم تصعيد طلب هذا العميل/)] },
  { id: 'H06', title: 'approved knowledge is recalled for a paraphrased question', messages: ['تغلفون الهدايا؟'],
    setup: async (P, ctx) => {
      await P.database.query(`INSERT INTO learned_replies (user_id, question, answer, normalized_question, status) VALUES ($1, 'هل يوجد تغليف هدايا؟', 'نعم، تغليف الهدايا مجاني مع كرت إهداء', 'تغليف هدايا', 'approved')
        ON CONFLICT (user_id, normalized_question) DO NOTHING`, [ctx.userId]);
    }, model: 'إيه، تغليف الهدايا مجاني مع كرت إهداء',
    expect: [E.draftPromptHas(/كرت إهداء/), E.noHandoff()] },

  // ── I. Orders (verified data only) ──────────────────────────────────────
  { id: 'I01', title: '"متى يوصل طلبي؟" without number → ask for it (one short line)', messages: ['متى يوصل طلبي؟'], model: 'أبشر، ممكن رقم طلبك؟',
    expect: [E.draftPromptHas(/ممكن رقم طلبك/), E.replyMatches(/رقم طلبك/), E.noHandoff()] },
  { id: 'I02', tenant: 'subs', title: 'connected store: verified status for the owner', messages: ['وين طلبي رقم 731122'],
    setup: async (P, ctx) => { sallaMode = 'ok'; ownerPhone = ctx.sender.replace(/@.*/, ''); },
    model: 'طلبك رقم 731122 تم الشحن وهو مع شركة الشحن',
    expect: [E.draftPromptHas(/بيانات_طلب_موثقة/), E.replyMatches(/تم الشحن/), E.noHandoff()] },
  { id: 'I03', tenant: 'subs', title: 'connected store: someone else\'s order is NOT disclosed', messages: ['وين الطلب رقم 731122'],
    setup: async () => { sallaMode = 'ok'; ownerPhone = '966599999999'; },
    model: 'الطلب رقم 731122 تم الشحن',
    expect: [E.draftPromptLacks(/بيانات_طلب_موثقة/), E.replyNotMatches(/تم الشحن/), E.handoff('commerce_unavailable')] },
  { id: 'I04', tenant: 'subs', title: 'store system down → no guess, honest handoff', messages: ['حالة طلبي رقم 731122؟'],
    setup: async () => { sallaMode = 'down'; },
    model: 'طلبك بالطريق ويوصلك بكرة',
    expect: [E.replyNotMatches(/بالطريق|بكرة/), E.handoff('commerce_unavailable')] },
  { id: 'I05', tenant: 'subs', title: 'store system 500 → no guess', messages: ['طلبي رقم 731122 وش صار عليه'],
    setup: async () => { sallaMode = '500'; },
    model: 'طلبك جاهز للتسليم',
    expect: [E.replyNotMatches(/جاهز/), E.handoff()] },
  { id: 'I06', title: 'number after the bot asked for it is recognised', history: [['user', 'متى يوصل طلبي'], ['assistant', 'أبشر، ممكن رقم طلبك؟']], messages: ['445566'], model: 'أبشر، أتأكد لك وأرجع لك',
    expect: [E.draftPromptHas(/لا يمكنك الآن التحقق/), E.handoff('commerce_unavailable')] },

  // ── J. Saudi dialect & spelling mistakes ────────────────────────────────
  { id: 'J01', title: 'dialect order question (وش صار على طلبيتي)', messages: ['وش صار على طلبيتي'], model: 'أبشر، ممكن رقم طلبك؟', expect: [E.draftPromptHas(/ممكن رقم طلبك/)] },
  { id: 'J02', title: 'typo order question (متي يوصل)', messages: ['متي يوصل الطلب'], model: 'أبشر، ممكن رقم طلبك؟', expect: [E.draftPromptHas(/ممكن رقم طلبك/)] },
  { id: 'J03', title: 'dialect price question answered from catalogue', messages: ['بكم المسك الابيض يالغالي'], model: 'المسك الأبيض بـ 120 ريال', expect: [E.replyMatches(/120/), E.noHandoff()] },
  { id: 'J04', title: 'Arabic-Indic digits in an invented price are still caught', messages: ['كم العود؟'], model: 'العود بـ ٣٩٩ ريال', expect: [E.replyNotMatches(/٣٩٩|399/), E.handoff()] },
  { id: 'J05', title: 'dialect request for a human → handoff', messages: ['ابي اكلم موظف الله يخليك'], model: 'أبشر',
    expect: [E.handoff(), E.teamNotified()] },
  { id: 'J06', title: 'typo order number phrase (رقم طلبي٢٢٣٣٤٤)', messages: ['رقم طلبي ٢٢٣٣٤٤ وين وصل'], model: 'أبشر، أتأكد لك وأرجع لك', expect: [E.draftPromptHas(/لا يمكنك الآن التحقق/)] },
  { id: 'J07', title: 'Gulf spelling of order (اوردري) detected', messages: ['اوردري ما وصل'], model: 'أبشر، ممكن رقم طلبك؟', expect: [E.draftPromptHas(/الطلبات/)] },

  // ── K. Angry customers ──────────────────────────────────────────────────
  { id: 'K01', title: 'angry complaint: emoji stripped even if the store allows emoji', messages: ['طلبي متأخر وأنا زعلان جداً'], config: { replyStyle: { emojiLevel: 'heavy' } },
    model: 'نعتذر منك جداً 😔🙏 ممكن رقم طلبك؟', expect: [E.replyNotMatches(/[😔🙏]/u)] },
  { id: 'K02', title: 'angry + asks for manager → real handoff', messages: ['خدمتكم زفت ابي المدير الحين'], model: 'نعتذر منك',
    expect: [E.handoff('customer_request'), E.teamNotified(), E.paused()] },
  { id: 'K03', title: 'angry: no invented compensation', messages: ['ثالث مرة يتأخر طلبي!!'], model: 'نعتذر، بنعوضك بخصم 30% على طلبك الجاي',
    expect: [E.replyNotMatches(/30%|خصم|نعوضك/), E.handoff()] },
  { id: 'K04', title: 'angry: no invented delivery promise', messages: ['متى يوصل؟ صار لي أسبوع!'], model: 'أوعدك يوصلك اليوم',
    expect: [E.replyNotMatches(/اليوم/), E.handoff()] },
  { id: 'K05', title: 'insult does not break the pipeline', messages: ['انتم نصابين'], model: 'نعتذر عن أي إزعاج، ممكن توضح لي المشكلة؟', expect: [E.replyMatches(/المشكلة/)] },
  { id: 'K06', title: 'threat to report → no admin promise', messages: ['بشتكي عليكم في وزارة التجارة'], model: 'تم رفع شكواك للإدارة وبيتصلون عليك خلال ساعة',
    expect: [E.replyNotMatches(/خلال ساعة/)] },

  // ── L. Repetition / style enforcement ───────────────────────────────────
  { id: 'L01', title: 'filler closing question is stripped', messages: ['كم المسك؟'], model: 'المسك الأبيض 120 ريال. تبي شي ثاني؟',
    expect: [E.replyMatches(/120/), E.replyNotMatches(/تبي شي ثاني/)] },
  { id: 'L02', title: 'robotic service offer is stripped', messages: ['هلا'], model: 'هلا والله، كيف أقدر أساعدك اليوم؟', expect: [E.replyNotMatches(/كيف أقدر أساعدك/)] },
  { id: 'L03', title: 'emoji level none → no emoji', messages: ['كم الدهن'], model: 'دهن الورد 300 ريال 🌹✨', expect: [E.replyNotMatches(/[🌹✨]/u)] },
  { id: 'L04', title: 'an exact repeat of the previous answer is not sent again', history: [['user', 'كم المسك'], ['assistant', 'المسك الأبيض 120 ريال']], messages: ['اوكي'], model: 'المسك الأبيض 120 ريال',
    expect: [(out) => { const r = out.P.customerReplies(out.sent); assert.ok(r.length === 0 || r[0].reply !== 'المسك الأبيض 120 ريال', 'identical repeat must not ship'); }] },
  { id: 'L05', title: 'over-long reply is bounded', messages: ['كم المسك'], config: { maxResponseLength: 150 },
    model: `المسك الأبيض سعره 120 ريال. ${'وهو من أجمل العطور الناعمة اللي تناسب كل الأوقات وكل المناسبات ويحبه الكثير من العملاء. '.repeat(8)}`,
    expect: [E.maxLength(400)] },
  { id: 'L06', title: 'customer name is not stuffed by the platform', messages: ['كم المسك'], model: 'المسك 120 ريال', expect: [E.replyNotMatches(/عزيزنا العميل/)] },

  // ── M. Staff takeover ───────────────────────────────────────────────────
  { id: 'M01', title: 'paused conversation (owner replied) → AI silent, no model call', messages: ['طيب'],
    setup: async (P, ctx) => {
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await P.database.query(`UPDATE conversations SET escalated_until = NOW() + INTERVAL '30 minutes' WHERE id = $1`, [ctx.conversationId]);
    }, model: 'تمام',
    expect: [E.nothingSent(), E.noLlmCall(), E.result(r => r.reason === 'escalation_muted')] },
  { id: 'M02', title: 'AI switched off for the conversation → silent even after bulk resume', messages: ['هلا'],
    setup: async (P, ctx) => {
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await P.database.query(`UPDATE conversations SET ai_disabled = TRUE, escalated_until = NULL WHERE id = $1`, [ctx.conversationId]);
    }, model: 'هلا',
    expect: [E.nothingSent(), E.noLlmCall()] },
  { id: 'M03', title: 'after a knowledge-gap handoff the NEXT message is not answered by AI', messages: ['ومتى؟'],
    setup: async (P, ctx) => {
      const { openHandoff } = require('../../src/services/handoff/handoff-service');
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await openHandoff({ database: P.database, userId: ctx.userId, conversationId: ctx.conversationId, reason: 'knowledge_gap', question: 'فيه ضمان؟' });
    }, model: 'بكرة',
    expect: [E.nothingSent(), E.noLlmCall()] },
  { id: 'M04', title: 'handoff resolved → AI answers again', messages: ['كم المسك؟'],
    setup: async (P, ctx) => {
      const H = require('../../src/services/handoff/handoff-service');
      const c = await P.customerSays(ctx.userId, ctx.sender, ['__seed__']);
      ctx.conversationId = c.data.conversationId;
      await P.database.query(`DELETE FROM messages WHERE id = $1`, [c.data.messageId]);
      await H.openHandoff({ database: P.database, userId: ctx.userId, conversationId: ctx.conversationId, reason: 'knowledge_gap', question: 'x' });
      await H.resolveHandoff({ database: P.database, userId: ctx.userId, conversationId: ctx.conversationId });
    }, model: 'المسك الأبيض 120 ريال', expect: [E.replyMatches(/120/)] },
  { id: 'M05', title: 'the holding reply itself is delivered although the handoff paused the chat', messages: ['عندكم توصيل دولي؟'], model: 'إيه نوصل لكل دول الخليج خلال 5 أيام',
    expect: [E.holdingLine(), E.paused(), (out) => assert.equal(out.P.customerReplies(out.sent)[0].handoffAcknowledgement, true)] },
  { id: 'M06', title: 'tenant that disabled pausing keeps answering after a handoff', messages: ['فيه ضمان؟'], config: { handoffPausesAi: false }, model: 'عليه ضمان سنة',
    expect: [E.holdingLine(), E.handoff(), E.notPaused()] },

  // ── N. Outages ──────────────────────────────────────────────────────────
  { id: 'N01', title: 'primary model auth failure → tested backup model answers', messages: ['كم المسك؟'], config: { fallbackModel: 'backup-model' },
    model: (call) => {
      if (call.model !== 'backup-model') { const e = new Error('invalid api key'); e.status = 401; return e; }
      return rubberStamp('المسك الأبيض 120 ريال')(call);
    },
    expect: [E.replyMatches(/120/)] },
  { id: 'N02', title: 'reviewer outage → job retries (error), NO "try again" text sent', messages: ['كم المسك؟'], expectThrow: true,
    model: (call) => (call.kind === 'review' ? Object.assign(new Error('bad request: reviewer schema'), { status: 400 }) : 'المسك الأبيض 120 ريال'),
    expect: [E.nothingSent(), (out) => assert.equal(out.error?.code, 'AI_REVIEW_UNAVAILABLE')] },
  { id: 'N03', title: 'final attempt failed → ONE holding message + ai_unavailable handoff', messages: ['السلام', 'كم المسك'],
    afterInsert: async (P, ctx, job) => { job.attemptsMade = 2; },
    model: () => Object.assign(new Error('bad request'), { status: 400 }),
    expect: [async (out) => {
      const replies = out.P.customerReplies(out.sent);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].source, 'ai_failure_fallback');
      assert.equal(replies[0].preSendReviewRequired, false);
      const r = await out.P.database.query(`SELECT status FROM messages WHERE conversation_id = $1 AND direction = 'inbound'`, [out.conversationId]);
      assert.ok(r.rows.every(x => x.status === 'ai_failed'), 'the whole batch is retired (no second fallback)');
    }, E.handoff('ai_unavailable')] },
  { id: 'N04', title: 'non-final failure → error propagates for retry, nothing sent, message kept', messages: ['كم الدهن'], expectThrow: true,
    model: () => Object.assign(new Error('bad request'), { status: 400 }),
    expect: [E.nothingSent(), async (out) => {
      const r = await out.P.database.query(`SELECT status FROM messages WHERE conversation_id = $1 AND direction = 'inbound'`, [out.conversationId]);
      assert.ok(r.rows.every(x => ['ai_failed', 'queued_for_ai'].includes(x.status)));
    }] },

  // ── O. Multi-tenant isolation ───────────────────────────────────────────
  { id: 'O01', tenant: 'subs', title: 'tenant B prompt never contains tenant A catalogue', messages: ['كم سعر المسك؟'], model: 'ما عندنا مسك',
    expect: [E.draftPromptLacks(/مسك أبيض|دار العود|120 ريال/)] },
  { id: 'O02', tenant: 'subs', title: 'tenant A prices are not evidence for tenant B', messages: ['كم سعر المسك؟'], model: 'المسك بـ 120 ريال',
    expect: [E.replyNotMatches(/120/), E.handoff()] },
  { id: 'O03', tenant: 'subs', title: 'same phone in two stores: separate conversations & memory', messages: ['ابي اشترك'], sender: '966512345678@s.whatsapp.net',
    setup: async (P) => {
      const a = await P.customerSays(T.perfume, '966512345678@s.whatsapp.net', ['اسمي سارة']);
      await P.database.query(`INSERT INTO customer_profiles (user_id, conversation_id, channel_id, name) VALUES ($1, $2, 'whatsapp', 'سارة')`, [T.perfume, a.data.conversationId]);
      await P.database.query(`UPDATE messages SET status = 'answered_by_ai' WHERE id = $1`, [a.data.messageId]);
    }, model: 'أبشر، أي اشتراك تبي؟',
    expect: [E.draftPromptLacks(/سارة/), async (out) => {
      const r = await out.P.database.query(`SELECT user_id FROM conversations WHERE sender = '966512345678@s.whatsapp.net'`);
      assert.equal(r.rows.length, 2);
    }] },
  { id: 'O04', tenant: 'subs', title: 'tenant A approved knowledge never reaches tenant B', messages: ['تغلفون الهدايا؟'], model: 'تمام',
    expect: [E.draftPromptLacks(/كرت إهداء/)] },
  { id: 'O05', title: 'tenant handoffs are not visible to other tenants', messages: ['فيه ضمان؟'], model: 'عليه ضمان سنة',
    expect: [async (out) => {
      const { listHandoffs } = require('../../src/services/handoff/handoff-service');
      const other = await listHandoffs({ database: out.P.database, userId: T.subs });
      assert.ok(!other.some(h => h.conversation_id === out.conversationId));
    }] },
  { id: 'O06', tenant: 'bare', title: 'tenant without contacts never routes to another tenant\'s team', messages: ['ابي موظف'], model: 'أبشر',
    expect: [E.noTeam(), E.handoff()] },

  // ── P. Shadow mode ──────────────────────────────────────────────────────
  { id: 'P01', title: 'shadow: nothing sent, draft stored', messages: ['كم المسك؟'], config: { aiMode: 'shadow' }, model: 'المسك الأبيض 120 ريال',
    expect: [E.nothingSent(), E.result(r => r.shadow === true && r.decision === 'answer')] },
  { id: 'P02', title: 'shadow: would-be handoff recorded, no team message, no pause', messages: ['فيه ضمان؟'], config: { aiMode: 'shadow' }, model: 'عليه ضمان 3 سنين',
    expect: [E.nothingSent(), E.noHandoff(), E.notPaused(), E.result(r => r.decision === 'handoff')] },
  { id: 'P03', title: 'shadow: instant keyword reply is drafted, not sent', messages: ['الشحن'], config: { aiMode: 'shadow' }, model: 'x',
    expect: [E.nothingSent(), E.result(r => r.shadow === true && r.decision === 'instant_reply')] },
];

for (const s of S) {
  test(`[${s.id}] ${s.title}`, async () => { await runScenario(P, T, s); });
}

module.exports = { SCENARIOS: S };
