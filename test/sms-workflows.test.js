'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const sms = require('../src/sms');
const auth = require('../src/auth');
const mothers = require('../src/mothers');
const { createServer } = require('../src/server');
const { freshDb, isoAgo } = require('./helpers');

const realFetch = globalThis.fetch;
let calls;

function stubEgo(handler) {
  calls = [];
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('egosms.co')) return realFetch(url, opts);
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return handler(calls[calls.length - 1]);
  };
}

async function withEgo(fn) {
  const saved = { ...config.egosms };
  const savedEnv = config.env;
  Object.assign(config.egosms, { username: 'test-user', password: 'test-password', senderId: '' });
  try { await fn(); } finally {
    Object.assign(config.egosms, saved);
    config.env = savedEnv;
    globalThis.fetch = realFetch;
  }
}

async function start(db) {
  const server = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

const post = (base, path, body, token) => realFetch(base + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body)
}).then(async (response) => ({ status: response.status, body: await response.json().catch(() => ({})) }));

const egoReply = (Status, Message = '') => new Response(JSON.stringify({ Status, Message }), { status: 200 });

test('production phone-code requests report failed delivery and never expose the code', async (t) => {
  const db = freshDb();
  const { base, close } = await start(db);
  t.after(close);

  await withEgo(async () => {
    config.env = 'production';
    let attempts = 0;
    stubEgo(() => ++attempts === 1 ? egoReply('Failed', 'rejected') : egoReply('OK'));

    const failed = await post(base, '/api/otp/request', { phone: '0783404315' });
    assert.equal(failed.status, 502);
    assert.match(failed.body.error, /could not send the SMS/);

    const delivered = await post(base, '/api/otp/request', { phone: '0783404316' });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.devCode, undefined);
  });
});

test('production refuses phone verification when EgoSMS is not configured', async (t) => {
  const db = freshDb();
  const { base, close } = await start(db);
  t.after(close);
  const saved = { ...config.egosms };
  const savedEnv = config.env;
  config.env = 'production';
  config.egosms.username = '';
  config.egosms.password = '';
  try {
    const result = await post(base, '/api/otp/request', { phone: '0783404315' });
    assert.equal(result.status, 503);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM otps').get().n, 0);
  } finally {
    Object.assign(config.egosms, saved);
    config.env = savedEnv;
  }
});

test('emergency-contact code is sent to the contact and verifies after EgoSMS accepts it', async (t) => {
  const db = freshDb();
  const mother = mothers.create(db, { phone: '+256712345678', lmp: isoAgo(168), facilityId: 1, contactPhone: '+256700111222', channel: 'app' });
  const { base, close } = await start(db);
  t.after(close);

  await withEgo(async () => {
    stubEgo(() => egoReply('OK'));
    const login = auth.requestOtp(db, mother.phone);
    await sms.settled(login.smsId);
    const token = auth.verifyOtp(db, mother.phone, login.code).token;

    const result = await post(base, '/api/contact/request', {}, token);
    assert.equal(result.status, 200);
    assert.equal(result.body.sentTo, '+256700111222');
    assert.match(result.body.devCode, /^\d{6}$/);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.msgdata[0].number, '256700111222');
    assert.match(calls[1].body.msgdata[0].message, new RegExp(result.body.devCode));
    const sent = db.prepare("SELECT * FROM outbox WHERE kind = 'otp' AND to_phone = ? ORDER BY id DESC LIMIT 1").get('+256700111222');
    assert.equal(sent.status, 'sent');
    assert.equal(sent.body, '[one-time code removed]');

    const verified = await post(base, '/api/contact/verify', { code: result.body.devCode }, token);
    assert.equal(verified.status, 200);
    assert.equal(verified.body.mother.contactVerified, true);
  });
});

test('emergency-contact code requests report EgoSMS delivery failures', async (t) => {
  const db = freshDb();
  const mother = mothers.create(db, { phone: '+256712345678', lmp: isoAgo(168), facilityId: 1, contactPhone: '+256700111222', channel: 'app' });
  const { base, close } = await start(db);
  t.after(close);

  await withEgo(async () => {
    stubEgo(() => calls.length === 1 ? egoReply('OK') : egoReply('Failed', 'rejected'));
    const login = auth.requestOtp(db, mother.phone);
    await sms.settled(login.smsId);
    const token = auth.verifyOtp(db, mother.phone, login.code).token;

    const failed = await post(base, '/api/contact/request', {}, token);
    assert.equal(failed.status, 502);
    assert.match(failed.body.error, /could not text that number/);
  });
});
