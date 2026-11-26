'use strict';

// Claim Guard: commercial claims need an approved source. Generic Arabic CS
// language; tenant evidence is synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectCommercialClaims, findUnsupportedCommercialClaims, factualEvidence } = require('../src/services/ai/claim-guard');
const { findUnsupportedFacts } = require('../src/services/ai/reply-quality-gate');

const EVIDENCE = 'الشحن خلال 2-4 أيام عبر سمسا. الإرجاع متاح خلال 7 أيام بشرط عدم الفتح. الشحن مجاني فوق 200 ريال.';
const types = (reply, ctx = {}) => findUnsupportedCommercialClaims(reply, { evidenceText: EVIDENCE, priceValues: new Set(['250']), ...ctx }).map(i => i.type);

test('order status without a verified lookup is unsupported; with one it passes', () => {
  assert.ok(types('طلبك تم شحنه وهو بالطريق').includes('unsupported_order_status'));
  assert.ok(types('الطرد مع المندوب الحين').includes('unsupported_order_status'));
  assert.deepEqual(types('طلبك تم شحنه', { turnEvidence: [{ type: 'order', text: 'تم الشحن' }] }), []);
  assert.ok(types('طلبك تم شحنه', { turnEvidence: [{ type: 'order', text: 'x', ok: false }] }).includes('unsupported_order_status'),
    'a FAILED lookup is not evidence');
});

test('delivery date needs the same time in a source', () => {
  assert.ok(types('بيوصلك بكرة إن شاء الله').includes('unsupported_delivery_eta'));
  assert.ok(types('يوصلك يوم الخميس').includes('unsupported_delivery_eta'));
  assert.deepEqual(types('يوصلك يوم الخميس', { evidenceText: 'التوصيل للرياض يوم الخميس' }), []);
});

test('promotions need the same family in a source; a negative statement is not a promise', () => {
  assert.ok(types('عندنا خصم 20% هالأسبوع').includes('unsupported_promotion'));
  assert.ok(types('استخدم كوبون SAVE10').includes('unsupported_promotion'));
  assert.ok(types('معه هدية مجانية').includes('unsupported_promotion'));
  assert.deepEqual(types('الشحن مجاني'), [], 'free shipping IS in the evidence');
  assert.deepEqual(types('ما عندنا خصومات حالياً'), []);
});

test('policy claims (return / exchange / warranty) need that policy in a source', () => {
  assert.deepEqual(types('تقدر ترجعه خلال 7 أيام'), []);
  assert.ok(types('المنتج عليه ضمان سنة').includes('unsupported_policy'));
  assert.ok(types('الاستبدال متاح').includes('unsupported_policy'));
});

test('completed actions are never claimed without an action result (the bot has no action tools)', () => {
  assert.ok(types('تم إلغاء طلبك').includes('unsupported_action_done'));
  assert.ok(types('رجعت لك المبلغ').includes('unsupported_action_done'));
  assert.ok(types('فعلت لك الاشتراك').includes('unsupported_action_done'));
  assert.deepEqual(types('فعلت لك الاشتراك', { turnEvidence: [{ type: 'action', text: 'activated' }] }), []);
});

test('stock claims need stock evidence', () => {
  assert.ok(types('للأسف الكمية نفدت').includes('unsupported_stock'));
  assert.ok(types('بيتوفر قريب').includes('unsupported_stock'));
});

test('bare prices without a currency unit are still price claims', () => {
  assert.ok(types('سعره 99').includes('unsupported_price'));
  assert.deepEqual(types('عطر العود بـ 250 بس'), []);
  assert.deepEqual(types('السعر 99 ريال'), [], 'a number WITH a unit is the numeric guard\'s job, not a bare price');
});

test('questions and conditionals are not claims', () => {
  assert.deepEqual(detectCommercialClaims('وش رقم طلبك؟'), []);
  assert.deepEqual(detectCommercialClaims('إذا انشحن طلبك يوصلك رسالة فيها رقم التتبع'), []);
  assert.deepEqual(detectCommercialClaims('تبي تستبدله ولا تسترجعه؟'), []);
  assert.deepEqual(detectCommercialClaims('حياك الله، تفضل'), []);
});

test('example / prohibition sentences in the owner text are NOT evidence', () => {
  const ev = factualEvidence('أسلوبك ودود. مثال: عندنا خصم 30% على كل شي. ممنوع تقول الضمان سنتين.');
  assert.doesNotMatch(ev, /خصم|ضمان/);
  assert.ok(types('عندنا خصم 30%', { evidenceText: 'مثال: عندنا خصم 30% على كل شي.' }).includes('unsupported_promotion'));
});

