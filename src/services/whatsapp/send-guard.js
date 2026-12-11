'use strict';

/**
 * WhatsApp send guard (2026-12-09) — campaign sending decided from WhatsApp's
 * OWN counters instead of a guessed number.
 *
 * Root cause (production forensics + 5 independent reports): a linked device
 * that messages people without a recent active chat ("reach-out") makes the
 * server set a reach-out time-lock with enforcement RESTRICT_ALL_COMPANIONS and,
 * seconds later, remove the device (Stream Errored (conflict) 401 loggedOut).
 * In 4 production campaigns the device was removed 2–3 s after a campaign send.
 * WhatsApp exposes both signals to the linked device (Baileys rc13):
 *   - reachoutTimeLock { isActive, timeEnforcementEnds, enforcementType }
 *   - new-chat message capping { total_quota, used_quota, capping_status:
 *       NONE | FIRST_WARNING | SECOND_WARNING | CAPPED, cycle_end_timestamp }
 *
 * Policy (pure, tenant-agnostic):
 *   - an active lock blocks EVERY send until it ends (+ buffer): sending during
 *     a lock is exactly what gets the device removed;
 *   - CAPPED / SECOND_WARNING block cold (new-chat) sends until the cycle ends;
 *   - FIRST_WARNING blocks cold sends too (stop BEFORE the cap, not at it);
 *   - otherwise cold sends are allowed only while used < total × safety ratio;
 *   - warm recipients (an active chat) are not new chats and stay allowed
 *     unless a lock is active;
 *   - unknown counters (query failed / unsupported) → a conservative fallback
 *     daily cold cap.
 */

const LOCK_BUFFER_MS = 30 * 60 * 1000;
const DEFAULT_COLD_SAFETY_RATIO = 0.8;

function toDate(value) {
  if (value == null || value === '' || value === '0') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return new Date(n < 1e12 ? n * 1000 : n);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizeLock(lock) {
  if (!lock || typeof lock !== 'object') return { isActive: false, endsAt: null, enforcementType: null };
  return {
    isActive: lock.isActive === true || lock.is_active === true,
    endsAt: toDate(lock.timeEnforcementEnds ?? lock.time_enforcement_ends ?? lock.endsAt),
    enforcementType: String(lock.enforcementType || lock.enforcement_type || '') || null,
  };
}

function normalizeCap(cap) {
  if (!cap || typeof cap !== 'object') return null;
  const total = Number(cap.total_quota ?? cap.totalQuota);
  const used = Number(cap.used_quota ?? cap.usedQuota);
  const status = String(cap.capping_status || cap.cappingStatus || 'NONE').toUpperCase();
  // Production 2026-12-11: an account the new-chat capping does not apply to
  // answers total=0, used=0, status NONE, NOT_ELIGIBLE, empty cycle. That is
  // "no WhatsApp counter", NOT "quota used up" — treat it as unknown so the
  // conservative fallback cap applies instead of blocking every send.
  const notEligible = String(cap.mv_status || '').toUpperCase() === 'NOT_ELIGIBLE'
    && String(cap.ote_status || '').toUpperCase() === 'NOT_ELIGIBLE';
  if (status === 'NONE' && (!(total > 0) || notEligible)) return null;
  return {
    total: Number.isFinite(total) && total >= 0 ? total : null,
    used: Number.isFinite(used) && used >= 0 ? used : null,
    status: String(cap.capping_status || cap.cappingStatus || 'NONE').toUpperCase(),
    cycleEndsAt: toDate(cap.cycle_end_timestamp ?? cap.cycleEndTimestamp),
  };
}

/**
 * @returns {{ allowWarm:boolean, allowCold:boolean, coldRemaining:number|null,
 *            reason:string|null, resumeAt:Date|null, lock:object, cap:object|null }}
 */
function evaluateSendGuard({ lock, cap, now = new Date(), coldSafetyRatio = DEFAULT_COLD_SAFETY_RATIO } = {}) {
  const l = normalizeLock(lock);
  const c = normalizeCap(cap);
  const nowMs = now.getTime();

  if (l.isActive && (!l.endsAt || l.endsAt.getTime() > nowMs)) {
    const resumeAt = new Date((l.endsAt ? l.endsAt.getTime() : nowMs + 6 * 3600 * 1000) + LOCK_BUFFER_MS);
    return { allowWarm: false, allowCold: false, coldRemaining: 0, reason: 'reachout_lock', resumeAt, lock: l, cap: c };
  }

  if (c && ['CAPPED', 'SECOND_WARNING', 'FIRST_WARNING'].includes(c.status)) {
    const resumeAt = c.cycleEndsAt && c.cycleEndsAt.getTime() > nowMs ? new Date(c.cycleEndsAt.getTime() + LOCK_BUFFER_MS) : new Date(nowMs + 24 * 3600 * 1000);
    return { allowWarm: true, allowCold: false, coldRemaining: 0, reason: `new_chat_${c.status.toLowerCase()}`, resumeAt, lock: l, cap: c };
  }

  if (c && c.total != null && c.used != null) {
    const budget = Math.floor(c.total * coldSafetyRatio);
    const remaining = Math.max(0, budget - c.used);
    if (remaining <= 0) {
      const resumeAt = c.cycleEndsAt && c.cycleEndsAt.getTime() > nowMs ? new Date(c.cycleEndsAt.getTime() + LOCK_BUFFER_MS) : new Date(nowMs + 24 * 3600 * 1000);
      return { allowWarm: true, allowCold: false, coldRemaining: 0, reason: 'new_chat_budget_reached', resumeAt, lock: l, cap: c };
    }
    return { allowWarm: true, allowCold: true, coldRemaining: remaining, reason: null, resumeAt: null, lock: l, cap: c };
  }

  // Counters unknown → the caller applies its conservative fallback cap.
  return { allowWarm: true, allowCold: true, coldRemaining: null, reason: null, resumeAt: null, lock: l, cap: c };
}

const REASON_LABELS_AR = Object.freeze({
  reachout_lock: 'واتساب وضع قفلاً مؤقتاً على الإرسال من الأجهزة المرتبطة — الحملة متوقفة حتى ينتهي',
  new_chat_capped: 'وصل الرقم لحد واتساب للمحادثات الجديدة في هذه الدورة',
  new_chat_second_warning: 'واتساب أرسل التحذير الثاني لحد المحادثات الجديدة — توقفنا قبل القفل',
  new_chat_first_warning: 'واتساب أرسل التحذير الأول لحد المحادثات الجديدة — توقفنا احتياطاً',
  new_chat_budget_reached: 'استُخدم الحد الآمن من رصيد المحادثات الجديدة لهذه الدورة',
  cold_daily_fallback: 'وصلنا الحد اليومي الآمن للعملاء غير النشطين',
  disconnected: 'الواتساب غير متصل — الحملة متوقفة ولن يُحسب أي عميل كفاشل',
});

module.exports = { evaluateSendGuard, normalizeLock, normalizeCap, REASON_LABELS_AR, LOCK_BUFFER_MS };
