'use strict';

// Platform model policy (owner decision 2026-11-28): tenants on the legacy
// default run the platform model; explicit choices are kept; env rollback.
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyPlatformModel, fallbackModelFor } = require('../lib/ai-client');

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('legacy default (gpt-4o / empty) → gpt-5.4-mini; explicit other model kept', () => withEnv({ AI_PLATFORM_MODEL: undefined }, () => {
  assert.equal(applyPlatformModel({ model: 'gpt-4o' }).model, 'gpt-5.4-mini');
  assert.equal(applyPlatformModel({ model: '' }).model, 'gpt-5.4-mini');
  assert.equal(applyPlatformModel({ model: 'gpt-6.2-sol' }).model, 'gpt-6.2-sol');
}));

test('rollback: AI_PLATFORM_MODEL=gpt-4o restores the old model without a deploy', () => withEnv({ AI_PLATFORM_MODEL: 'gpt-4o' }, () => {
  assert.equal(applyPlatformModel({ model: 'gpt-4o' }).model, 'gpt-4o');
}));

test('backup model defaults to gpt-4o, tenant/env override, "none" disables', () => {
  withEnv({ AI_FALLBACK_MODEL: undefined }, () => assert.equal(fallbackModelFor({}), 'gpt-4o'));
  withEnv({ AI_FALLBACK_MODEL: 'gpt-6-luna' }, () => assert.equal(fallbackModelFor({}), 'gpt-6-luna'));
  withEnv({ AI_FALLBACK_MODEL: 'none' }, () => assert.equal(fallbackModelFor({}), ''));
  assert.equal(fallbackModelFor({ fallbackModel: 'x' }), 'x');
});
