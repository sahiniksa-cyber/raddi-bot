'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'dashboard', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'dashboard', 'campaigns.js'), 'utf8');
const campaignMarkup = html.split('id="view-campaigns"')[1].split('id="view-pricing"')[0];

test('campaign sections are descriptive and remain directly clickable', () => {
  for (const step of ['audience', 'content', 'timing', 'review']) {
    assert.match(campaignMarkup, new RegExp(`data-campaign-step="${step}"[^>]+onclick="campaignGoStep\\('${step}'\\)"`));
  }
  assert.match(campaignMarkup, /class="campaign-step-copy"/);
});

test('customer categories open clear read-only details without classification management', () => {
  for (const segment of ['ordered_confirmed', 'needs_verification']) {
    assert.match(campaignMarkup, new RegExp(`data-campaign-segment="${segment}"[^>]+campaignSelectSegment\\('${segment}'\\)`));
  }
  assert.doesNotMatch(campaignMarkup, /data-campaign-segment="interested_unverified"|مهتم ولم يطلب/);
  assert.match(campaignMarkup, /id="campaignSegmentDetails"/);
  assert.doesNotMatch(campaignMarkup, /campaignSignalTable|campaignUpdateSignal/);
  assert.doesNotMatch(campaignMarkup, /إدارة تصنيفات العملاء/);
});

test('audience targeting uses four clickable cards and keeps manual numbers first', () => {
  const contacts = campaignMarkup.indexOf('value="contacts"');
  const keywords = campaignMarkup.indexOf('value="keywords"');
  const conversations = campaignMarkup.indexOf('value="conversations"');
  assert.ok(contacts > 0 && contacts < keywords && keywords < conversations);
  assert.match(campaignMarkup, /id="campaignContactOptions"/);
  assert.match(campaignMarkup, /id="campaignNumbers"/);
  assert.match(campaignMarkup, /class="campaign-source-list"/);
  assert.equal((campaignMarkup.match(/class="campaign-source-option"/g) || []).length, 4);
  for (const source of ['contacts', 'keywords', 'conversations', 'all']) {
    assert.match(campaignMarkup, new RegExp(`campaignSelectSource\\('${source}'\\)`));
  }
  assert.doesNotMatch(campaignMarkup, /name="campaignSource" value="smart"|>التحديد الذكي</);
});

test('keyword targeting exposes the real recipient count', () => {
  assert.match(campaignMarkup, /id="campaignKeywordAudienceCount"/);
  assert.match(campaignMarkup, /عدد العملاء الذين ستصلهم الرسالة/);
  assert.match(js, /campaignKeywordAudienceCount/);
  assert.match(js, /textContent = String\(data\.count\)/);
  assert.match(campaignMarkup, /campaignAddKeywordFromInput\(\)/);
  assert.match(js, /\/api\/campaigns\/audience\/preview/);
});

