'use strict';

/**
 * Verified order lookup (2026-11-26 rebuild) — provider-agnostic, tenant-scoped.
 *
 * The bot may state an order's status ONLY from a result fetched here, in this
 * turn, from the store's own system. The result travels as `turnEvidence`
 * ({ type:'order', ok:true, text }) so the Claim Guard accepts exactly what was
 * fetched and nothing else. Every failure mode is explicit — the caller turns
 * it into an honest handoff, never a guess:
 *
 *   ok                 verified data (and the customer's identity matched)
 *   need_ref           no order number known yet → ask for it (once)
 *   not_connected      the store has no connected order system
 *   not_found          no order with that number
 *   identity_mismatch  the order belongs to a different phone → do NOT disclose
 *   error              the store system failed / timed out
 *
 * Providers: Salla Admin API v2 (`GET /orders?reference_id=…`, scope
 * orders.read; fields per docs.salla.dev). The Salla token is resolved through
 * an injectable `getSallaToken(userId)`; by default it uses the Salla store
 * registry when that module is deployed, otherwise the tenant is simply
 * "not_connected" (no crash, no guess).
 */

const SALLA_BASE = 'https://api.salla.dev/admin/v2';
const DEFAULT_TIMEOUT_MS = 8000;

function toAsciiDigits(text) {
  return String(text || '').replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

function normalize(text) {
  return toAsciiDigits(text).replace(/[إأآا]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').toLowerCase();
}

// "Where is my order / when does it arrive / order status / tracking".
const ORDER_INTENT_RE = /(?:وين طلبي|وين الطلب|طلبي وين|متى يوصل|متى بيوصل|متى راح يوصل|متي يوصل|ما وصل|ماوصل|ما وصلني|ماوصلني|تاخر الطلب|تاخر طلبي|طلبي تاخر|متاخر|حاله الطلب|حاله طلبي|وش صار على طلبي|وش صار في طلبي|تتبع|رقم التتبع|الشحنه|شحنتي|طلبيتي|اوردري|الاوردر|order status|track)/u;
const ORDER_REF_RE = /(?:(?:رقم\s*)?(?:الطلب|طلبي|طلب|الطلبيه|طلبيتي|اوردر|الاوردر|order)\s*(?:رقم|no\.?|#|:)?\s*#?\s*(\d{4,12}))|(?:^|\s)#(\d{4,12})(?!\d)/iu;
const BARE_NUMBER_RE = /^\s*#?\s*(\d{4,12})\s*$/u;

function detectOrderIntent(text) {
  return ORDER_INTENT_RE.test(normalize(text));
}

/**
 * Order number from the customer's text; a message that is ONLY a number counts
 * when the conversation is already about an order (the bot asked for it).
 */
function extractOrderRef(text, { expectingRef = false } = {}) {
  const t = toAsciiDigits(text);
  const m = t.match(ORDER_REF_RE);
  if (m) return m[1] || m[2] || null;
  if (expectingRef) {
    const bare = t.match(BARE_NUMBER_RE);
    if (bare) return bare[1];
  }
  return null;
}

// Last 9 digits of a Saudi/E.164-ish number: tolerant of 966 / 0 / +966 forms.
function phoneKey(value) {
  const digits = toAsciiDigits(value).replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : null;
}

function pickName(obj) {
  if (!obj) return '';
  return String(obj.customized?.name || obj.name || obj.slug || '').trim();
}

function formatOrderEvidence(order, ref) {
  const status = pickName(order.status);
  const shipping = String(order.shipping_status || '').trim();
  const total = order.amounts?.total;
  const date = order.date?.date ? String(order.date.date).slice(0, 10) : '';
  const parts = [`الطلب رقم ${order.reference_id || ref}`];
  if (status) parts.push(`حالة الطلب: ${status}`);
  if (shipping) parts.push(`حالة الشحن: ${shipping}`);
  if (order.payment_method) parts.push(`طريقة الدفع: ${order.payment_method}`);
  if (order.is_pending_payment === true) parts.push('الدفع: بانتظار الدفع');
  if (total && total.amount != null) parts.push(`الإجمالي: ${total.amount} ${total.currency || ''}`.trim());
  if (date) parts.push(`تاريخ الطلب: ${date}`);
  return parts.join(' — ');
}

async function defaultGetSallaToken(userId) {
  try {
    // Present only when the Salla integration module is deployed.
    // eslint-disable-next-line global-require
    const stores = require('../salla/salla-stores');
    if (typeof stores.getAccessTokenForUser === 'function') return await stores.getAccessTokenForUser(userId);
  } catch (_err) { /* module not deployed → not connected */ }
  return null;
}

async function fetchJson(url, { token, timeoutMs, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    let body = null;
    try { body = await res.json(); } catch (_) { body = null; }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {object} args
 * @param {string} args.userId          tenant
 * @param {string} args.orderRef        number the customer gave
 * @param {string} args.customerPhone   WhatsApp number of THIS conversation
 * @param {object} [deps]               { getSallaToken, fetch, timeoutMs }
 */
// Process-wide provider wiring (the Salla module registers its token resolver
// here when deployed; tests inject a fake). Per-call deps still win.
const providerDefaults = {};
function configureOrderLookup(defaults = {}) {
  Object.assign(providerDefaults, defaults);
}

async function lookupOrder({ userId, orderRef, customerPhone } = {}, callDeps = {}) {
  const deps = { ...providerDefaults, ...callDeps };
  if (!orderRef) return { status: 'need_ref' };
  const getToken = deps.getSallaToken || defaultGetSallaToken;
  let token = null;
  try { token = await getToken(userId); } catch (_) { token = null; }
  if (!token) return { status: 'not_connected', provider: null };

  const url = `${deps.base || SALLA_BASE}/orders?reference_id=${encodeURIComponent(orderRef)}`;
  let res;
  try {
    res = await fetchJson(url, { token, timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT_MS, fetchImpl: deps.fetch });
  } catch (err) {
    return { status: 'error', provider: 'salla', error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err) };
  }
  if (res.status === 401 || res.status === 403) return { status: 'error', provider: 'salla', error: 'unauthorized' };
  if (res.status >= 400 || !res.body) return { status: 'error', provider: 'salla', error: `http_${res.status}` };
  const list = Array.isArray(res.body.data) ? res.body.data : (res.body.data ? [res.body.data] : []);
  const order = list.find(o => String(o?.reference_id) === String(orderRef)) || null;
  if (!order) return { status: 'not_found', provider: 'salla' };

  // Privacy: disclose only to the customer who owns the order.
  const orderPhone = phoneKey(`${order.customer?.mobile_code || ''}${order.customer?.mobile || ''}`) || phoneKey(order.customer?.mobile);
  const senderPhone = phoneKey(customerPhone);
  if (!orderPhone || !senderPhone || orderPhone !== senderPhone) {
    return { status: 'identity_mismatch', provider: 'salla' };
  }
  const text = formatOrderEvidence(order, orderRef);
  return { status: 'ok', provider: 'salla', evidence: { type: 'order', ok: true, text } };
}

/** The prompt block that tells the model EXACTLY what it may say about orders this turn. */
function buildOrderPromptBlock(result) {
  if (!result) return '';
  switch (result.status) {
    case 'ok':
      return `\n\n<بيانات_طلب_موثقة>\nهذه بيانات الطلب كما جُلبت الآن من نظام المتجر (موثقة):\n${result.evidence.text}\nأجب العميل منها فقط وباختصار. لا تضف موعد وصول أو رقم تتبع أو أي تفصيل غير مذكور هنا.\n</بيانات_طلب_موثقة>`;
    case 'need_ref':
      return '\n\n<الطلبات>\nالعميل يسأل عن طلبه ورقم الطلب غير معروف. اطلب رقم الطلب بجملة قصيرة واحدة (مثل: «أبشر، ممكن رقم طلبك؟»). لا تذكر أي حالة أو موعد.\n</الطلبات>';
    case 'identity_mismatch':
      return '\n\n<الطلبات>\nرقم الطلب المذكور غير مرتبط برقم جوال هذا العميل، فلا يجوز مشاركة أي معلومة عنه. لا تذكر حالة الطلب ولا تفاصيله. قل إنك تتأكد وترجع له، وأضف علامة [تحويل:المسؤول|تحقق هوية طلب].\n</الطلبات>';
    case 'not_found':
      return '\n\n<الطلبات>\nلم يُعثر على طلب بهذا الرقم في نظام المتجر. اطلب من العميل التأكد من رقم الطلب بجملة قصيرة. لا تخمّن أي حالة.\n</الطلبات>';
    case 'not_connected':
    case 'error':
    default:
      return '\n\n<الطلبات>\nلا يمكنك الآن التحقق من حالة الطلبات (لا توجد بيانات طلبات متاحة). ممنوع ذكر أي حالة أو موعد شحن أو توصيل. قل للعميل إنك تتأكد له وترجع له، وأضف علامة [تحويل:المسؤول|استفسار عن حالة طلب].\n</الطلبات>';
  }
}

module.exports = {
  configureOrderLookup,
  detectOrderIntent,
  extractOrderRef,
  phoneKey,
  formatOrderEvidence,
  lookupOrder,
  buildOrderPromptBlock,
};
