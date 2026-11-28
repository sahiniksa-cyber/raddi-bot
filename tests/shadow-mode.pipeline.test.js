'use strict';

// Shadow Mode end-to-end: real pipeline + real Postgres. Nothing may be sent,
// no team escalation, no pause — only a stored draft, later compared with the
// human's real answer. Two synthetic tenants (one live, one shadow).

const { createPipeline, rubberStamp } = require('./helpers/pipeline-harness');
const test = require('node:test');
const assert = require('node:assert/strict');
const shadow = require('../src/services/shadow/shadow-mode');
const H = require('../src/services/handoff/handoff-service');

let P; let live; let shadowT;
test.before(async () => {
  P = await createPipeline();
  const base = { storeName: 'متجر', products: [{ name: 'شاحن سريع', price: '89 ريال' }], escalationContacts: [{ name: 'الدعم', phone: '966511111111' }] };
  live = await P.addTenant({ ...base });
  shadowT = await P.addTenant({ ...base, aiMode: 'shadow' });
});
test.after(async () => { await P.close(); });

test('shadow tenant: draft stored, NOTHING enqueued, inbound marked ai_shadowed', async () => {
  P.setScript(rubberStamp('سعر الشاحن السريع 89 ريال'));
  const job = await P.customerSays(shadowT, '966500000010@s.whatsapp.net', ['كم سعر الشاحن؟']);
  const { result, sent } = await P.run(job);
  assert.equal(result.shadow, true);
  assert.equal(sent.length, 0, 'nothing may reach WhatsApp in shadow mode');
  const drafts = await shadow.listShadowDrafts({ database: P.database, userId: shadowT });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].draft, 'سعر الشاحن السريع 89 ريال');
  assert.equal(drafts[0].decision, 'answer');
  const st = (await P.database.query(`SELECT status FROM messages WHERE id = $1`, [job.data.messageId])).rows[0].status;
  assert.equal(st, 'ai_shadowed');
});

test('shadow tenant: an unknown question records a "handoff" draft but does NOT escalate or pause', async () => {
  P.setScript(rubberStamp('الضمان سنتين على كل المنتجات'));
  const job = await P.customerSays(shadowT, '966500000011@s.whatsapp.net', ['كم مدة الضمان؟']);
  const { sent } = await P.run(job);
  assert.equal(sent.length, 0, 'no customer reply AND no team escalation');
  const drafts = await shadow.listShadowDrafts({ database: P.database, userId: shadowT });
  const d = drafts.find(x => x.customer_text.includes('الضمان'));
  assert.equal(d.decision, 'handoff', 'the invented warranty would have been blocked → handoff');
  assert.doesNotMatch(d.draft, /سنتين/);
  assert.equal((await P.handoffs(shadowT)).length, 0, 'no handoff side effect in shadow mode');
  const paused = (await P.database.query(`SELECT escalated_until FROM conversations WHERE id = $1`, [job.data.conversationId])).rows[0].escalated_until;
  assert.equal(paused, null);
});

test('the human answer is linked to the pending draft with an automatic similarity verdict', async () => {
  const conv = (await P.database.query(`SELECT id FROM conversations WHERE user_id = $1 AND sender = $2`, [shadowT, '966500000010@s.whatsapp.net'])).rows[0].id;
  await H.recordHumanAnswer({ database: P.database, userId: shadowT, conversationId: conv, answer: 'الشاحن السريع سعره 89 ريال', by: 'owner_phone' });
  const d = (await shadow.listShadowDrafts({ database: P.database, userId: shadowT })).find(x => x.conversation_id === conv);
  assert.equal(d.human_reply, 'الشاحن السريع سعره 89 ريال');
  assert.equal(d.verdict, 'match');
  const stats = await shadow.shadowStats({ database: P.database, userId: shadowT });
  assert.equal(stats.drafts, 2);
  assert.equal(stats.compared, 1);
  assert.equal(stats.would_handoff, 1);
});

test('live tenant is unaffected: the reply is enqueued normally, no shadow rows', async () => {
  P.setScript(rubberStamp('سعر الشاحن السريع 89 ريال'));
  const job = await P.customerSays(live, '966500000010@s.whatsapp.net', ['كم سعر الشاحن؟']);
  const { sent } = await P.run(job);
  assert.equal(P.customerReplies(sent).length, 1);
  assert.equal((await shadow.listShadowDrafts({ database: P.database, userId: live })).length, 0);
});

test('autoVerdict: a draft stating a number the human did not say never counts as a match', () => {
  assert.equal(shadow.autoVerdict('السعر 120 ريال', 'السعر 150 ريال').verdict, 'differs');
  assert.equal(shadow.autoVerdict('أبشر، أتأكد لك وأرجع لك', 'أبشر أتأكد لك وارجع لك').verdict, 'match');
});
