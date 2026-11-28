'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'dashboard', 'care.html'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'dashboard', 'index.html'), 'utf8');

function inlineScripts(source) {
  const out = [];
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(source))) {
    if (m[1] && /\bsrc\s*=/.test(m[1])) continue;
    out.push(m[2]);
  }
  return out;
}

const scripts = inlineScripts(html);
const script = scripts.join('\n');

test('care page is RTL Arabic and self-contained', () => {
  assert.match(html, /<html[^>]*lang="ar"[^>]*dir="rtl"/);
  assert.match(html, /\/fatima-font\.css/);
  assert.doesNotMatch(html, /<script[^>]+src=/i, 'no external scripts');
  assert.doesNotMatch(html, /https?:\/\/(unpkg|cdn|cdnjs)/i, 'no CDN references');
  assert.match(html, /name="viewport"/);
});

test('care page references every care API', () => {
  const paths = [
    '/api/handoffs?status=',
    "'active'",
    "'resolved'",
    '/api/handoffs/',
    '/resolve',
    '/api/conversations/',
    '/ai',
    '/api/knowledge-candidates?status=pending',
    '/api/knowledge-candidates/',
    '/review',
    '/api/ai-mode',
    '/api/shadow-drafts',
    '/verdict',
    '/api/quality-metrics?days=',
  ];
  for (const p of paths) assert.ok(script.includes(p), `missing API reference: ${p}`);
  assert.match(script, /credentials:\s*'same-origin'/);
  assert.match(script, /resumeAi:\s*true/);
  assert.match(script, /dismiss:\s*true/);
});

test('care page has the four tabs and required Arabic copy', () => {
  for (const label of ['يحتاج موظف', 'المعرفة المقترحة', 'الوضع الصامت (تجريبي)', 'جودة الذكاء الاصطناعي']) {
    assert.ok(html.includes(label), `missing tab: ${label}`);
  }
  assert.ok(html.includes('لا توجد محادثات تحتاج تدخل حالياً'));
  assert.ok(html.includes('البوت لا يستخدم أي إجابة إلا بعد اعتمادك'));
  assert.ok(script.includes('30000'), 'handoffs tab auto-refreshes every 30s');
});

test('care page escapes customer-controlled text', () => {
  assert.match(script, /function escapeHtml\s*\(/);
  for (const field of ['question', 'summary', 'staff_answer', 'customer_text', 'draft', 'human_reply', 'answer']) {
    const re = new RegExp(`escapeHtml\\(\\s*[a-z]+\\.${field}\\b`);
    assert.match(script, re, `escapeHtml must wrap .${field}`);
  }
  // No raw interpolation of customer fields straight into HTML strings.
  const raw = /['"]\s*\+\s*[a-z]+\.(question|summary|staff_answer|customer_text|draft|human_reply|answer|customer_name|sender|phone_number|label|reason_label)\s*\+/;
  assert.doesNotMatch(script, raw, 'customer field concatenated into HTML without escapeHtml');
  assert.doesNotMatch(script, /\$\{[^}]*\.(question|draft|human_reply|customer_text|summary)[^}]*\}/, 'no template interpolation of customer fields');
});

test('escapeHtml neutralises markup', () => {
  const src = script.match(/function escapeHtml\s*\([\s\S]*?\n  \}/);
  assert.ok(src, 'escapeHtml source found');
  const escapeHtml = new Function(`${src[0]}; return escapeHtml;`)();
  assert.equal(escapeHtml('<img src=x onerror="a">\'&'), '&lt;img src=x onerror=&quot;a&quot;&gt;&#39;&amp;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
});

test('inline script parses', () => {
  assert.ok(scripts.length >= 1);
  for (const s of scripts) assert.doesNotThrow(() => new Function(s));
});

test('dashboard sidebar links to /care', () => {
  assert.match(indexHtml, /href="\/care"/);
  assert.ok(indexHtml.includes('خدمة العملاء والجودة'));
});
