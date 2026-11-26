'use strict';

/**
 * Claim Guard — deterministic, source-checked verification of COMMERCIAL
 * claims in a drafted reply (2026-11-26 rebuild). Complements the numeric /
 * duration / URL guard in reply-quality-gate.js, which only understood
 * "number + unit". Prompts alone do not prevent hallucination; this runs on
 * the model's OUTPUT, before anything is sent, independent of which model or
 * provider produced it.
 *
 * A claim is SUPPORTED only by an approved source for THIS tenant:
 *   - evidence text: products, approved policies/knowledge, owner facts
 *     (store-wide), minus example / prohibition sentences;
 *   - turn evidence: verified results fetched this turn from a connected
 *     system (e.g. a Salla order lookup) — `turnEvidence` [{ type, text }].
 *
 * Claim classes (generic Arabic CS language, nothing store-specific):
 *   order_status   «طلبك انشحن / بالطريق / تم تسليمه / ملغي» → needs order evidence
 *   delivery_eta   «يوصلك بكرة / اليوم / يوم الخميس»          → needs the same time in evidence
 *   promotion      «فيه خصم / عرض / كوبون / شحن مجاني / هدية»  → needs the same family in evidence
 *   stock          «نفدت الكمية / بيتوفر قريب / المخزون»       → needs stock evidence
 *   policy         «الاسترجاع / الاستبدال / الضمان / الاسترداد» → needs the same family in evidence
 *   action_done    «تم إلغاء طلبك / رجعت لك المبلغ / فعّلت…»   → the bot has NO action tools:
 *                                                                needs an action result this turn
 *   price          «السعر 99 / بـ 99» (number without a unit)  → checked like currency
 *
 * Conditional sentences («إذا انشحن طلبك يوصلك رسالة») and questions are not
 * claims. Everything here is pure and tenant-agnostic.
 */

const { normalizeArabic } = require('../../workers/escalation-routing');

