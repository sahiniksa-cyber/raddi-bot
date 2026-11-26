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
const NEGATION_NEAR_RE = /(?:^|[^\p{L}])(?:ما|لا|مافي|مافيه|ما فيه|ما في|مو|مب|ليس|ليست|غير|بدون|ماعندنا|ما عندنا|لايوجد|لا يوجد|ما يوجد)(?![\p{L}])/u;

function isAssertive(clause) {
  const c = norm(clause);
  if (!c) return false;
  if (QUESTION_RE.test(clause.trim())) return false;
  if (CONDITIONAL_RE.test(c)) return false;
  return true;
}

// ── Claim patterns (on normalized text: ة→ه, أإآ→ا, ى→ي) ───────────────────
const ORDER_SUBJECT_RE = /(?:طلبك|طلبيتك|طلبيه|الطلبيه|طلبكم|الطلب|اوردرك|الاوردر|شحنتك|الشحنه|شحنتكم|طردك|الطرد)/u;
const ORDER_STATUS_RE = /(?:تم شحن|انشحن|اتشحن|شحناه|شحنا|بالطريق|في الطريق|خرج للتوصيل|طلع للتوصيل|مع المندوب|عند المندوب|تم تسليم|انسلم|تسلم|وصل|واصل|جاهز|تم تجهيز|تجهز|قيد التجهيز|قيد التوصيل|قيد الشحن|تحت التجهيز|تم الغاء|انلغى|ملغي|ملغى|متاخر|متعطل|عالق|مرتجع|تم استلام|استلمناه|رقم التتبع|رقم تتبع|تتبع الشحنه)/u;

const ETA_VERB_RE = /(?:يوصلك|بيوصلك|راح يوصل|رح يوصل|بيوصل|يوصل|يجيك|بيجيك|يتسلم|تستلمه|تستلمها|بتستلم|التوصيل|توصيله|الشحن)/u;
const ETA_TIME_RE = /(?:بكره|بكرا|غدا|اليوم|الليله|بعد بكره|هالاسبوع|الاسبوع الجاي|الاسبوع القادم|نهايه الاسبوع|خلال ساعات|خلال ساعه|يوم (?:السبت|الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمعه)|(?:السبت|الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمعه)(?: الجاي| القادم)?)/u;

const PROMO_FAMILIES = [
  ['discount', /(?:خصم|خصومات|تخفيض|تخفيضات|تنزيلات|اوكازيون)/u],
  ['offer', /(?:عرض|عروض|بكج|باقه مخفضه)/u],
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
];

const ACTION_DONE_RE = /(?:(?:تم|تمت)\s+(?:الغاء|استرجاع|ارجاع|استرداد|تحويل المبلغ|رد المبلغ|ارجاع المبلغ|تعديل|تغيير|تفعيل|تجديد|حجز|اضافه|تطبيق الخصم|تطبيق الكوبون|تعويض|شحن طلبك)|(?:^|[^\p{L}])(?:الغيت|لغيت|كنسلت|رجعت لك المبلغ|رجعنا لك المبلغ|حولت لك المبلغ|حولنا لك المبلغ|استرجعت|استرجعنا|فعلت لك|فعلنا لك|جددت لك|جددنا لك|عدلت لك|عدلنا لك|غيرت لك|غيرنا لك|حجزت لك|حجزنا لك|طبقت لك|عوضتك|عوضناك|ضفت لك|اضفت لك|اضفنا لك)(?![\p{L}]))/u;

const BARE_PRICE_RE = /(?:السعر|سعره|سعرها|بسعر|قيمته|قيمتها|يكلف|تكلفته|تكلفتها|التكلفه|المبلغ|الاجمالي|المجموع|الحساب|حسابك)\s*[:：]?\s*(?:هو\s*)?(\d+(?:[.,]\d+)?)(?![\d.,])(?!\s*(?:ريال|ر\.?\s*س|sar|دولار|درهم|%|يوم|ايام|ساع|شهر|اشهر|سن|جيجا|gb))/u;
const BA_PRICE_RE = /(?:^|\s)بـ?\s?(\d{2,6}(?:[.,]\d+)?)(?![\d.,])(?:\s*(?:بس|فقط))?(?=$|[\s.!،,؟])/u;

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
function findUnsupportedCommercialClaims(reply, { evidenceText = '', priceValues = new Set(), turnEvidence = [] } = {}) {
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
      case 'price':
        supported = priceValues.has(claim.value) || new RegExp(`(?:^|[^\\d.])${claim.value.replace('.', '\\.')}(?![\\d])`).test(evidence + '\n' + toolText);
        break;
      default:
        supported = false;
    }
    if (!supported) issues.push({ type: `unsupported_${claim.type}`, value: claim.value });
  }
  return issues;
}

module.exports = {
  detectCommercialClaims,
  findUnsupportedCommercialClaims,
  factualEvidence,
  NON_FACT_SENTENCE_RE,
};
