'use strict';
// EgoSMS delivery, tested against a stand-in for its API (no real SMS is sent).
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const sms = require('../src/sms');
const { freshDb } = require('./helpers');

const realFetch = globalThis.fetch;
let calls;
function stub(handler) {
  calls = [];
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('egosms.co')) return realFetch(url, opts);
    calls.push({ url: String(url), headers: opts.headers, body: JSON.parse(opts.body) });
    return handler();
  };
}
const reply = (o) => new Response(JSON.stringify(o), { status: 200 });
async function withEgo(fn, settings = {}) {
  const saved = { ...config.egosms };
  Object.assign(config.egosms, { username: 'u', password: 'p', senderId: '' }, settings);
  try { await fn(); } finally { Object.assign(config.egosms, saved); globalThis.fetch = realFetch; }
}
const row = (db, id) => db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);

test('a message goes to EgoSMS with credentials in the body and the number without a plus', async () => {
  const db = freshDb();
  await withEgo(async () => {
    stub(() => reply({ Status: 'OK', Cost: 35, MsgFollowUpUniqueCode: 'abc' }));
    const id = sms.send(db, '+256783404315', 'MamaSafe: hello');
    await sms.settled(id);
    assert.equal(sms.provider(), 'egosms');
    assert.equal(calls[0].url, 'https://comms.egosms.co/api/v1/json/');
    assert.equal(calls[0].body.method, 'SendSms');
    assert.deepEqual(calls[0].body.userdata, { username: 'u', password: 'p' });
    assert.deepEqual(calls[0].body.msgdata, [{ number: '256783404315', message: 'MamaSafe: hello', priority: 1 }]);
    assert.equal(row(db, id).status, 'sent');
  });
});

test('the sender name is sent only when one is set', async () => {
  const db = freshDb();
  await withEgo(async () => {
    stub(() => reply({ Status: 'OK' }));
    const id = sms.send(db, '+256783404315', 'hi'); await sms.settled(id);
    assert.equal(calls[0].body.msgdata[0].senderid, 'MamaSafe');
  }, { senderId: 'MamaSafe' });
});

test('HTTP 200 with Status Failed is recorded as failed with the reason, then retried', async () => {
  const db = freshDb();
  await withEgo(async () => {
    stub(() => reply({ Status: 'Failed', Message: 'Wrong Username or Password.' }));
    const id = sms.send(db, '+256783404315', 'visit reminder', 'reminder');
    await sms.settled(id);
    assert.equal(row(db, id).status, 'failed');
    assert.match(row(db, id).error, /Wrong Username or Password/);
    stub(() => reply({ Status: 'OK' }));
    await sms.retryPending(db);
    assert.equal(row(db, id).status, 'sent');
  });
});

test('a sign-in code is wiped from the log once delivered', async () => {
  const db = freshDb();
  await withEgo(async () => {
    stub(() => reply({ Status: 'OK' }));
    const id = sms.send(db, '+256783404315', 'MamaSafe code: 123456', 'otp'); await sms.settled(id);
    assert.doesNotMatch(row(db, id).body, /123456/);
  });
});

test('a network failure is recorded as failed', async () => {
  const db = freshDb();
  await withEgo(async () => {
    globalThis.fetch = async () => { throw new Error('network down'); };
    const id = sms.send(db, '+256783404315', 'x'); await sms.settled(id);
    assert.match(row(db, id).error, /EgoSMS: network down/);
  });
});
