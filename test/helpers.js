'use strict';
const path = require('path');
const { open } = require('../src/db');
const { importCsv } = require('../src/importFacilities');
const schedule = require('../src/schedule');

function freshDb() {
  const db = open(':memory:');
  importCsv(db, path.join(__dirname, '..', 'test', 'fixtures', 'facilities.sample.csv'));
  return db;
}

// "DDMMYY" for a last period that began `daysAgo` days ago (local service time).
function ddmmyy(daysAgo) {
  const d = schedule.addDays(schedule.localToday(), -daysAgo);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getUTCDate()) + p(d.getUTCMonth() + 1) + String(d.getUTCFullYear()).slice(2);
}
const isoAgo = (daysAgo) => schedule.fmt(schedule.addDays(schedule.localToday(), -daysAgo));

const outbox = (db) => db.prepare('SELECT * FROM outbox ORDER BY id').all();

module.exports = { freshDb, ddmmyy, isoAgo, outbox };

// USSD always opens with the language screen, and gateways replay every answer. Tests that exercise the
// menus choose English (1) first, so they write the path the way a mother sees it after choosing a language.
// `ussd.rawHandle` is the untouched handler, for tests of the language screen itself.
function ussdInEnglish(ussd) {
  if (ussd.rawHandle) return;
  ussd.rawHandle = ussd.handle;
  ussd.handle = (db, o) => ussd.rawHandle(db, { ...o, text: o.text ? '1*' + o.text : '1' });
}
module.exports.ussdInEnglish = ussdInEnglish;
