'use strict';

// Verified order lookup: provider failure modes, identity check, prompt block.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/services/commerce/order-lookup');

const ORDER = {
  id: 9001, reference_id: 224466,
  status: { id: 1, name: 'قيد التنفيذ', slug: 'in_progress', customized: { id: 2, name: 'تم الشحن' } },
  shipping_status: 'خرج للتوصيل', payment_method: 'mada', is_pending_payment: false,
  customer: { mobile: 501234567, mobile_code: '+966', full_name: 'عميل' },
  amounts: { total: { amount: 189, currency: 'SAR' } },
  date: { date: '2026-11-20 10:00:00.000000' },
};
const okFetch = async () => ({ status: 200, json: async () => ({ data: [ORDER] }) });
const deps = (over = {}) => ({ getSallaToken: async () => 'tok', fetch: okFetch, ...over });

test('detectOrderIntent / extractOrderRef understand Saudi phrasing and Arabic digits', () => {
  assert.equal(L.detectOrderIntent('وين طلبي؟'), true);
  assert.equal(L.detectOrderIntent('متى يوصل'), true);
  assert.equal(L.detectOrderIntent('كم سعر العطر؟'), false);
  assert.equal(L.extractOrderRef('رقم طلبي ٢٢٤٤٦٦'), '224466');
  assert.equal(L.extractOrderRef('224466'), null, 'a bare number is not an order ref out of context');
  assert.equal(L.extractOrderRef('224466', { expectingRef: true }), '224466');
});

test('ok: verified data for the order OWNER', async () => {
  const r = await L.lookupOrder({ userId: 'u', orderRef: '224466', customerPhone: '966501234567@s.whatsapp.net' }, deps());
  assert.equal(r.status, 'ok');
  assert.match(r.evidence.text, /تم الشحن/);
  assert.match(r.evidence.text, /خرج للتوصيل/);
  assert.match(L.buildOrderPromptBlock(r), /بيانات_طلب_موثقة/);
});

test('identity mismatch: another number never receives the order details', async () => {
  const r = await L.lookupOrder({ userId: 'u', orderRef: '224466', customerPhone: '966559999999' }, deps());
  assert.equal(r.status, 'identity_mismatch');
  assert.equal(r.evidence, undefined);
  assert.match(L.buildOrderPromptBlock(r), /لا يجوز مشاركة/);
});

test('no number → need_ref; not connected / errors / not found are explicit', async () => {
  assert.equal((await L.lookupOrder({ userId: 'u', orderRef: null }, deps())).status, 'need_ref');
  assert.equal((await L.lookupOrder({ userId: 'u', orderRef: '1', customerPhone: 'x' }, { getSallaToken: async () => null })).status, 'not_connected');
  assert.equal((await L.lookupOrder({ userId: 'u', orderRef: '1', customerPhone: 'x' }, deps({ fetch: async () => ({ status: 500, json: async () => ({}) }) }))).status, 'error');
  assert.equal((await L.lookupOrder({ userId: 'u', orderRef: '1', customerPhone: 'x' }, deps({ fetch: async () => ({ status: 401, json: async () => ({}) }) }))).status, 'error');
  assert.equal((await L.lookupOrder({ userId: 'u', orderRef: '777777', customerPhone: '966501234567' }, deps())).status, 'not_found');
  const thrown = await L.lookupOrder({ userId: 'u', orderRef: '1', customerPhone: 'x' }, deps({ fetch: async () => { throw new Error('ECONNRESET'); } }));
  assert.equal(thrown.status, 'error');
  assert.match(L.buildOrderPromptBlock(thrown), /ممنوع ذكر أي حالة/);
});

test('need_ref prompt asks for the number in one short line', () => {
  assert.match(L.buildOrderPromptBlock({ status: 'need_ref' }), /ممكن رقم طلبك/);
});
