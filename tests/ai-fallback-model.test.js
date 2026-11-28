'use strict';

// AI availability (2026-11-26 rebuild):
//  - a provider outage on the primary model re-runs the SAME pipeline on the
//    configured backup model (tenant config.fallbackModel / AI_FALLBACK_MODEL);
//  - a content/400 error never burns a second model;
//  - a reviewer outage in the live pipeline surfaces a retryable error instead
//    of sending the customer a "try again later" non-answer.

const test = require('node:test');
const assert = require('node:assert/strict');
const AIClient = require('../lib/ai-client');

// These tests script one model for drafting AND reviewing.
process.env.AI_REVIEW_MODEL = 'same';

const silent = { info() {}, warn() {}, error() {} };

function makeClient(config, behaviour) {
  const ai = new AIClient({ storeName: 'متجر تجريبي', model: 'primary-model', ...config }, silent, { record() {} });
  const calls = [];
  ai.buildClient = function buildClient() {
    const model = this._modelOverride || 'primary-model';
    return {
      model,
      openai: { chat: { completions: { create: async (payload) => {
        calls.push(model);
        return behaviour(model, payload, calls.length);
      } } } },
    };
  };
  ai.lastCallAt = 0;
  return { ai, calls };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
}

const OFF = { REPLY_VALIDATOR_ENABLED: 'false', REPLY_QUALITY_GATE_ENABLED: 'false' };

test('primary 503 outage → the backup model answers through the same pipeline', () => withEnv(OFF, async () => {
  const { ai, calls } = makeClient({ fallbackModel: 'backup-model' }, (model) => {
    if (model === 'primary-model') { const e = new Error('upstream overloaded'); e.status = 503; throw e; }
    return { choices: [{ message: { content: 'أبشر، الشحن خلال يومين' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  });
  const reply = await ai.getReply([{ role: 'user', content: 'متى يوصل؟' }], { maxRetries: 0 });
  assert.equal(reply.length > 0, true);
  assert.equal(ai.lastDebug.fallbackModelUsed, 'backup-model');
  assert.deepEqual(calls, ['primary-model', 'backup-model']);
  assert.equal(ai._modelOverride, null, 'override is cleared after the fallback attempt');
}));

test('a content/400 error never burns the backup model', () => withEnv(OFF, async () => {
  const { ai, calls } = makeClient({ fallbackModel: 'backup-model' }, () => {
    const e = new Error('invalid request: bad message format'); e.status = 400; throw e;
  });
  await assert.rejects(() => ai.getReply([{ role: 'user', content: 'هلا' }], { maxRetries: 0 }), /invalid request/);
  assert.deepEqual(calls, ['primary-model']);
}));

test('no backup configured → the original error propagates (job-level retry decides)', () => withEnv(OFF, async () => {
  const { ai } = makeClient({}, () => { const e = new Error('rate limit'); e.status = 429; throw e; });
  await assert.rejects(() => ai.getReply([{ role: 'user', content: 'هلا' }], { maxRetries: 0 }), /rate limit/);
}));

test('reviewer outage in the live pipeline → retryable AI_REVIEW_UNAVAILABLE, never "try again later" text', () =>
  withEnv({ REPLY_VALIDATOR_ENABLED: 'false', REPLY_QUALITY_GATE_ENABLED: 'true' }, async () => {
    const { ai } = makeClient({}, (model, payload, n) => {
      // A claim-free draft: the deterministic guard has nothing to block, so the
      // ONLY safety net left is the (failing) reviewer → must surface an error.
      if (n === 1) return { choices: [{ message: { content: 'حياك الله، تفضل' } }] };
      throw new Error('reviewer timeout');
    });
    await assert.rejects(
      () => ai.getReply([{ role: 'user', content: 'أقدر أرجع المنتج؟' }], { maxRetries: 0, reviewFailure: 'throw' }),
      (err) => err.code === 'AI_REVIEW_UNAVAILABLE',
    );
  }));

test('reviewer outage on the primary → backup model gets a chance', () =>
  withEnv({ REPLY_VALIDATOR_ENABLED: 'false', REPLY_QUALITY_GATE_ENABLED: 'true' }, async () => {
    const { ai, calls } = makeClient({ fallbackModel: 'backup-model' }, (model, payload) => {
      if (model === 'primary-model') {
        if (calls.filter(c => c === 'primary-model').length === 1) return { choices: [{ message: { content: 'مسودة' } }] };
        throw new Error('reviewer 503 unavailable');
      }
      // backup: every call returns a valid reviewer verdict (also usable as a draft)
      return { choices: [{ message: { content: JSON.stringify({ decision: 'pass', final_reply: 'أبشر، أتأكد لك وأرجع لك', intent: 'x', unanswered: [], violations: [] }) } }] };
    });
    const reply = await ai.getReply([{ role: 'user', content: 'سؤال' }], { maxRetries: 0, reviewFailure: 'throw' });
    assert.ok(reply.length > 0);
    assert.ok(calls.includes('backup-model'));
  }));

test('isAvailabilityError classifies provider-side vs request errors', () => {
  const { isAvailabilityError } = AIClient;
  assert.equal(isAvailabilityError(Object.assign(new Error('x'), { status: 503 })), true);
  assert.equal(isAvailabilityError(Object.assign(new Error('x'), { status: 429 })), true);
  assert.equal(isAvailabilityError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), true);
  assert.equal(isAvailabilityError(Object.assign(new Error('x'), { code: 'AI_REVIEW_UNAVAILABLE' })), true);
  assert.equal(isAvailabilityError(Object.assign(new Error('bad request'), { status: 400 })), false);
});
