'use strict';

// Customer-care HTTP routes over a real Express server + real Postgres.
// Tenant isolation: tenant B can never read or change tenant A's data.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createRealDb, seedTenant, seedConversation } = require('./helpers/pg-real');
const H = require('../src/services/handoff/handoff-service');
const K = require('../src/services/handoff/knowledge-candidates');
const { createCareRoutes } = require('../src/routes/care.routes');

let database; let server; let base; let A; let B; let convA;

test.before(async () => {
  database = await createRealDb();
  A = await seedTenant(database);
  B = await seedTenant(database);
  convA = await seedConversation(database, A, '966500002001@s.whatsapp.net');
  const app = express();
  app.use(express.json());
  // Test session: the tenant comes from a header (the real app uses the session cookie).
  app.use((req, res, next) => { req.session = { userId: req.headers['x-test-user'] }; next(); });
  app.use(createCareRoutes({ database, requireAuth: (req, res, next) => (req.session.userId ? next() : res.status(401).end()) }));
  app.use((err, req, res, next) => res.status(500).json({ success: false, message: err.message }));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server?.close(); await database?.close(); });

const call = (user, method, path, body) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', 'x-test-user': user },
  body: body ? JSON.stringify(body) : undefined,
}).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));

test('inbox lists only the tenant\'s handoffs; another tenant cannot resolve them', async () => {
  await H.openHandoff({ database, userId: A, conversationId: convA, sender: 's', reason: H.REASONS.KNOWLEDGE_GAP, question: 'هل يوجد فرع في جدة؟' });
  const a = await call(A, 'GET', '/api/handoffs');
  const b = await call(B, 'GET', '/api/handoffs');
  assert.equal(a.body.handoffs.length, 1);
  assert.equal(b.body.handoffs.length, 0);
  const id = a.body.handoffs[0].id;
  const cross = await call(B, 'POST', `/api/handoffs/${id}/resolve`, { answer: 'x' });
  assert.equal(cross.body.success, false);
  const ok = await call(A, 'POST', `/api/handoffs/${id}/resolve`, { answer: 'نعم، فرعنا في جدة حي الروضة' });
  assert.equal(ok.body.success, true);
  const pending = await K.listCandidates({ database, userId: A });
  assert.ok(pending.some(p => /حي الروضة/.test(p.answer)), 'the staff answer became a PENDING candidate');
});

test('knowledge review: approve is tenant-scoped', async () => {
  const [cand] = await K.listCandidates({ database, userId: A });
  assert.equal((await call(B, 'POST', `/api/knowledge-candidates/${cand.id}/review`, { approve: true })).body.success, false);
  assert.equal((await call(A, 'POST', `/api/knowledge-candidates/${cand.id}/review`, { approve: true })).body.success, true);
  assert.equal((await K.loadApprovedKnowledge({ database, userId: A })).length, 1);
});

test('per-conversation AI switch: off → paused + manual handoff; B cannot toggle A', async () => {
  assert.equal((await call(B, 'POST', `/api/conversations/${convA}/ai`, { enabled: false })).body.success, false);
  assert.equal(await H.isConversationAiDisabled({ database, userId: A, conversationId: convA }), false);
  assert.equal((await call(A, 'POST', `/api/conversations/${convA}/ai`, { enabled: false })).body.success, true);
  assert.equal(await H.isConversationAiDisabled({ database, userId: A, conversationId: convA }), true);
  assert.equal((await call(A, 'POST', `/api/conversations/${convA}/ai`, { enabled: true })).body.success, true);
  assert.equal(await H.isConversationAiDisabled({ database, userId: A, conversationId: convA }), false);
  assert.equal((await call(A, 'POST', '/api/conversations/not-a-uuid/ai', { enabled: false })).status, 400);
});

test('AI mode switch live ↔ shadow is stored per tenant and audited', async () => {
  assert.equal((await call(A, 'GET', '/api/ai-mode')).body.mode, 'live');
  assert.equal((await call(A, 'POST', '/api/ai-mode', { mode: 'shadow' })).body.mode, 'shadow');
  assert.equal((await call(A, 'GET', '/api/ai-mode')).body.mode, 'shadow');
  assert.equal((await call(B, 'GET', '/api/ai-mode')).body.mode, 'live');
  assert.equal((await call(A, 'POST', '/api/ai-mode', { mode: 'yolo' })).status, 400);
  const log = await database.query(`SELECT action FROM admin_audit_log WHERE target_user_id = $1 AND action = 'ai_mode_changed'`, [A]);
  assert.equal(log.rows.length, 1);
});

test('quality metrics endpoint answers for the tenant', async () => {
  const r = await call(A, 'GET', '/api/quality-metrics?days=7');
  assert.equal(r.body.success, true);
  assert.equal(typeof r.body.metrics.conversations, 'number');
  assert.equal(r.body.connections.commerce, 'not_connected');
});