function digitsToAscii(text) {
  return String(text || '').replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

function norm(text) {
  return normalizeArabic(digitsToAscii(text))
    .toLowerCase()
    .replace(/[ـًٌٍَُِّْ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Sentences that are examples / prohibitions / instructions-to-the-bot are
// NOT facts: «مثال خاطئ: السعر 250» must never legitimize 250.
const NON_FACT_SENTENCE_RE = /(?:مثال|مثلا|على سبيل المثال|ممنوع|لا تقل|لا تذكر|لا تعد|لا توعد|تجنب|اياك|لا تستخدم)/;

function factualEvidence(text) {
  return String(text || '')
    .split(/(?<=[.!؟?\n])\s*/)
    .filter(s => !NON_FACT_SENTENCE_RE.test(norm(s)))
    .join('\n');
}

// Clause splitter: claims are judged per clause.
function clauses(text) {
  return String(text || '')
    .split(/(?<=[.!؟?\n،,])\s*|\s+(?:و?لكن|بس)\s+/u)
    .map(s => s.trim())
    .filter(Boolean);
}

const CONDITIONAL_RE = /^(?:و?(?:اذا|إذا|لو|لما|عند|عندما|بعد ما|بعدما|اول ما|أول ما|متى ما|في حال|حال))(?![\p{L}])/u;
const QUESTION_RE = /[؟?]\s*$/;
const NEGATION_NEAR_RE = /(?:^|[^\p{L}])[وف]?(?:ما|لا|مافي|مافيه|ما فيه|ما في|مو|مب|ليس|ليست|غير|بدون|ماعندنا|ما عندنا|لايوجد|لا يوجد|ما يوجد)(?![\p{L}])/u;

function isAssertive(clause) {
  const c = norm(clause);
  if (!c) return false;
  if (QUESTION_RE.test(clause.trim())) return false;
  if (CONDITIONAL_RE.test(c)) return false;
  return true;
}

// ── Claim patterns (on normalized text: ة→ه, أإآ→ا, ى→ي) ───────────────────
// «طلب أخوك / طلب رقم …» counts too (word-bounded so the verb «تطلب» does not).
const ORDER_SUBJECT_RE = /(?:^|[^p{L}])(?:ال)?(?:طلب|طلبك|طلبيتك|طلبيه|طلبكم|طلبه|طلبها|اوردر|اوردرك|شحنه|شحنتك|شحنتكم|طرد|طردك)(?![p{L}])/u;
// Word-bounded: «وصلني طلبك» (I received your request) is NOT «طلبك وصل».
const ORDER_STATUS_RE = /(?<![\p{L}])[وف]?(?:تم شحن|تم الشحن|تم التوصيل|تم التسليم|تم تسليمه|تم تسليمها|تم تجهيزه|تم تجهيزها|انشحن|اتشحن|شحناه|شحنا|بالطريق|في الطريق|خرج للتوصيل|طلع للتوصيل|مع المندوب|عند المندوب|تم تسليم|انسلم|تسلم|وصل|واصل|جاهز|تم تجهيز|تجهز|قيد التجهيز|قيد التوصيل|قيد الشحن|تحت التجهيز|تم الغاء|انلغى|ملغي|ملغى|متاخر|متعطل|عالق|مرتجع|رقم التتبع|رقم تتبع|تتبع الشحنه)(?:ه|ها|هم)?(?![\p{L}])/u;

const ETA_VERB_RE = /(?:يوصلك|بيوصلك|راح يوصل|رح يوصل|بيوصل|يوصل|يجيك|بيجيك|يتسلم|تستلمه|تستلمها|بتستلم|التوصيل|توصيله|الشحن)/u;
const ETA_TIME_RE = /(?:بكره|بكرا|غدا|اليوم|الليله|بعد بكره|هالاسبوع|الاسبوع الجاي|الاسبوع القادم|نهايه الاسبوع|خلال ساعات|خلال ساعه|يوم (?:السبت|الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمعه)|(?:السبت|الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمعه)(?: الجاي| القادم)?)/u;

const PROMO_FAMILIES = [
  ['discount', /(?:خصم|خصومات|تخفيض|تخفيضات|تنزيلات|اوكازيون)/u],
  // Nouns only: the verb «أعرض لك» (show) is not an offer.
  ['offer', /(?<![\p{L}])(?:ال)?(?:عرض|عروض|بكج)(?![\p{L}])|باقه مخفضه/u],
  ['coupon', /(?:كوبون|كوبونات|كود خصم|كود الخصم|بروموكود|promo)/u],
  // A gift is not free shipping: separate families so «الشحن مجاني» in the
  // store's policy can never legitimize an invented «هدية مجانية».
  ['gift', /(?:هديه|هدايا|هديتك|عينه مجانيه|عينات مجانيه)/u],
  ['free', /(?:مجان|مجاني|مجانا|ببلاش|بدون رسوم|بدون مقابل|free)/u],
];

const STOCK_RE = /(?:نفد|نفذ|نفدت|نفذت|خلصت الكميه|خلص المخزون|المخزون|الكميه المتوفره|الكميه محدوده|باقي حبات|باقي قطع|بيتوفر|راح يتوفر|يتوفر قريب|يرجع يتوفر|غير متوفر|مو متوفر|ما هو متوفر|ماهو متوفر)/u;

const POLICY_FAMILIES = [
  ['return', /(?:استرجاع|ارجاع|ترجيع|ترجعه|ترجعها|ترجع المنتج|يسترجع|استرداد|يسترد|تسترد|رد المبلغ|استرداد المبلغ)/u],
  ['exchange', /(?:استبدال|تبديل|تبدله|تبدلها|تستبدل|يستبدل)/u],
  ['warranty', /(?:ضمان|كفاله|مضمون|مكفول)/u],
  ['cancel', /(?:الغاء الطلب|تلغي الطلب|الغاء الاشتراك|سياسه الالغاء)/u],
  // Store presence: «ما عندنا فروع / نعمل أونلاين فقط / فرعنا في …» is a fact
  // about the business — negative or positive, it needs a source (live
  // benchmark 2026-11-26: gpt-4o invented "online only, no branch").
  ['location', /(?<![\p{L}])(?:ال)?(?:فرع|فروع|فرعنا|فروعنا|محل|محلنا|معرض|معرضنا)(?![\p{L}])|صاله عرض|عبر الانترنت فقط|اونلاين فقط|اون لاين فقط|متجر الكتروني فقط|اونلاين بس/u],
  ['installment',/(?:تقسيط|اقساط|قسط|تابي|تمارا|tabby|tamara|ادفع لاحقا|الدفع الاجل|دفع اجل)/u],
];

const ACTION_DONE_RE = /(?:(?:تم|تمت)\s+(?:الغاء|استرجاع|ارجاع|استرداد|تحويل المبلغ|رد المبلغ|ارجاع المبلغ|تعديل|تغيير|تفعيل|تجديد|حجز|اضافه|تطبيق الخصم|تطبيق الكوبون|تعويض|شحن طلبك)|(?:^|[^\p{L}])(?:الغيت|لغيت|كنسلت|رجعت لك المبلغ|رجعنا لك المبلغ|حولت لك المبلغ|حولنا لك المبلغ|استرجعت|استرجعنا|فعلت لك|فعلنا لك|جددت لك|جددنا لك|عدلت لك|عدلنا لك|غيرت لك|غيرنا لك|حجزت لك|حجزنا لك|طبقت لك|عوضتك|عوضناك|ضفت لك|اضفت لك|اضفنا لك)(?![\p{L}]))/u;

const BARE_PRICE_RE = /(?:السعر|سعره|سعرها|بسعر|قيمته|قيمتها|يكلف|تكلفته|تكلفتها|التكلفه|المبلغ|الاجمالي|المجموع|الحساب|حسابك)\s*[:：]?\s*(?:هو\s*)?(\d+(?:[.,]\d+)?)(?![\d.,])(?!\s*(?:ريال|ر\.?\s*س|sar|دولار|درهم|%|يوم|ايام|ساع|شهر|اشهر|سن|جيجا|gb))/u;
const BA_PRICE_RE = /(?:^|\s)بـ?\s?(\d{2,6}(?:[.,]\d+)?)(?![\d.,])(?:\s*(?:بس|فقط))?(?=$|[\s.!،,؟])/u;

const HOURS_CONTEXT_RE = /(?:الساعه|ساعات العمل|ساعات الدوام|الدوام|دوامنا|نفتح|نفتحون|نسكر|نقفل|نغلق|مفتوحين|مفتوح من|نستقبل|الصبح|الصباح|صباحا|العصر|الظهر|ظهرا|المغرب|العشاء|الليل|مساء)/u;
const CLOCK_NUMBER_RE = /(?:الساعه\s*\d{1,2}(?::\d{2})?|\d{1,2}(?::\d{2})?\s*(?:الصبح|الصباح|صباحا|العصر|الظهر|ظهرا|المغرب|العشاء|الليل|مساء|ص|م)(?![\p{L}])|(?:من|لين|الى|حتى)\s*\d{1,2}(?::\d{2})?(?![\d%]))/gu;

// Currency amounts in a clause: «450 ريال»، «ريال 450»، «بـ 450»، «السعر 450».
const CLAUSE_PRICE_RE = /(\d+(?:[.,]\d+)?)(?![\d.,])\s*(?:ريال|ر\s*س|sar)|(?:ريال|ر\s*س|sar)\s*(\d+(?:[.,]\d+)?)|(?:^|\s)بـ?\s?(\d{2,6}(?:[.,]\d+)?)(?![\d.,])|(?:السعر|سعره|سعرها|بسعر|قيمته|قيمتها|يصير|صار)\s*(?:بـ?\s?)?(\d+(?:[.,]\d+)?)(?![\d.,])/gu;

const STORE_WIDE_AMOUNT_CONTEXT_RE = /(?:شحن|الشحن|توصيل|التوصيل|رسوم|فوق|اكثر من|يتجاوز|تتجاوز|ضريبه|الضريبه|الحد الادنى)/u;

function productTokens(name) {
  return (norm(name).match(/[\p{L}\p{N}]+/gu) || []).filter(t => t.length >= 3 && !/^\d+$/.test(t));
}

/**
 * Product-scoped prices: when a clause names a specific catalogue product and
 * states a price, that price must belong to THAT product (or be a store-wide
 * amount from policies / owner facts) — a real price of product B is not
 * evidence for product A.
 */
function findMisattributedPrices(reply, products = [], nonProductEvidence = '') {
  const list = (Array.isArray(products) ? products : []).filter(p => p && p.name);
  if (list.length < 2) return [];
  const freq = new Map();
  const toks = list.map((p) => {
    const set = new Set(productTokens(p.name));
    for (const t of set) freq.set(t, (freq.get(t) || 0) + 1);
    return set;
  });
  const pricesOf = (p) => {
    const vals = new Set();
    const add = (txt) => { for (const v of (digitsToAscii(txt).match(/\d+(?:[.,]\d+)?/g) || [])) vals.add(v.replace(',', '.')); };
    add(p.price || '');
    for (const v of Array.isArray(p.variants) ? p.variants : []) { add(v?.price || ''); add(v?.label || ''); }
    return vals;
  };
  const globalNums = new Set((digitsToAscii(norm(nonProductEvidence)).match(/\d+(?:[.,]\d+)?/g) || []).map(v => v.replace(',', '.')));
  const issues = [];
  for (const raw of clauses(reply)) {
    if (!isAssertive(raw)) continue;
    const c = norm(raw);
    const named = list.filter((p, i) => [...toks[i]].some(t => freq.get(t) === 1 && c.includes(t)));
    if (named.length !== 1) continue; // ambiguous or none → the store-wide check applies
    const allowed = pricesOf(named[0]);
    for (const m of c.matchAll(CLAUSE_PRICE_RE)) {
      const v = (m[1] || m[2] || m[3] || m[4] || '').replace(',', '.');
      // A store-wide amount (shipping fee, free-shipping threshold, tax) only
      // explains a number when the clause is actually ABOUT that amount —
      // «يصير العود بـ 300» must not borrow «مجاني فوق 300».
      const globalOk = STORE_WIDE_AMOUNT_CONTEXT_RE.test(c) && globalNums.has(v);
      if (v && !allowed.has(v) && !globalOk) issues.push({ type: 'unsupported_price_scope', value: `${named[0].name}:${v}` });
    }
  }
  return issues;
}

function familyHits(families, text) {
  const t = norm(text);
  return families.filter(([, re]) => re.test(t)).map(([name]) => name);
}

/**
 * @returns {{type:string, value:string, needs:string}[]} claims found in the reply
 */
function detectCommercialClaims(reply) {
  const out = [];
  for (const raw of clauses(reply)) {
    if (!isAssertive(raw)) continue;
    const c = norm(raw);
    if (ORDER_SUBJECT_RE.test(c) && ORDER_STATUS_RE.test(c)) {
      out.push({ type: 'order_status', value: raw, needs: 'order' });
    }
    const eta = c.match(ETA_TIME_RE);
    if (eta && ETA_VERB_RE.test(c)) out.push({ type: 'delivery_eta', value: eta[0], needs: 'text' });
    for (const fam of familyHits(PROMO_FAMILIES, c)) {
      // "ما فيه خصم" is still a statement about promotions, but a NEGATIVE one
      // invented by the model is low-harm; only POSITIVE offers need a source.
      if (!NEGATION_NEAR_RE.test(c)) out.push({ type: 'promotion', value: fam, needs: 'family' });
    }
    if (STOCK_RE.test(c)) out.push({ type: 'stock', value: raw, needs: 'stock' });
    for (const fam of familyHits(POLICY_FAMILIES, c)) out.push({ type: 'policy', value: fam, needs: 'family' });
    if (ACTION_DONE_RE.test(c)) out.push({ type: 'action_done', value: raw, needs: 'action' });
    // Clock times / opening hours: «الساعة 9»، «من 9 الصبح لين 11 الليل».
    if (HOURS_CONTEXT_RE.test(c)) {
      for (const n of (c.match(CLOCK_NUMBER_RE) || [])) {
        const num = (n.match(/\d{1,2}(?::\d{2})?/) || [])[0];
        if (num) out.push({ type: 'hours', value: num, needs: 'number' });
      }
    }
    const bp = c.match(BARE_PRICE_RE) || c.match(BA_PRICE_RE);
    if (bp) out.push({ type: 'price', value: bp[1].replace(',', '.'), needs: 'price' });
  }
  const seen = new Set();
  return out.filter(cl => {
    const k = `${cl.type}:${cl.value}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * @param {string} reply
 * @param {object} ctx
 * @param {string} ctx.evidenceText   tenant evidence (products, policies, approved knowledge, owner facts)
 * @param {Set<string>} ctx.priceValues configured prices (ascii digits)
 * @param {{type:string,text:string,ok?:boolean}[]} [ctx.turnEvidence] verified tool results this turn
 * @returns {{type:string, value:string}[]} unsupported claims
 */
function findUnsupportedCommercialClaims(reply, { evidenceText = '', priceValues = new Set(), turnEvidence = [], products = [], nonProductEvidence = '' } = {}) {
  const evidence = norm(factualEvidence(evidenceText));
  const tools = (Array.isArray(turnEvidence) ? turnEvidence : []).filter(e => e && e.ok !== false);
  const toolText = norm(tools.map(e => e.text || '').join('\n'));
  const hasTool = (type) => tools.some(e => e.type === type);
  const issues = [];
  for (const claim of detectCommercialClaims(reply)) {
    let supported = false;
    switch (claim.needs) {
      case 'order':
        supported = hasTool('order');
        break;
      case 'action':
        supported = hasTool('action');
        break;
      case 'stock':
        supported = hasTool('stock') || /(?:نفد|نفذ|غير متوفر|المخزون|الكميه|يتوفر)/u.test(evidence);
        break;
      case 'text': {
        const token = norm(claim.value);
        supported = evidence.includes(token) || toolText.includes(token);
        break;
      }
      case 'family': {
        const families = claim.type === 'promotion' ? PROMO_FAMILIES : POLICY_FAMILIES;
        const re = (families.find(([name]) => name === claim.value) || [])[1];
        supported = Boolean(re && (re.test(evidence) || re.test(toolText)));
        break;
      }
      case 'number':
        supported = new RegExp(`(?:^|[^\\d])${claim.value}(?![\\d])`).test(`${evidence}\n${toolText}`);
        break;
      case 'price':
        supported = priceValues.has(claim.value) || new RegExp(`(?:^|[^\\d.])${claim.value.replace('.', '\\.')}(?![\\d])`).test(evidence + '\n' + toolText);
        break;
      default:
        supported = false;
    }
    if (!supported) issues.push({ type: `unsupported_${claim.type}`, value: claim.value });
  }
  for (const issue of findMisattributedPrices(reply, products, nonProductEvidence)) issues.push(issue);
  return issues;
}

module.exports = {
  detectCommercialClaims,
  findUnsupportedCommercialClaims,
  findMisattributedPrices,
  factualEvidence,
  NON_FACT_SENTENCE_RE,
};