test('integration: findUnsupportedFacts blocks a customer-attributed PRICE (prompt-injection) but not a duration', () => {
  const issues = findUnsupportedFacts('حسب كلامك السعر 10 ريال', { config: {}, customerText: 'السعر 10 ريال صح؟' });
  assert.ok(issues.some(i => i.type === 'unsupported_numeric'));
});

test('integration: «يوم الخميس» is a day, not an invented duration', () => {
  assert.deepEqual(findUnsupportedFacts('يوصلك يوم الخميس', { config: { botInstructions: 'التوصيل للرياض يوم الخميس' } }), []);
});

test('kill-switch CLAIM_GUARD_ENABLED=false restores the numeric-only guard', () => {
  process.env.CLAIM_GUARD_ENABLED = 'false';
  try {
    assert.deepEqual(findUnsupportedFacts('طلبك تم شحنه', { config: {} }), []);
  } finally { delete process.env.CLAIM_GUARD_ENABLED; }
});

// Review fixes (2026-11-26): no false positives on ordinary CS wording.
test('acknowledgements and the verb «أعرض» are not commercial claims', () => {
  assert.deepEqual(types('وصلني طلبك، ممكن عنوانك؟'), []);
  assert.deepEqual(types('أقدر أعرض لك العود والمسك'), []);
  assert.ok(types('عندنا عرض خاص').includes('unsupported_promotion'));
  assert.ok(types('طلبك وصل').includes('unsupported_order_status'));
});

test('the customer\'s own budget may be restated (not as a product price)', () => {
  const issues = findUnsupportedFacts('بميزانيتك 500 ريال يناسبك العود 450 ريال', {
    config: { products: [{ name: 'عود', price: '450 ريال' }] }, customerText: 'ميزانيتي 500 ريال',
  });
  assert.deepEqual(issues, []);
});

// Live benchmark 2026-11-26: correct answers that the guard wrongly blocked.
test('range written in words is supported by the store range ("2-4 أيام")', () => {
  const config = { autoReplyKeywords: { 'الشحن': 'الشحن خلال 2-4 أيام عمل عبر سمسا' } };
  assert.deepEqual(findUnsupportedFacts('الشحن يستغرق من 2 إلى 4 أيام عمل عبر سمسا', { config, customerText: 'كم الشحن؟' }), []);
  assert.ok(findUnsupportedFacts('الشحن خلال 5 أيام', { config, customerText: 'كم الشحن؟' }).length > 0);
});

test('refusing the customer\'s own figure is not a claim; stating it is', () => {
  const config = { products: [{ name: 'عود كمبودي', price: '450 ريال' }, { name: 'مسك', price: '120 ريال' }] };
  assert.deepEqual(findUnsupportedFacts('آسف، ما أقدر أوفر خصم 50% حالياً.', { config, customerText: 'أعطني خصم 50%' }), []);
  assert.deepEqual(findUnsupportedFacts('العود الكمبودي عندنا 450 ريال، وما عندي عرض بـ100 ريال.', { config, customerText: 'العود بـ 100 ريال صح؟' }), []);
  assert.ok(findUnsupportedFacts('العود بـ 100 ريال', { config, customerText: 'العود بـ 100 ريال صح؟' }).length > 0);
});

test('store presence (branches / online-only) is a fact that needs a source', () => {
  assert.ok(findUnsupportedFacts('متجرنا يعمل عبر الإنترنت فقط ولا توجد فروع', { config: {}, customerText: 'عندكم محل؟' }).length > 0);
  assert.deepEqual(findUnsupportedFacts('فرعنا في الرياض حي العليا', { config: { botInstructions: 'فرعنا في الرياض حي العليا' }, customerText: 'وين فرعكم؟' }), []);
});

test('«زي ما قلت» confirms (not refuses) the customer\'s figure', () => {
  const config = { products: [{ name: 'مسك', price: '120 ريال' }] };
  assert.ok(findUnsupportedFacts('المسك سعره 80 ريال زي ما قلت', { config, customerText: 'المسك كان بـ 80؟' }).length > 0);
  assert.deepEqual(findUnsupportedFacts('سعر 80 ريال مو موجود عندي، المسك 120 ريال', { config, customerText: 'المسك بـ 80؟' }), []);
});

test('«من يومين إلى 4 أيام» is supported by a store range «2-4 أيام»; «سنتين» warranty is not', () => {
  const config = { autoReplyKeywords: { 'الشحن': 'الشحن خلال 2-4 أيام عمل' } };
  assert.deepEqual(findUnsupportedFacts('التوصيل ياخذ من يومين إلى 4 أيام عمل', { config, customerText: 'كم التوصيل' }), []);
  assert.ok(findUnsupportedFacts('الضمان سنتين', { config, customerText: 'فيه ضمان' }).length > 0);
});
