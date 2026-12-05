'use strict';
// Open demo: no sign-in, sandboxed accounts only, and never over real mothers' records.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const demo = require('../src/demo');
const mothers = require('../src/mothers');
const { createServer } = require('../src/server');
const { freshDb, isoAgo, outbox } = require('./helpers');

async function start() {
  const db = freshDb();
  const server = createServer(db);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}
const call = (base, path, { method = 'GET', body, token } = {}) =>
  fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
async function withOpen(settings, fn) {
  const saved = { demoOpen: config.demoOpen, demoOpenAllowReal: config.demoOpenAllowReal };
  Object.assign(config, { demoOpen: true, demoOpenAllowReal: false }, settings);
  try { await fn(); } finally { Object.assign(config, saved); }
}

test('off by default: no open demo, and the code check cannot be passed with an empty code', async (t) => {
  const { base, close } = await start();
  t.after(close);
  assert.equal((await call(base, '/api/config')).body.demoOpen, false);
  assert.equal((await call(base, '/api/demo/open', { method: 'POST' })).status, 403);
  assert.equal((await call(base, '/api/admin/demo/open', { method: 'POST' })).status, 403);
  await withOpen({}, async () => { assert.ok(demo.check(demo.OPEN_PHONE, '').error); });
});

test('on: the mother opens Home with no sign-in and everything she does is sandboxed', async (t) => {
  const { db, base, close } = await start();
  t.after(close);
  await withOpen({}, async () => {
    assert.equal((await call(base, '/api/config')).body.demoOpen, true);
    const open = await call(base, '/api/demo/open', { method: 'POST' });
    assert.equal(open.status, 200);
    const me = await call(base, '/api/me', { token: open.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.registered, true);
    assert.equal(me.body.demo, true);
    assert.equal(me.body.mother.phone, demo.OPEN_PHONE);
    // Opening again reuses the same demo mother.
    await call(base, '/api/demo/open', { method: 'POST' });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM mothers').get().n, 1);
    assert.equal(outbox(db).length, 0);
  });
});

test('on: staff open the dashboard with no sign-in', async (t) => {
  const { base, close } = await start();
  t.after(close);
  await withOpen({}, async () => {
    const open = await call(base, '/api/admin/demo/open', { method: 'POST' });
    assert.equal(open.status, 200);
    assert.equal((await call(base, '/api/admin/session', { token: open.body.token })).status, 200);
    assert.equal((await call(base, '/api/admin/alerts', { token: open.body.token })).status, 200);
    const again = await call(base, '/api/admin/demo/open', { method: 'POST' });
    assert.equal(again.status, 200);
  });
});

test('real mothers in the database switch open demo off, unless it is explicitly allowed', async (t) => {
  const { db, base, close } = await start();
  t.after(close);
  mothers.create(db, { phone: '+256712345678', lmp: isoAgo(100), channel: 'ussd' });
  await withOpen({}, async () => {
    assert.equal((await call(base, '/api/config')).body.demoOpen, false);
    assert.equal((await call(base, '/api/demo/open', { method: 'POST' })).status, 403);
    assert.equal((await call(base, '/api/admin/demo/open', { method: 'POST' })).status, 403);
  });
  await withOpen({ demoOpenAllowReal: true }, async () => {
    assert.equal((await call(base, '/api/demo/open', { method: 'POST' })).status, 200);
  });
});
