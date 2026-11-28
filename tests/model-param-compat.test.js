'use strict';

// Newer models reject max_tokens / custom temperature / some reasoning_effort
// values. The compat layer learns per model and retries — no hardcoded names.
const test = require('node:test');
const assert = require('node:assert/strict');
const { withModelCompat, adaptPayloadForModel } = require('../lib/ai-client');

function fakeNewModel() {
  const seen = [];
  const openai = { chat: { completions: { create: async (p) => {
    seen.push(p);
    if (p.max_tokens != null) throw Object.assign(new Error("400 Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."), { status: 400 });
    if (p.temperature != null && p.temperature !== 1) throw Object.assign(new Error("400 Unsupported value: 'temperature' does not support 0.45 with this model."), { status: 400 });
    return { choices: [{ message: { content: 'هلا' } }] };
  } } } };
  return { openai, seen };
}

test('learns max_completion_tokens + no temperature, then sends the adapted payload directly', async () => {
  const { openai, seen } = fakeNewModel();
  const c = withModelCompat(openai, {});
  const r = await c.chat.completions.create({ model: 'next-gen-x', max_tokens: 800, temperature: 0.45, messages: [] });
  assert.equal(r.choices[0].message.content, 'هلا');
  const last = seen[seen.length - 1];
  assert.equal(last.max_tokens, undefined);
  assert.ok(last.max_completion_tokens >= 800, 'headroom for reasoning tokens');
  assert.equal(last.temperature, undefined);
  const before = seen.length;
  await c.chat.completions.create({ model: 'next-gen-x', max_tokens: 800, temperature: 0.45, messages: [] });
  assert.equal(seen.length, before + 1, 'cached capabilities → no failed round-trips next time');
});

test('old models keep their payload untouched', () => {
  const p = { model: 'old', max_tokens: 100, temperature: 0.4 };
  assert.deepEqual(adaptPayloadForModel(p, {}), p);
});

test('non-parameter errors are not swallowed', async () => {
  const openai = { chat: { completions: { create: async () => { throw Object.assign(new Error('rate limit'), { status: 429 }); } } } };
  await assert.rejects(() => withModelCompat(openai).chat.completions.create({ model: 'm', messages: [] }), /rate limit/);
});
