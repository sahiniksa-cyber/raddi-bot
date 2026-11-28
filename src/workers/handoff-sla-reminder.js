'use strict';

/**
 * Handoff SLA reminders (2026-11-26 rebuild): when a conversation waits for a
 * human longer than the tenant's SLA (config.handoffSlaMinutes, default 30),
 * remind the tenant's team on WhatsApp (first escalation contact that has a
 * routable target). At most one reminder per SLA window per handoff. Tenant
 * data never crosses tenants: every row carries its own user_id and the
 * reminder goes only to THAT tenant's configured contact.
 */

const db = require('../db/client');
const { enqueueOutgoingWhatsapp } = require('../queues/message-queue');
const { findOverdueHandoffs, markSlaReminded, REASON_LABELS_AR } = require('../services/handoff/handoff-service');
const { normalizeEscalationTarget } = require('./escalation-routing');

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

function firstRoutableContact(config = {}) {
  const contacts = Array.isArray(config.escalationContacts) ? config.escalationContacts : [];
  for (const c of contacts) {
    const raw = c?.target || c?.jid || c?.groupJid || c?.phone;
    if (!raw) continue;
    const target = normalizeEscalationTarget(raw);
    if (target) return { contact: c, target, needsGroupResolution: false };
    if (String(raw).trim()) return { contact: c, target: String(raw).trim(), needsGroupResolution: true };
  }
  return null;
}

function buildReminderText(h) {
  const waitedMin = Math.max(1, Math.round((Date.now() - new Date(h.created_at).getTime()) / 60000));
  const customer = String(h.sender || '').replace(/@.*/, '');
  return [
    `⏰ تذكير: عميل ينتظر رد موظف منذ ${waitedMin} دقيقة`,
    `السبب: ${REASON_LABELS_AR[h.reason] || h.reason}`,
    customer ? `رقم العميل: ${customer}` : null,
    h.question ? `سؤاله: ${String(h.question).slice(0, 300)}` : null,
    'الرد الآلي موقوف في هذه المحادثة حتى يرد الموظف.',
  ].filter(Boolean).join('\n');
}

async function runHandoffSlaPass({
  database = db,
  enqueue = enqueueOutgoingWhatsapp,
  loadConfig = async (userId) => {
    const r = await database.query('SELECT config FROM bot_configs WHERE user_id = $1', [userId]);
    return r.rows[0]?.config || {};
  },
  logger = console,
} = {}) {
  if (!database?.isConfigured?.()) return { reminded: 0, unroutable: 0 };
  const overdue = await findOverdueHandoffs({ database });
  let reminded = 0;
  let unroutable = 0;
  for (const h of overdue) {
    try {
      const config = await loadConfig(h.user_id);
      const route = firstRoutableContact(config);
      if (route) {
        await enqueue({
          userId: h.user_id,
          tenantId: h.user_id,
          channelId: 'whatsapp',
          customerId: h.sender,
          conversationId: h.conversation_id,
          sender: route.target,
          needsGroupResolution: route.needsGroupResolution || undefined,
          reply: buildReminderText(h),
          escalation: true,
          customerSender: h.sender,
          source: 'handoff_sla_reminder',
        }, { jobKey: `handoff-sla-${h.id}-${(h.sla_reminded_at ? new Date(h.sla_reminded_at).getTime() : 0)}`, delay: 0 });
        reminded++;
      } else {
        unroutable++; // still visible in the dashboard inbox as overdue
      }
      await markSlaReminded({ database, userId: h.user_id, handoffId: h.id });
    } catch (err) {
      logger.error?.(`[handoff-sla] reminder failed for handoff ${h.id}: ${err.message}`);
    }
  }
  return { reminded, unroutable, overdue: overdue.length };
}

function startHandoffSlaLoop({ intervalMs = parseInt(process.env.HANDOFF_SLA_INTERVAL_MS || String(DEFAULT_INTERVAL_MS), 10) } = {}) {
  if (!(intervalMs > 0)) return null;
  const timer = setInterval(() => {
    runHandoffSlaPass().then((r) => {
      if (r.reminded || r.unroutable) {
        console.log(`${new Date().toISOString()} [handoff-sla] overdue=${r.overdue} reminded=${r.reminded} unroutable=${r.unroutable}`);
      }
    }).catch((err) => console.error(`${new Date().toISOString()} [handoff-sla] pass failed: ${err.message}`));
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { runHandoffSlaPass, startHandoffSlaLoop, buildReminderText, firstRoutableContact };