test('purged imported history is explained instead of looking like lost data', () => {
  const ids = [
    'campaignHistoryBadge',
    'campaignHistoryChats',
    'campaignHistoryNumbers',
    'campaignHistoryMessages',
    'campaignHistoryStart',
    'campaignHistoryFinish',
    'campaignHistoryNote',
    'campaignHistoryQr',
    'campaignHistoryQrImage',
    'campaignHistoryProgress',
  ];
  const nodes = Object.fromEntries(ids.map(id => [id, {
    id,
    textContent: '',
    disabled: false,
    hidden: false,
    classList: { toggle() {} },
  }]));
  const context = vm.createContext({
    document: {
      getElementById: id => nodes[id] || null,
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
    window: {
      setTimeout() {},
      setInterval() { return 1; },
      clearInterval() {},
      scrollTo() {},
    },
    fetch: async () => { throw new Error('unexpected fetch'); },
    console,
  });
  new vm.Script(js, { filename: 'dashboard/campaigns.js' }).runInContext(context);
  vm.runInContext(`campaignRenderHistoryImport({
    status: 'completed',
    purged_at: '2026-07-18T00:00:00Z',
    purged_conversations_count: 12,
    purged_messages_count: 88,
    conversations_total: 0,
    inbound_messages_total: 0
  })`, context);

  assert.equal(nodes.campaignHistoryBadge.textContent, 'تم تنظيف بيانات البحث');
  assert.match(nodes.campaignHistoryNote.textContent, /تم حذف 12 محادثة و88 رسالة/);
  assert.match(nodes.campaignHistoryNote.textContent, /إعادة بنفس الجمهور/);
  assert.match(nodes.campaignHistoryNote.textContent, /استيراد المحادثات من جديد/);
  assert.match(js, /لا توجد محادثات مستوردة قابلة للبحث الآن/);

  vm.runInContext(`campaignRenderHistoryImport({
    status: 'completed',
    purged_at: '2026-07-18T00:00:00Z',
    purged_conversations_count: 12,
    purged_messages_count: 88,
    conversations_total: 0,
    inbound_messages_total: 0,
    search_index_conversations_total: 9,
    search_index_messages_total: 70,
    search_index_bytes: 2048
  })`, context);

  assert.equal(nodes.campaignHistoryBadge.textContent, 'محفوظ للبحث بدون استيراد');
  assert.equal(nodes.campaignHistoryChats.textContent, '9');
  assert.equal(nodes.campaignHistoryMessages.textContent, '70');
  assert.match(nodes.campaignHistoryNote.textContent, /بكلمات مختلفة بدون استيراد واتساب مرة أخرى/);
});

test('conversation date range is contained inside its own clear option', () => {
  assert.match(campaignMarkup, /id="campaignConversationOptions"[^>]+data-campaign-source-panel="conversations"/);
  assert.match(campaignMarkup, /بداية الفترة/);
  assert.match(campaignMarkup, /نهاية الفترة/);
  assert.match(campaignMarkup, /يجب أن تكون البداية قبل النهاية/);
});

test('Excel targeting controls are hidden while campaign-specific numbers remain available', () => {
  const panel = campaignMarkup.split('id="campaignContactOptions"')[1].split('data-campaign-source-panel="keywords"')[0];
  assert.match(panel, /id="campaignNumbers"/);
  assert.match(panel, /id="campaignNumbersCount"/);
  assert.doesNotMatch(panel, /campaignImportFile|استيراد ملف Excel|\/api\/campaigns\/contacts\/template\.xlsx|\/api\/campaigns\/contacts\/export\.xlsx|campaignImportSummary/);
});

test('content section shows send count and a WhatsApp campaign preview', () => {
  assert.match(campaignMarkup, /id="campaignContentAudienceCount"/);
  assert.match(campaignMarkup, /عدد الرسائل التي سيتم إطلاقها/);
  assert.match(campaignMarkup, /id="campaignWhatsappMedia"/);
  assert.match(campaignMarkup, /id="campaignWhatsappMessage"/);
  assert.match(js, /campaignRefreshContentPreview/);
  assert.match(js, /\/preview/);
  assert.match(campaignMarkup, /application\/pdf/);
  assert.match(campaignMarkup, /\.pdf/);
  assert.match(campaignMarkup, /مستندات PDF/);
  assert.match(campaignMarkup, /وسيُرفع تلقائياً قبل الانتقال/);
  assert.match(js, /campaignUploadPendingMedia/);
  assert.match(js, /مرفق بانتظار الرفع/);
});

test('campaign review shows live sent and remaining recipient counters', () => {
  for (const id of [
    'campaignDeliveryProgress',
    'campaignProgressSent',
    'campaignProgressRemaining',
    'campaignProgressNotSent',
    'campaignProgressTotal',
    'campaignProgressBar',
  ]) {
    assert.match(campaignMarkup, new RegExp(`id="${id}"`));
  }
  assert.match(campaignMarkup, /شخص وصلته الرسالة/);
  assert.match(campaignMarkup, /شخص باقي له الإرسال/);
  assert.match(js, /campaignRefreshDeliveryProgress/);
  assert.match(js, /window\.setInterval[\s\S]*3000/);
  assert.match(js, /delivery_progress/);
});

test('campaign progress separates delivered, remaining and terminal non-deliveries', () => {
  const nodes = Object.fromEntries([
    'campaignDeliveryProgress',
    'campaignProgressStatus',
    'campaignProgressSent',
    'campaignProgressRemaining',
    'campaignProgressNotSent',
    'campaignProgressTotal',
    'campaignProgressDetails',
    'campaignProgressBar',
  ].map(id => [id, { id, hidden: true, textContent: '', style: {} }]));
  const context = vm.createContext({
    document: {
      getElementById: id => nodes[id] || null,
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
    window: { setTimeout() {}, scrollTo() {} },
    fetch: async () => { throw new Error('unexpected fetch'); },
    console,
  });
  new vm.Script(js, { filename: 'dashboard/campaigns.js' }).runInContext(context);
  vm.runInContext(`
    campaignCurrent = {
      id: 'campaign-1',
      status: 'sending',
      delivery_progress: { total: 10, sent: 4, remaining: 3, failed: 1, skipped: 1, canceled: 1 }
    };
    campaignRenderDeliveryProgress();
  `, context);
  assert.equal(nodes.campaignDeliveryProgress.hidden, false);
  assert.equal(nodes.campaignProgressSent.textContent, '٤');
  assert.equal(nodes.campaignProgressRemaining.textContent, '٣');
  assert.equal(nodes.campaignProgressNotSent.textContent, '٣');
  assert.equal(nodes.campaignProgressTotal.textContent, '١٠');
  assert.equal(nodes.campaignProgressBar.style.width, '40%');
  assert.match(nodes.campaignProgressDetails.textContent, /فشل: ١/);
});

test('saving campaign content uploads pending media before moving to the next step', async () => {
  const events = [];
  const flash = { style: {}, textContent: '' };
  const context = vm.createContext({
    document: {
      getElementById(id) {
        if (id === 'campaignFlash') return flash;
        if (id === 'campaignMedia') return { files: [{ name: 'offer.pdf' }], value: 'offer.pdf' };
        return null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
    window: { setTimeout() {}, scrollTo() {} },
    fetch: async () => { throw new Error('unexpected fetch'); },
    FormData: class {},
    console,
    events,
  });
  new vm.Script(js, { filename: 'dashboard/campaigns.js' }).runInContext(context);
  vm.runInContext(`
    campaignSave = async () => { events.push('save'); };
    campaignUploadPendingMedia = async () => { events.push('upload'); return 1; };
    campaignGoStep = step => { events.push('go:' + step); };
  `, context);

  await vm.runInContext("campaignSaveAndNext('timing')", context);

  assert.deepEqual(events, ['save', 'upload', 'go:timing']);
  assert.match(flash.textContent, /رفع 1 مرفق بنجاح/);
});

test('saved campaigns live inside the first (audience) step, not repeated on every step', () => {
  const savedIndex = campaignMarkup.indexOf('class="campaign-saved-card"');
  const audienceStart = campaignMarkup.indexOf('data-campaign-page="audience"');
  const contentStart = campaignMarkup.indexOf('data-campaign-page="content"');
  // The saved-campaigns bar now sits inside the first step only (so it no longer
  // repeats under every wizard step). It must appear after the audience step opens
  // and before the content step begins.
  assert.ok(savedIndex > audienceStart, 'saved-card should be inside the audience step');
  assert.ok(savedIndex < contentStart, 'saved-card should be within the first step, before the content step');
  assert.match(campaignMarkup, /افتح حملة سابقة لإكمالها أو تعديلها/);
  assert.equal((campaignMarkup.match(/id="campaignPicker"/g) || []).length, 1);
});

test('campaign archive shows outcomes and paginated customer numbers', () => {
  for (const id of [
    'campaignBuilderWorkspace',
    'campaignArchiveWorkspace',
    'campaignArchiveList',
    'campaignArchiveDetail',
    'campaignArchiveCount',
  ]) {
    assert.match(campaignMarkup, new RegExp(`id="${id}"`));
  }
  assert.match(campaignMarkup, /الحملات السابقة/);
  assert.match(campaignMarkup, /اختر حملة لعرض ما حدث وأرقام العملاء/);
  assert.match(js, /\/api\/campaigns\/archive/);
  assert.match(js, /\/api\/campaigns\/\$\{campaignId\}\/recipients/);
  assert.match(js, /تم الإرسال لهم/);
  assert.match(js, /فشل الإرسال/);
  assert.match(js, /campaignLoadArchiveRecipients/);
  assert.match(js, /campaignArchivePage/);
  assert.match(js, /campaignSyncArchivePolling/);
  assert.match(js, /campaignReuseAudience\('\$\{campaign\.id\}'\)/);
  assert.match(js, /إعادة بنفس الجمهور/);
});

test('campaign archive APIs are mounted before the campaign id detail route', () => {
  const routes = fs.readFileSync(path.join(root, 'src', 'routes', 'campaign.routes.js'), 'utf8');
  const archiveRoute = routes.indexOf("router.get('/api/campaigns/archive'");
  const recipientsRoute = routes.indexOf("router.get('/api/campaigns/:id/recipients'");
  const detailRoute = routes.indexOf("router.get('/api/campaigns/:id'");
  assert.ok(archiveRoute > 0 && archiveRoute < detailRoute);
  assert.ok(recipientsRoute > 0 && recipientsRoute < detailRoute);
});

test('every inline campaign control points to an implemented function', () => {
  const handlers = [...campaignMarkup.matchAll(/on(?:click|change)="(campaign[A-Za-z0-9_]+)\(/g)].map(match => match[1]);
  assert.ok(handlers.length > 15);
  for (const handler of new Set(handlers)) assert.match(js, new RegExp(`function\\s+${handler}\\s*\\(`), handler);
});

test('keyword controls bind and source cards open even when background loading fails', async () => {
  const listeners = new Map();
  const node = (id, extra = {}) => ({
    id, value: '', checked: false, hidden: false, style: {}, textContent: '', innerHTML: '', files: [],
    classList: { toggle() {}, remove() {} },
    addEventListener(type, handler) { listeners.set(`${id}:${type}`, handler); },
    ...extra,
  });
  const sources = ['contacts', 'keywords', 'conversations', 'all'].map(value => node(`source-${value}`, { value, checked: value === 'contacts' }));
  const panels = sources.map(source => node(`panel-${source.value}`, { dataset: { campaignSourcePanel: source.value } }));
  const nodes = {
    campaignFlash: node('campaignFlash'),
    campaignKeywordInput: node('campaignKeywordInput'),
    campaignKeywordTags: node('campaignKeywordTags'),
    campaignKeywordAudienceCount: node('campaignKeywordAudienceCount'),
    campaignKeywordPreview: node('campaignKeywordPreview'),
    campaignMessage: node('campaignMessage'),
    campaignMedia: node('campaignMedia'),
    campaignNumbers: node('campaignNumbers'),
  };
  const document = {
    getElementById: id => nodes[id] || null,
    querySelector(selector) {
      const value = selector.match(/value="([^"]+)"/)?.[1];
      if (value) return sources.find(source => source.value === value) || null;
      if (selector === 'input[name="campaignSource"]:checked') return sources.find(source => source.checked) || null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-campaign-source-panel]') return panels;
      if (selector === 'input[name="campaignSource"]') return sources;
      if (selector.startsWith('#view-campaigns ')) return [nodes.campaignKeywordInput, nodes.campaignMessage, nodes.campaignMedia, nodes.campaignNumbers];
      return [];
    },
  };
  const context = vm.createContext({
    document,
    fetch: async () => { throw new Error('background unavailable'); },
    window: { setTimeout() {}, scrollTo() {} },
    console,
  });
  new vm.Script(js, { filename: 'dashboard/campaigns.js' }).runInContext(context);
  vm.runInContext("campaignSelectSource('keywords')", context);
  assert.equal(sources.find(source => source.value === 'keywords').checked, true);
  assert.equal(panels.find(panel => panel.dataset.campaignSourcePanel === 'keywords').hidden, false);
  await vm.runInContext('campaignOnTab()', context);
  assert.equal(typeof listeners.get('campaignKeywordInput:keydown'), 'function');
  nodes.campaignKeywordInput.value = 'عدسات طبية';
  vm.runInContext('campaignAddKeywordFromInput()', context);
  assert.equal(nodes.campaignKeywordInput.value, '');
  assert.match(nodes.campaignKeywordTags.innerHTML, /عدسات طبية/);
});

test('campaign dashboard script remains syntactically valid', () => {
  assert.doesNotThrow(() => new vm.Script(js, { filename: 'dashboard/campaigns.js' }));
});

test('campaign API surfaces the production error reference instead of a blank generic failure', () => {
  assert.match(js, /رمز الخطأ: \$\{data\.code\}/);
});

test('"all customers" shows the real count with old WhatsApp customers and offers the existing import', async () => {
  assert.match(campaignMarkup, /id="campaignAllOptions"[^>]+data-campaign-source-panel="all"/);
  assert.match(campaignMarkup, /id="campaignAllAudienceCount"/);
  assert.match(campaignMarkup, /id="campaignAllHistorySlot"/);
  assert.match(campaignMarkup, /id="campaignHistoryImport"/);

  const node = () => ({ textContent: '', hidden: true, innerHTML: '', style: {}, disabled: false, classList: { toggle() {} } });
  const nodes = {
    campaignAllAudienceCount: node(),
    campaignAllAudienceBreakdown: node(),
    campaignAllHistoryHint: node(),
    campaignFlash: node(),
  };
  const requests = [];
  const context = vm.createContext({
    document: {
      getElementById: id => nodes[id] || null,
      querySelector: () => ({ value: 'all' }),
      querySelectorAll: () => [],
    },
    fetch: async (url, options = {}) => {
      requests.push({ url, body: options.body });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ success: true, count: 7, breakdown: { live: 2, history: 5, contacts: 0 }, excluded: { doNotReply: 1, ownNumber: 1 } }),
        text: async () => '',
      };
    },
    window: { setTimeout() {}, setInterval() { return 1; }, clearInterval() {}, scrollTo() {} },
    console,
  });
  new vm.Script(js, { filename: 'dashboard/campaigns.js' }).runInContext(context);

  // No old history imported yet → plain Arabic pointer to the import button.
  vm.runInContext('campaignHistoryCurrentStatus = { status: "not_started" }; campaignRenderAllHistoryHint()', context);
  assert.equal(nodes.campaignAllHistoryHint.hidden, false);
  assert.match(nodes.campaignAllHistoryHint.textContent, /لم يُستورد سجل واتساب القديم/);
  assert.match(nodes.campaignAllHistoryHint.textContent, /استيراد العملاء القدامى من واتساب/);

  await vm.runInContext('campaignPreviewAll({ silent: true })', context);
  assert.equal(requests[0].url, '/api/campaigns/audience/preview');
  assert.deepEqual(JSON.parse(requests[0].body), { audienceRules: { source: 'all' } });
  assert.equal(nodes.campaignAllAudienceCount.textContent, '7');
  assert.match(nodes.campaignAllAudienceBreakdown.textContent, /2 راسلوا بعد ربط البوت/);
  assert.match(nodes.campaignAllAudienceBreakdown.textContent, /5 عميل قديم من سجل واتساب/);
  assert.match(nodes.campaignAllAudienceBreakdown.textContent, /استُبعد 2 رقم/);

  vm.runInContext('campaignHistoryCurrentStatus = { status: "completed", old_customers_total: 5 }; campaignRenderAllHistoryHint()', context);
  assert.match(nodes.campaignAllHistoryHint.textContent, /المحفوظون من سجل واتساب: 5/);
});
