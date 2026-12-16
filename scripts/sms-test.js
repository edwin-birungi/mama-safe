'use strict';
// Sends one real SMS to check EgoSMS works:  npm run sms:test -- 0772123456
const config = require('../src/config');
const sms = require('../src/sms');
const { normalizePhone } = require('../src/phone');

(async () => {
  const to = normalizePhone(process.argv[2] || '');
  if (!to) { console.error('Usage: npm run sms:test -- 0772123456'); process.exit(1); }
  if (!sms.configured()) {
    console.error('No SMS provider: set EGOSMS_USERNAME and EGOSMS_PASSWORD in .env (or on Render).');
    process.exit(1);
  }
  console.log(`Sending to ${to} as ${config.egosms.senderId || '(default sender)'} ...`);
  const db = require('../src/db').open(':memory:');
  const id = sms.send(db, to, 'MamaSafe test: your SMS is working.', 'test');
  await sms.settled(id);
  const row = db.prepare('SELECT status, error FROM outbox WHERE id = ?').get(id);
  console.log(row.status === 'sent' ? 'SENT. Check the phone.' : `FAILED: ${row.error}`);
  process.exit(row.status === 'sent' ? 0 : 2);
})();
