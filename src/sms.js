'use strict';
const config = require('./config');
const demo = require('./demo');
const { plain } = require('./plain');

const egoOn = () => !!(config.egosms.username && config.egosms.password);
const configured = () => egoOn();
const provider = () => (egoOn() ? 'egosms' : 'none');

// Deliveries in progress, so a caller (such as the sign-in code route) can wait for the result.
const inflight = new Map();
const settled = (id) => inflight.get(id) || Promise.resolve();

// Queue a message. It is always written to the outbox first (so nothing is lost and the dashboard
// can show it). Development without credentials uses dry-run; production records the missing provider
// as a failure so the message can be retried if credentials are configured later.
function send(db, to, body, kind = 'general') {
  body = plain(body);
  const now = new Date().toISOString();
  const status = demo.isDemoPhone(to) ? 'demo' : configured() ? 'queued' : config.env === 'production' ? 'failed' : 'dry-run';
  const error = status === 'failed' ? 'No SMS provider is configured.' : null;
  const { lastInsertRowid } = db
    .prepare('INSERT INTO outbox (to_phone, body, kind, status, error, created_at) VALUES (?,?,?,?,?,?)')
    .run(to, body, kind, status, error, now);
  const id = Number(lastInsertRowid);
  if (status === 'queued') {
    const p = deliver(db, id).catch(() => {}).finally(() => inflight.delete(id));
    inflight.set(id, p);
  }
  return id;
}

// EgoSMS: POST https://comms.egosms.co/api/v1/json/ with the username and password inside the body.
// It answers HTTP 200 even when a send fails, so the Status field is what counts.
async function deliverEgo(msg) {
  const m = { number: String(msg.to_phone).replace(/\D/g, ''), message: msg.body, priority: 1 };
  if (config.egosms.senderId) m.senderid = config.egosms.senderId;
  try {
    const res = await fetch(config.egosms.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ method: 'SendSms', userdata: { username: config.egosms.username, password: config.egosms.password }, msgdata: [m] }),
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text().catch(() => '');
    let json = {};
    try { json = JSON.parse(text); } catch { /* plain text */ }
    const ok = res.ok && /^ok$/i.test(json.Status || '');
    return ok ? null : `EgoSMS HTTP ${res.status}: ${json.Message || text}`;
  } catch (e) {
    return `EgoSMS: ${String(e.message)}`;
  }
}

function markDelivered(db, msg, error) {
  const sent = !error;
  db.prepare('UPDATE outbox SET status = ?, error = ?, sent_at = ? WHERE id = ?').run(
    sent ? 'sent' : 'failed',
    error ? error.slice(0, 300) : null,
    new Date().toISOString(),
    msg.id
  );
  if (sent && msg.kind === 'otp') db.prepare("UPDATE outbox SET body = '[one-time code removed]' WHERE id = ?").run(msg.id);
}

async function deliver(db, id) {
  const msg = db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
  if (!msg || msg.status === 'sent') return;
  if (!egoOn()) return markDelivered(db, msg, 'No SMS provider is configured.');
  markDelivered(db, msg, await deliverEgo(msg));
}

// Retry anything that failed or was left queued (called periodically by the server).
async function retryPending(db) {
  if (!configured()) return;
  // Never re-send an old one-time code: it has expired, and a late code only confuses people.
  const rows = db.prepare("SELECT id FROM outbox WHERE status IN ('queued','failed') AND kind != 'otp' AND created_at > ? ORDER BY id LIMIT 50")
    .all(new Date(Date.now() - 24 * 3600000).toISOString());
  for (const r of rows) await deliver(db, r.id);
}

module.exports = { send, deliver, retryPending, configured, provider, settled };
