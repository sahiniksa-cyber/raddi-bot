'use strict';

// Wrapped WhatsApp messages (disappearing chats, view-once, document with
// caption, edits) must not arrive EMPTY, and a quote-reply must carry the
// quoted text to the AI.
const test = require('node:test');
const assert = require('node:assert/strict');
const { toWhatsappWebMessage } = require('../src/services/whatsapp/baileys-connection-manager');

const key = { id: 'X1', remoteJid: '966500000000@s.whatsapp.net', fromMe: false };

test('disappearing-chat (ephemeral) text is not lost', () => {
  const m = toWhatsappWebMessage({ key, message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'وين طلبي؟' } } } } });
  assert.equal(m.body, 'وين طلبي؟');
});

test('view-once image is detected as media', () => {
  const m = toWhatsappWebMessage({ key, message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'هذا المنتج', mimetype: 'image/jpeg' } } } } });
  assert.equal(m.hasMedia, true);
  assert.equal(m.body, 'هذا المنتج');
});

test('document with caption keeps its caption', () => {
  const m = toWhatsappWebMessage({ key, message: { documentWithCaptionMessage: { message: { documentMessage: { caption: 'الفاتورة', mimetype: 'application/pdf' } } } } });
  assert.equal(m.body, 'الفاتورة');
  assert.equal(m.hasMedia, true);
});

test('quote-reply carries the quoted text and id', () => {
  const m = toWhatsappWebMessage({ key, message: { extendedTextMessage: { text: 'هذا اللي أبيه', contextInfo: { stanzaId: 'Q9', quotedMessage: { conversation: 'عندنا عود كمبودي ومسك أبيض' } } } } });
  assert.equal(m.quotedStanzaId, 'Q9');
  assert.equal(m.quotedText, 'عندنا عود كمبودي ومسك أبيض');
});

test('the AI input names the quoted message', () => {
  const { buildCombinedInboundText } = require('../src/workers/ai-worker');
  const t = buildCombinedInboundText([{ content: 'هذا اللي أبيه', raw_payload: { quotedText: 'عندنا عود كمبودي ومسك أبيض' } }]);
  assert.match(t, /رداً على رسالة: «عندنا عود كمبودي ومسك أبيض»/);
});
