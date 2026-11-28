'use strict';

/**
 * End-to-end pipeline harness (2026-11-26 rebuild).
 *
 * Runs the REAL reply pipeline — ai-worker.processAiReply → AIClient
 * (prompt assembly, validator, quality gate, deterministic grounding) →
 * escalation routing → support contract → handoff / shadow services — against
 * a REAL PostgreSQL (PGlite with the full production migration).
 *
 * Only three boundaries are simulated:
 *   1. the LLM transport  (scripted per call: draft / reviewer verdict / error)
 *   2. the queue transport (enqueued jobs are captured, not sent to Redis)
 *   3. the tenant config resolver + message quota (in-memory per tenant)
 *
 * The scripted model is deliberately ADVERSARIAL in the scenario suite: it
 * returns the worst plausible draft and a reviewer that rubber-stamps it, so a
 * passing scenario proves the PLATFORM (not the model's goodwill) enforced
 * the guarantee. Model quality itself is measured by scripts/eval (live key).
 *
 * MUST be required before anything else in the test file (module stubs).
 */

const path = require('path');
const { createRealDb, seedTenant, seedConversation } = require('./pg-real');

const ROOT = path.resolve(__dirname, '..', '..');
// Scenarios script ONE model for drafting and reviewing unless they opt in.
if (process.env.AI_REVIEW_MODEL === undefined) process.env.AI_REVIEW_MODEL = 'same';
function stub(rel, exports) {
  const resolved = require.resolve(path.join(ROOT, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

// The db client is stubbed at REQUIRE time with a proxy, so every service the
// test file requires (before or after createPipeline) talks to the same real
// database once it exists.
let currentDb = null;
stub('src/db/client.js', {
  isConfigured: () => Boolean(currentDb),
  query: (text, params) => {
    if (!currentDb) throw new Error('pipeline harness: database not created yet');
    return currentDb.query(text, params);
  },
  transaction: (fn) => currentDb.transaction(fn),
  close: async () => {},
});

async function createPipeline() {
  const database = await createRealDb();
  currentDb = database;
  const tenants = new Map();     // userId → { config }
  const outbox = [];             // captured enqueueOutgoingWhatsapp payloads
  const aiJobs = [];             // captured enqueueAiReply payloads
  const llmCalls = [];           // every LLM call { model, system, messages }
  let script = null;             // (call) => string | Error

  stub('src/services/bot/runtime-bot.js', {
    resolveConfigForAI: async (userId) => {
      const t = tenants.get(userId);
      if (!t) throw new Error(`unknown tenant ${userId}`);
      // A fresh copy per job (the worker mutates config.learnedReplies).
      return JSON.parse(JSON.stringify(t.config));
    },
  });
  stub('src/services/billing/message-quota.js', { checkMessageQuota: async () => ({ canReply: true, remaining: 1000, reason: 'ok' }) });
  stub('src/services/notify/mailer.js', { createMailer: () => null });
  stub('src/queues/message-queue.js', {
    QUEUE_NAMES: { incomingMessages: 'incoming-messages', aiReplies: 'ai-replies', outgoingWhatsapp: 'outgoing-whatsapp' },
    enqueueOutgoingWhatsapp: async (payload, opts = {}) => {
      const key = opts.jobKey || `out-${outbox.length + 1}`;
      // Idempotent like BullMQ jobId: the same key is enqueued once.
      if (!outbox.some(o => o.__key === key)) outbox.push({ ...payload, __key: key });
      return { id: key };
    },
    enqueueAiReply: async (payload) => { aiJobs.push(payload); return { id: `ai-${aiJobs.length}` }; },
    getQueues: () => ({}),
    resolveDebounceMs: () => 0,
  });

  const AIClient = require(path.join(ROOT, 'lib', 'ai-client.js'));
  AIClient.prototype.buildClient = function buildClient() {
    const model = this._modelOverride || this.config.model || 'scripted-model';
    return {
      model,
      openai: {
        chat: {
          completions: {
            create: async (payload) => {
              const system = String(payload.messages?.[0]?.content || '');
              const call = {
                model,
                system,
                messages: payload.messages,
                kind: /final_reply|"decision"/.test(system) ? 'review' : 'draft',
                index: llmCalls.length,
              };
              llmCalls.push(call);
              const out = script ? await script(call) : 'تمام';
              if (out instanceof Error) throw out;
              return { choices: [{ message: { content: String(out) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
            },
          },
        },
      },
    };
  };

  const worker = require(path.join(ROOT, 'src', 'workers', 'ai-worker.js'));

  async function addTenant(config = {}) {
    const userId = await seedTenant(database);
    const full = { learningEnabled: false, memoryMessages: 50, model: 'scripted-model', ...config };
    tenants.set(userId, { config: full, base: JSON.parse(JSON.stringify(full)) });
    await database.query(
      `INSERT INTO bot_configs (user_id, config) VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET config = EXCLUDED.config`,
      [userId, JSON.stringify(config)],
    );
    return userId;
  }

  function setConfig(userId, patch) {
    const t = tenants.get(userId);
    t.config = { ...t.config, ...patch };
  }

  function resetConfig(userId) {
    const t = tenants.get(userId);
    t.config = JSON.parse(JSON.stringify(t.base));
  }

  let seq = 0;
  /** Store inbound customer messages exactly as ingest does, and return the AI job. */
  async function customerSays(userId, sender, texts, { conversationId = null, ageSeconds = 0 } = {}) {
    let convId = conversationId;
    if (!convId) {
      const existing = await database.query('SELECT id FROM conversations WHERE user_id = $1 AND sender = $2', [userId, sender]);
      convId = existing.rows[0]?.id || await seedConversation(database, userId, sender);
    }
    let first = null;
    for (const text of [].concat(texts)) {
      seq += 1;
      const ts = Math.floor(Date.now() / 1000) - ageSeconds;
      // Same DB-sourced monotonic sequence ingest assigns.
      const s = await database.query(
        `UPDATE conversations SET inbound_seq = inbound_seq + 1, last_message_at = NOW()
          WHERE id = $1 AND user_id = $2 RETURNING inbound_seq`,
        [convId, userId],
      );
      const r = await database.query(
        `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, provider_message_id, status, raw_payload, created_at, inbound_seq)
         VALUES ($1, $2, $3, 'inbound', 'user', $4, $5, 'queued_for_ai', $6::jsonb, NOW() - ($7 * INTERVAL '1 second'), $8)
         RETURNING id`,
        [convId, userId, sender, text, `p-${seq}-${Date.now()}`, JSON.stringify({ timestamp: ts }), ageSeconds, s.rows[0].inbound_seq],
      );
      if (!first) first = { id: r.rows[0].id, text };
    }
    return {
      id: `job-${seq}`,
      data: { userId, conversationId: convId, messageId: first.id, sender, providerMessageId: `p-${seq}`, text: first.text },
      attemptsMade: 0,
      opts: { attempts: 3 },
    };
  }

  /** Record a bot reply as already sent (history for memory/repetition scenarios). */
  async function botSaid(userId, conversationId, sender, text, { status = 'sent' } = {}) {
    await database.query(
      `INSERT INTO messages (conversation_id, user_id, sender, direction, role, content, status)
       VALUES ($1, $2, $3, 'outbound', 'assistant', $4, $5)`,
      [conversationId, userId, sender, text, status],
    );
  }

  async function run(job) {
    const before = outbox.length;
    const result = await worker.processAiReply(job);
    return { result, sent: outbox.slice(before) };
  }

  return {
    database,
    worker,
    outbox,
    aiJobs,
    llmCalls,
    addTenant,
    setConfig,
    resetConfig,
    customerSays,
    botSaid,
    run,
    setScript(fn) { script = fn; },
    resetCalls() { llmCalls.length = 0; },
    customerReplies: (sent) => sent.filter(o => !o.escalation),
    teamMessages: (sent) => sent.filter(o => o.escalation === true),
    async handoffs(userId) {
      return (await database.query('SELECT * FROM conversation_handoffs WHERE user_id = $1 ORDER BY id', [userId])).rows;
    },
    async close() { await database.close(); },
  };
}

/**
 * Scripted model helpers.
 *  draftThenRubberStamp(draft): the draft call returns `draft`; any reviewer
 *  call approves it unchanged — i.e. the LLM safety net is ABSENT.
 */
function rubberStamp(draft) {
  return (call) => {
    if (call.kind === 'review') {
      return JSON.stringify({ decision: 'pass', final_reply: draft, intent: 'scripted', unanswered: [], violations: [] });
    }
    return draft;
  };
}

module.exports = { createPipeline, rubberStamp };
