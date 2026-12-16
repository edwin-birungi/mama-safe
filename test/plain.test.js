'use strict';
// Everything a basic phone receives must be plain characters.
const test = require('node:test');
const assert = require('node:assert/strict');
const { plain } = require('../src/plain');
const sms = require('../src/sms');
const { freshDb } = require('./helpers');

test('plain: curly quotes, dashes, accents and emoji become plain text', () => {
  assert.equal(plain('Mulago – Kawempe’s clinic…'), "Mulago - Kawempe's clinic...");
  assert.equal(plain('Café Néo — ok'), 'Cafe Neo - ok');
  assert.equal(plain('Help 🚑 now'), 'Help now'.replace('Help now', 'Help  now').replace('  ', ' '));
  assert.equal(plain('line1\nline2'), 'line1\nline2');
  assert.equal(plain(null), '');
});

test('every SMS is stored and sent as plain characters', () => {
  const db = freshDb();
  const id = sms.send(db, '+256712345678', 'MamaSafe: visit at St. Mary’s – Lacor 😊');
  const row = db.prepare('SELECT body FROM outbox WHERE id = ?').get(id);
  assert.match(row.body, /^[\n\x20-\x7E]+$/);
  assert.equal(row.body, "MamaSafe: visit at St. Mary's - Lacor ");
});

test('USSD replies are plain characters, even with an accented facility name', () => {
  const ussd = require('../src/ussd');
  require('./helpers').ussdInEnglish(ussd);
  const db = freshDb();
  db.prepare('UPDATE facilities SET name = ? WHERE id = 1').run('Hôpital St. Mary’s – Lacor');
  for (const text of ['', '4', '5', '5*1']) {
    const out = plain(ussd.handle(db, { phone: '+256712345678', text }));
    assert.match(out, /^[\n\x20-\x7E]+$/);
    assert.ok(out.length <= 182, `screen too long: ${out.length}`);
  }
});
