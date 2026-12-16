'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const { open } = require('./db');
const { normalizePhone } = require('./phone');
const triage = require('./triage');
const schedule = require('./schedule');
const facilities = require('./facilities');
const mothersSvc = require('./mothers');
const alerts = require('./alerts');
const transport = require('./transport');
const contact = require('./contact');
const demo = require('./demo');
const assistant = require('./assistant');
const questions = require('./questions');
const sms = require('./sms');
const messages = require('./messages');
const reminders = require('./reminders');
const auth = require('./auth');
const staffAuth = require('./staffAuth');
const payments = require('./payments');
const ussd = require('./ussd');
const smsCommands = require('./smsCommands');
const { importCsv } = require('./importFacilities');

const PUBLIC = path.join(__dirname, '..', 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 65536) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseBody(raw, contentType) {
  if (!raw) return {};
  if (String(contentType || '').includes('json')) {
    try { return JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid JSON'); }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const validCoords = (lat, lng) =>
  lat === undefined || lng === undefined || (Math.abs(lat) <= 90 && Math.abs(lng) <= 180);

function createServer(db) {
  const hits = new Map(); // ip -> { count, reset } for a simple per-IP rate limit
  const limited = (key, max) => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now > h.reset) { hits.set(key, { count: 1, reset: now + 60000 }); return false; }
    return ++h.count > max;
  };
  const reverseCache = new Map();
  let reverseQueue = Promise.resolve(), lastReverseAt = 0, reversePending = 0;
  const reversePlace = (lat, lng) => {
    const key = `${config.reverseGeocoderUrl}:${lat.toFixed(3)},${lng.toFixed(3)}`;
    const cached = reverseCache.get(key);
    if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return Promise.resolve(cached.value);
    if (reversePending >= 20) return Promise.resolve(null);
    reversePending++;
    const task = reverseQueue.then(async () => {
      const wait = Math.max(0, 1100 - (Date.now() - lastReverseAt));
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      lastReverseAt = Date.now();
      const url = new URL(config.reverseGeocoderUrl);
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('lat', String(lat));
      url.searchParams.set('lon', String(lng));
      url.searchParams.set('zoom', '14');
      url.searchParams.set('addressdetails', '1');
      const response = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'MamaSafe/0.1 (location area lookup)' },
        signal: AbortSignal.timeout(6000)
      });
      if (!response.ok) return null;
      const data = await response.json();
      const address = data.address || {};
      const locality = address.neighbourhood || address.suburb || address.village || address.town || address.municipality || address.city || address.hamlet;
      const district = address.state_district || address.county || address.city_district;
      const region = address.state;
      const parts = [...new Set([locality, district, region, address.country].filter(Boolean).map((x) => String(x).trim()))];
      const value = parts.length ? { place: parts.join(', '), countryCode: address.country_code || null } : null;
      if (value) {
        if (reverseCache.size >= 1000) reverseCache.delete(reverseCache.keys().next().value);
        reverseCache.set(key, { at: Date.now(), value });
      }
      return value;
    });
    reverseQueue = task.catch(() => {});
    return task.catch(() => null).finally(() => { reversePending--; });
  };
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now > v.reset) hits.delete(k); }, 60000).unref();

  function adminCheck(req) {
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) {
      const principal = staffAuth.current(db, h.slice(7));
      if (principal) return principal;
    }
    if (h.startsWith('Basic ')) {
      const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
      if (config.dashboard.pass && auth.safeEqual(u, config.dashboard.user) && auth.safeEqual(rest.join(':'), config.dashboard.pass)) return { name: u, legacy: true };
    }
    throw new HttpError(401, 'Please sign in to continue.');
  }

  function webhookCheck(query) {
    if (config.webhookKey && !auth.safeEqual(query.get('key') || '', config.webhookKey)) throw new HttpError(403, 'Forbidden');
  }

  function motherAuth(req) {
    const h = req.headers.authorization || '';
    const phone = auth.phoneForToken(db, h.startsWith('Bearer ') ? h.slice(7) : '');
    if (!phone) throw new HttpError(401, 'Please sign in again.');
    return { phone, mother: mothersSvc.byPhone(db, phone) };
  }

  function profile(mother) {
    const g = schedule.gestation(mother.lmp);
    const account = db.prepare('SELECT email, recovery_hash FROM accounts WHERE phone = ?').get(mother.phone);
    return {
      registered: true,
      demo: demo.isDemoPhone(mother.phone),
      account: { passwordSet: !!account, emailSet: !!(account && account.email), recoverySet: !!account },
      mother: { id: mother.id, name: mother.name, phone: mother.phone, lmp: mother.lmp, smsOptin: mother.sms_optin, contactPhone: mother.contact_phone, contactVerified: !!mother.contact_verified_at, facilityId: mother.facility_id },
      gestation: g,
      edd: schedule.edd(mother.lmp),
      visits: schedule.visits(mother.lmp),
      next: schedule.nextVisit(mother.lmp),
      facility: mother.facility_id ? facilities.publicView(facilities.byId(db, mother.facility_id)) : null,
      payment: payments.summary(db, mother.id)
    };
  }

  // ---- routes: [method, path regex, handler] -> returns { status?, json?, text?, headers? }
  const routes = [];
  const route = (method, p, handler) => routes.push({ method, re: new RegExp('^' + p.replace(/:\w+/g, '([^/]+)') + '$'), handler });

  route('GET', '/healthz', () => ({ json: { ok: true } }));

  // Gateways
  route('POST', '/ussd', ({ body, query }) => {
    webhookCheck(query);
    return { text: ussd.handle(db, { phone: body.phoneNumber, text: body.text || '' }) };
  });
  route('POST', '/sms/inbound', ({ body, query }) => {
    webhookCheck(query);
    const from = body.from;
    const reply = smsCommands.handle(db, { from, text: body.text });
    const to = normalizePhone(from);
    if (reply && to) sms.send(db, to, reply, 'reply');
    return { text: 'OK' };
  });

  // Public API
  const helplines = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'seed', 'helplines.json'), 'utf8')); } catch { return { lines: [] }; }
  })();
  route('GET', '/api/config', () => ({
    json: {
      ussdCode: config.ussdCode, smsNumber: config.smsNumber, emergencyNumber: config.emergencyNumber, countryCode: config.countryCode,
      demoOpen: demoOpenAllowed(), requirePhoneCode: config.requirePhoneCode,
      googleMapsKey: config.googleMapsKey, googleMapId: config.googleMapId, helplines: helplines.lines, helplinesChecked: helplines.researched_on
    }
  }));
  route('GET', '/api/location/reverse', async ({ query }) => {
    const lat = num(query.get('lat')), lng = num(query.get('lng'));
    if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng) || !validCoords(lat, lng)) throw new HttpError(400, 'Bad coordinates');
    return { json: { location: await reversePlace(lat, lng) } };
  });
  // Find facilities. lat/lng sorts nearest first; kind, open24 and q (name or district) filter;
  // limit/offset page. alert_phone and internal notes are never included.
  route('GET', '/api/facilities', ({ query }) => {
    const lat = num(query.get('lat')), lng = num(query.get('lng'));
    if (lat !== undefined && !Number.isFinite(lat) || lng !== undefined && !Number.isFinite(lng) || !validCoords(lat, lng)) throw new HttpError(400, 'Bad coordinates');
    const opts = {
      lat, lng, kind: query.get('kind') || undefined, ownership: query.get('ownership') || undefined,
      q: query.get('q') || undefined, open24: query.get('open24') === '1'
    };
    const limit = Math.min(Math.max(Number(query.get('limit')) || 200, 1), 500);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const all = facilities.list(db, opts);
    return { json: { total: all.length, facilities: all.slice(offset, offset + limit).map(facilities.publicView) } };
  });
  route('GET', '/api/symptoms', () => ({ json: { symptoms: triage.visibleSymptoms() } }));
  route('POST', '/api/triage', ({ body }) => {
    const ids = Array.isArray(body.symptoms) ? body.symptoms.filter((s) => typeof s === 'string').slice(0, 20) : [];
    const r = triage.classify(ids);
    return { json: { ...r, labels: triage.labelsFor(r.matched) } };
  });

  // Payments (optional). The browser is sent to Flutterwave's hosted page; we confirm with them directly.
  route('POST', '/api/payments/checkout', async ({ req, body, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('pay:' + ip, 10)) throw new HttpError(429, 'Slow down.');
    try {
      const r = await payments.checkout(db, mother, { email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email || '') ? body.email : undefined });
      return { json: { link: r.link, mock: !!r.mock } };
    } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
  });
  // Send a payment prompt to the mother's MTN MoMo phone; she approves it with her PIN.
  route('POST', '/api/payments/momo', async ({ req, body, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('momo:' + ip, 10)) throw new HttpError(429, 'Slow down.');
    try {
      const r = await payments.momoPush(db, mother, body.phone || undefined);
      return { json: { ok: true, payer: r.payer } };
    } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
  });
  // The page polls this while she approves on her phone; it asks MTN if a prompt is open.
  route('GET', '/api/payments/status', async ({ req }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    const polled = await payments.pollOpen(db, mother.id);
    return { json: { ...payments.summary(db, mother.id), last: polled && polled.status } };
  });
  for (const method of ['PUT', 'POST']) {
    route(method, '/webhooks/airtel/:key', async ({ params, body }) => {
      const r = await payments.airtelCallback(db, params[0], body);
      return { status: r.status, text: r.text };
    });
    route(method, '/webhooks/momo/:key', async ({ params, body }) => {
      const r = await payments.momoCallback(db, params[0], body);
      return { status: r.status, text: r.text };
    });
  }
  route('POST', '/webhooks/flutterwave', async ({ req, body }) => {
    const r = await payments.webhook(db, req.headers, body);
    return { status: r.status, text: r.text };
  });
  // Where Flutterwave sends the mother's browser afterwards. The URL's "status" is NOT trusted.
  route('GET', '/pay/return', async ({ query }) => {
    const ref = query.get('tx_ref') || '';
    let st = 'pending';
    try { st = (await payments.verify(db, ref)).status; } catch { /* webhook will settle it */ }
    return { redirect: '/?payment=' + (st === 'successful' ? 'success' : st === 'failed' ? 'failed' : 'pending') };
  });
  route('GET', '/pay/mock', ({ query }) => {
    if (config.env === 'production' || payments.live()) throw new HttpError(404, 'Not found');
    const r = payments.mockComplete(db, query.get('tx_ref') || '', query.get('result') !== 'fail');
    return { redirect: '/?payment=' + (r.status === 'successful' ? 'success' : 'failed') };
  });

  // Wait briefly for the SMS provider, so a failed send is shown now instead of a code that never arrives.
  async function smsFailed(id) {
    if (!sms.configured() || !id) return false;
    // Both configured providers may be tried, each with a 15-second request timeout.
    await Promise.race([sms.settled(id), new Promise((r) => setTimeout(r, 31000).unref())]);
    const row = db.prepare('SELECT status FROM outbox WHERE id = ?').get(id);
    return !!row && row.status === 'failed';
  }

  // Phone sign-in
  route('POST', '/api/account/register', ({ body, ip }) => {
    if (limited('account-register:' + ip, 8)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const phone = normalizePhone(body.phone);
    if (!phone) throw new HttpError(400, 'Enter a valid phone number.');
    const email = String(body.email || '').trim().toLowerCase();
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new HttpError(400, 'Enter a valid email address, or leave it blank.');
    if (String(body.password || '').length < auth.PASSWORD_MIN) throw new HttpError(400, `Choose a password of at least ${auth.PASSWORD_MIN} characters.`);
    const result = auth.registerPassword(db, { phone, email: email || null, password: body.password, confirmationCode: body.code, requireCode: config.requirePhoneCode });
    if (result.error) throw new HttpError(result.status, result.error);
    const mother = mothersSvc.byPhone(db, phone);
    return { status: 201, json: { token: result.token, registered: !!mother } };
  });
  route('POST', '/api/account/login', ({ body, ip }) => {
    if (limited('account-login:' + ip, 20)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const raw = String(body.identifier || '').trim();
    if (!raw || raw.length > 254) throw new HttpError(400, 'Enter your phone number or email.');
    let identifier;
    if (raw.includes('@')) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) throw new HttpError(400, 'Enter a valid email address.');
      identifier = raw.toLowerCase();
    } else {
      identifier = normalizePhone(raw);
      if (!identifier) throw new HttpError(400, 'Enter a valid phone number or email.');
    }
    const result = auth.loginPassword(db, { identifier, password: body.password });
    if (result.error) throw new HttpError(result.status, result.error);
    const account = db.prepare('SELECT phone FROM accounts WHERE phone = ? OR email = ? COLLATE NOCASE').get(identifier, identifier);
    const mother = account && mothersSvc.byPhone(db, account.phone);
    return { json: { token: result.token, registered: !!mother } };
  });
  route('POST', '/api/account/password', ({ req, body, ip }) => {
    const { phone, mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Complete your profile first.');
    if (limited('account-password:' + ip, 8)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const emailInput = String(body.email || '').trim().toLowerCase();
    const email = emailInput || undefined;
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new HttpError(400, 'Enter a valid email address, or leave it blank.');
    const result = auth.setPassword(db, { phone, email, password: body.password });
    if (result.error) throw new HttpError(result.status, result.error);
    return { json: result };
  });
  const identifierOf = (raw) => {
    raw = String(raw || '').trim();
    if (!raw || raw.length > 254) throw new HttpError(400, 'Enter your phone number or email.');
    if (raw.includes('@')) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) throw new HttpError(400, 'Enter a valid email address.');
      return raw.toLowerCase();
    }
    const phone = normalizePhone(raw);
    if (!phone) throw new HttpError(400, 'Enter a valid phone number or email.');
    return phone;
  };
  // Forgot password, step 1: text a code to the phone on the account.
  route('POST', '/api/account/recover/request', async ({ body, ip }) => {
    if (limited('account-recover-request:' + ip, 8)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const identifier = identifierOf(body.identifier);
    if (!sms.configured() && config.env === 'production') throw new HttpError(503, 'Password reset by SMS is unavailable. Please try again later.');
    const r = auth.requestRecovery(db, identifier);
    if (r.error) throw new HttpError(429, r.error);
    if (r.smsId && await smsFailed(r.smsId)) throw new HttpError(502, 'We could not send the SMS right now. Please try again in a minute.');
    return { json: { ok: true, ...(r.phone ? { phoneHint: '***' + r.phone.slice(-3) } : {}), ...(config.env !== 'production' && r.code ? { devCode: r.code } : {}) } };
  });
  // Forgot password, step 2: the code from the SMS plus a new password.
  route('POST', '/api/account/recover', ({ body, ip }) => {
    if (limited('account-recover:' + ip, 8)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const result = auth.recoverPassword(db, { identifier: identifierOf(body.identifier), code: body.code, password: body.password });
    if (result.error) throw new HttpError(result.status, result.error);
    return { json: { ok: true } };
  });

  // Legacy OTP endpoints remain available for existing SMS-based deployments during migration.
  route('POST', '/api/otp/request', async ({ body, ip }) => {
    if (limited('otp:' + ip, 10)) throw new HttpError(429, 'Slow down and try again soon.');
    const phone = normalizePhone(body.phone);
    if (!phone) throw new HttpError(400, 'Enter a valid phone number.');
    if (!sms.configured() && config.env === 'production' && !demo.isDemoPhone(phone)) {
      throw new HttpError(503, 'Phone verification is unavailable. Please try again later.');
    }
    const r = auth.requestOtp(db, phone);
    if (r.error) throw new HttpError(429, r.error);
    if (r.demo) return { json: { ok: true, phone, demo: true } };
    if (await smsFailed(r.smsId)) {
      throw new HttpError(502, 'We could not send the SMS right now. Please try again in a minute.');
    }
    // Development convenience only: never returned in production.
    return { json: { ok: true, phone, ...(config.env !== 'production' ? { devCode: r.code } : {}) } };
  });
  route('POST', '/api/otp/verify', ({ body, ip }) => {
    if (limited('verify:' + ip, 20)) throw new HttpError(429, 'Slow down and try again soon.');
    const phone = normalizePhone(body.phone);
    if (!phone) throw new HttpError(400, 'Enter a valid phone number.');
    const r = auth.verifyOtp(db, phone, body.code);
    if (r.error) throw new HttpError(400, r.error);
    const m = mothersSvc.byPhone(db, phone);
    return { json: { token: r.token, registered: !!m } };
  });

  // Signed-in mother
  route('GET', '/api/me', ({ req }) => {
    const { phone, mother } = motherAuth(req);
    const account = db.prepare('SELECT email, recovery_hash FROM accounts WHERE phone = ?').get(phone);
    const accountStatus = { passwordSet: !!account, emailSet: !!(account && account.email), recoverySet: !!account };
    return { json: mother ? { ...profile(mother), account: accountStatus } : { registered: false, phone, account: accountStatus, ...(demo.isDemoPhone(phone) ? { demo: true } : {}) } };
  });
  route('POST', '/api/register', ({ req, body }) => {
    const { phone, mother } = motherAuth(req);
    if (mother) throw new HttpError(409, 'Already registered.');
    const fullName = String(body.name || '').trim().replace(/\s+/g, ' ');
    if (fullName.length > 80 || fullName.split(' ').filter(Boolean).length < 2) {
      throw new HttpError(400, 'Enter your full name, including your first and family names.');
    }
    const lmp = String(body.lmp || '');
    if (!schedule.validateLmp(schedule.parseDate(lmp), schedule.localToday())) {
      throw new HttpError(400, 'The last period date must be within the last 40 weeks and not in the future.');
    }
    const facilityId = body.facilityId ? Number(body.facilityId) : null;
    if (facilityId && !facilities.byId(db, facilityId)) throw new HttpError(400, 'Unknown facility.');
    // The emergency contact is optional here: it never blocks registration. The app keeps reminding her to add and confirm it.
    const contactPhone = body.contactPhone ? normalizePhone(body.contactPhone) : null;
    if (body.contactPhone && !contactPhone) throw new HttpError(400, 'Emergency contact number is not valid.');
    const registrationLat = body.location && Number(body.location.lat);
    const registrationLng = body.location && Number(body.location.lng);
    if (body.location && (!Number.isFinite(registrationLat) || registrationLat < -90 || registrationLat > 90 || !Number.isFinite(registrationLng) || registrationLng < -180 || registrationLng > 180)) {
      throw new HttpError(400, 'Could not verify that location. Try sharing it again or continue without it.');
    }
    const m = mothersSvc.create(db, {
      phone, name: fullName, lmp, facilityId, contactPhone,
      registrationLat: body.location ? registrationLat : null, registrationLng: body.location ? registrationLng : null,
      registrationLocationAt: body.location ? new Date().toISOString() : null,
      smsOptin: body.smsOptin !== false, channel: 'app'
    });
    sms.send(db, phone, messages.welcome(db, m), 'welcome');
    return { status: 201, json: profile(m) };
  });
  route('PATCH', '/api/me', ({ req, body }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Not registered.');
    const f = {};
    if (body.name !== undefined) f.name = String(body.name).trim().replace(/\s+/g, ' ').slice(0, 80) || null;
    if (body.smsOptin !== undefined) f.smsOptin = !!body.smsOptin;
    if (body.facilityId !== undefined) {
      if (body.facilityId && !facilities.byId(db, Number(body.facilityId))) throw new HttpError(400, 'Unknown facility.');
      f.facilityId = body.facilityId ? Number(body.facilityId) : null;
    }
    if (body.contactPhone !== undefined) {
      f.contactPhone = body.contactPhone ? normalizePhone(body.contactPhone) : null;
      if (body.contactPhone && !f.contactPhone) throw new HttpError(400, 'Emergency contact number is not valid.');
    }
    return { json: profile(mothersSvc.update(db, mother.id, f)) };
  });
  route('POST', '/api/alerts', ({ req, body, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('alert:' + ip, 10)) throw new HttpError(429, 'Slow down.');
    const ids = Array.isArray(body.symptoms) && body.symptoms.length ? body.symptoms : ['sos'];
    const result = triage.classify(ids);
    if (result.level !== 'emergency') throw new HttpError(400, 'These symptoms are not an emergency.');
    const lat = num(body.lat), lng = num(body.lng);
    if (!validCoords(lat, lng)) throw new HttpError(400, 'Bad coordinates');
    const r = alerts.createAlert(db, { mother, symptoms: result.matched, lat, lng, channel: 'app' });
    return {
      status: 201,
      json: {
        alertId: r.alert.id, duplicate: r.duplicate, notified: r.notified, facility: r.facility && facilities.publicView(r.facility),
        transport: { asked: r.transport.asked, nearby: r.transport.nearby }
      }
    };
  });

  // Drivers near her (or in her district), with tap-to-call numbers. Signed-in mothers only, so the
  // numbers of volunteer drivers are not handed out to anyone on the internet.
  route('GET', '/api/transport/nearby', ({ req, query }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    const lat = num(query.get('lat')), lng = num(query.get('lng'));
    if (lat !== undefined && !Number.isFinite(lat) || lng !== undefined && !Number.isFinite(lng) || !validCoords(lat, lng)) throw new HttpError(400, 'Bad coordinates');
    const fac = mother.facility_id ? facilities.byId(db, mother.facility_id) : null;
    const list = transport.nearby(db, { lat, lng, area: fac && fac.area, facilityId: fac && fac.id, limit: 8 });
    return { json: { transport: list.map(transport.publicView) } };
  });

  // Emergency-contact confirmation: a code goes to the CONTACT's phone; she types it in.
  route('POST', '/api/contact/request', async ({ req, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('contact:' + ip, 10)) throw new HttpError(429, 'Slow down and try again soon.');
    const r = contact.requestCode(db, mother);
    if (r.error) throw new HttpError(r.status || (r.limited ? 429 : 400), r.error);
    if (r.demo) return { json: { ok: true, sentTo: r.to, devCode: r.code, demo: true } };
    if (await smsFailed(r.smsId)) throw new HttpError(502, 'We could not text that number right now. Please try again in a minute.');
    // Development convenience only: never returned in production.
    return { json: { ok: true, sentTo: r.to, ...(config.env !== 'production' ? { devCode: r.code } : {}) } };
  });
  route('POST', '/api/contact/verify', ({ req, body, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('cverify:' + ip, 20)) throw new HttpError(429, 'Slow down and try again soon.');
    const r = contact.verifyCode(db, mother, body.code);
    if (r.error) throw new HttpError(400, r.error);
    return { json: profile(mothersSvc.byId(db, mother.id)) };
  });

  // Staff account creation and sign-in. Shared dashboard credentials remain usable during migration.
  // ---- Open demo: no sign-in. Sandboxed accounts only, and never when real mothers are in the database.
  function demoOpenAllowed() {
    if (!config.demoOpen) return false;
    if (config.demoOpenAllowReal) return true;
    return db.prepare('SELECT COUNT(*) AS n FROM mothers WHERE phone != ?').get(demo.OPEN_PHONE).n === 0;
  }
  function demoOpenGuard() {
    if (!demoOpenAllowed()) throw new HttpError(403, 'Open demo is off.');
  }
  route('POST', '/api/demo/open', () => {
    demoOpenGuard();
    let m = mothersSvc.byPhone(db, demo.OPEN_PHONE);
    if (!m) {
      const fac = db.prepare('SELECT id FROM facilities ORDER BY open24 DESC, id LIMIT 1').get();
      const lmp = new Date(Date.now() - 140 * 86400000).toISOString().slice(0, 10);
      m = mothersSvc.create(db, { phone: demo.OPEN_PHONE, name: 'Demo mother', lmp, facilityId: fac ? fac.id : null, contactPhone: '+256700000098', channel: 'web' });
      mothersSvc.update(db, m.id, { contactVerifiedAt: new Date().toISOString() });
    }
    return { json: auth.issueToken(db, demo.OPEN_PHONE, Date.now()) };
  });
  route('POST', '/api/admin/demo/open', () => {
    demoOpenGuard();
    const email = 'demo-staff@mamasafe.invalid';
    const acct = db.prepare('SELECT id, email, name FROM staff_accounts WHERE email = ? COLLATE NOCASE').get(email);
    if (!acct) return { json: staffAuth.register(db, { name: 'Demo staff', email, password: require('crypto').randomBytes(24).toString('hex') }) };
    return { json: { token: staffAuth.issueSession(db, { staffId: acct.id }), staff: acct } };
  });
  route('POST', '/api/admin/account/register', ({ body, ip }) => {
    if (limited('staff-register:' + ip, 8)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const name = String(body.name || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!name) throw new HttpError(400, 'Enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new HttpError(400, 'Enter a valid email address.');
    if (config.env === 'production') {
      if (!config.dashboard.inviteCode) throw new HttpError(503, 'Staff account creation is not configured. Ask the system administrator to set STAFF_INVITE_CODE.');
      if (!auth.safeEqual(String(body.inviteCode || ''), config.dashboard.inviteCode)) throw new HttpError(403, 'The staff invite code is incorrect.');
    }
    try { return { status: 201, json: staffAuth.register(db, { name, email, password }) }; }
    catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
  });
  route('POST', '/api/admin/account/login', ({ body, ip }) => {
    if (limited('staff-login:' + ip, 12)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const identifier = String(body.identifier || '').trim();
    const password = String(body.password || '');
    if (identifier.includes('@')) {
      const signedIn = staffAuth.login(db, { email: identifier.toLowerCase(), password });
      if (signedIn) return { json: signedIn };
    }
    if (config.dashboard.pass && auth.safeEqual(identifier, config.dashboard.user) && auth.safeEqual(password, config.dashboard.pass)) {
      const token = staffAuth.issueSession(db, { legacyUser: config.dashboard.user });
      return { json: { token, staff: { name: config.dashboard.user, legacy: true } } };
    }
    throw new HttpError(401, 'Email or password is incorrect.');
  });
  route('GET', '/api/admin/session', ({ req }) => {
    const staff = adminCheck(req);
    return { json: { staff } };
  });
  route('POST', '/api/admin/account/logout', ({ req }) => {
    const h = req.headers.authorization || '';
    staffAuth.logout(db, h.startsWith('Bearer ') ? h.slice(7) : '');
    return { json: { ok: true } };
  });

  // Dashboard API (staff session or legacy shared credentials)
  route('GET', '/api/admin/alerts', ({ req, query }) => {
    adminCheck(req);
    const status = query.get('status') || undefined;
    const facilityId = query.get('facility') ? Number(query.get('facility')) : undefined;
    return { json: { alerts: alerts.listForDashboard(db, { status, facilityId }), facilities: facilities.list(db).map((f) => ({ id: f.id, name: f.name })) } };
  });
  route('POST', '/api/admin/alerts/:id/ack', ({ req, params }) => {
    adminCheck(req);
    const ok = alerts.acknowledge(db, Number(params[0]), 'dashboard');
    return { status: ok ? 200 : 404, json: { ok } };
  });
  route('GET', '/api/admin/facilities', ({ req }) => {
    adminCheck(req);
    const rows = db.prepare(`SELECT id, code, name, area, kind, phone, emergency_phone, toll_free, alert_phone,
      open24, contact_confidence, researched_on FROM facilities ORDER BY area, name`).all();
    return { json: { facilities: rows.map((f) => ({ ...f, open24: f.open24 == null ? null : !!f.open24 })) } };
  });
  // Staff-maintained contact details. alert_phone must be a MOBILE that can receive SMS.
  route('PATCH', '/api/admin/facilities/:id', ({ req, params, body }) => {
    adminCheck(req);
    const f = facilities.byId(db, Number(params[0]));
    if (!f) throw new HttpError(404, 'Unknown facility.');
    const sets = [], vals = [];
    for (const k of ['phone', 'emergency_phone', 'toll_free', 'alert_phone']) {
      if (body[k] === undefined) continue;
      const v = body[k] ? normalizePhone(body[k]) : null;
      if (body[k] && !v) throw new HttpError(400, `${k} is not a valid number.`);
      sets.push(`${k} = ?`); vals.push(v);
    }
    if (body.open24 !== undefined) {
      if (body.open24 !== null && typeof body.open24 !== 'boolean') throw new HttpError(400, 'open24 must be true, false or null.');
      sets.push('open24 = ?'); vals.push(body.open24 === null ? null : body.open24 ? 1 : 0);
    }
    if (sets.length) {
      sets.push('contact_confidence = ?', 'researched_on = ?');
      vals.push('medium', new Date().toISOString().slice(0, 10));
      db.prepare(`UPDATE facilities SET ${sets.join(', ')} WHERE id = ?`).run(...vals, f.id);
    }
    return { json: { facility: facilities.byId(db, f.id) } };
  });
  // Ask MamaSafe: fixed, reviewed answers, with a way to pass a question on to the clinic.
  route('POST', '/api/chat', ({ req, body, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('chat:' + ip, 60)) throw new HttpError(429, 'Slow down and try again soon.');
    return { json: assistant.answer(String(body.text || '').slice(0, 300), mother) };
  });
  route('GET', '/api/chat/suggestions', () => ({ json: { suggestions: assistant.SUGGESTIONS } }));
  route('POST', '/api/chat/escalate', ({ req, body, ip }) => {
    const { mother } = motherAuth(req);
    if (!mother) throw new HttpError(404, 'Register first.');
    if (limited('escalate:' + ip, 10)) throw new HttpError(429, 'Slow down and try again soon.');
    try {
      const r = questions.create(db, mother, body.text);
      return { json: { ok: true, notified: r.notified, demo: !!r.demo, facility: r.facility ? { name: r.facility.name, phone: facilities.bestPhone(r.facility) } : null } };
    } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
  });
  route('GET', '/api/admin/questions', ({ req, query }) => {
    adminCheck(req);
    return { json: { questions: questions.list(db, { status: query.get('status') || 'new' }) } };
  });
  route('PATCH', '/api/admin/questions/:id', ({ req, params }) => {
    adminCheck(req);
    return { json: { ok: questions.handle(db, Number(params[0])) } };
  });
  // Transport directory (staff). Drivers are never contacted until active = true.
  route('GET', '/api/admin/transport', ({ req }) => {
    adminCheck(req);
    return { json: { kinds: transport.KINDS, transport: transport.listAll(db) } };
  });
  route('POST', '/api/admin/transport', ({ req, body }) => {
    adminCheck(req);
    try { return { status: 201, json: { provider: transport.create(db, body) } }; } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
  });
  route('PATCH', '/api/admin/transport/:id', ({ req, params, body }) => {
    adminCheck(req);
    try { return { json: { provider: transport.update(db, Number(params[0]), body) } }; } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
  });
  route('POST', '/api/admin/mothers/:id/waive', ({ req, params, body }) => {
    adminCheck(req);
    const m = mothersSvc.byId(db, Number(params[0]));
    if (!m) throw new HttpError(404, 'Unknown mother.');
    payments.waive(db, m.id, 'dashboard', String(body.note || ''));
    return { json: payments.summary(db, m.id) };
  });
  route('GET', '/api/admin/payments', ({ req }) => {
    adminCheck(req);
    return { json: { payments: payments.list(db) } };
  });
  route('GET', '/api/admin/outbox', ({ req }) => {
    adminCheck(req);
    return { json: { sms: { live: sms.configured(), provider: sms.provider() }, messages: db.prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT 100').all() } };
  });

  function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname === '/dashboard' ? '/dashboard.html' : pathname;
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found');
    const ext = path.extname(file);
    const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream' };
    if (['.html', '.js', '.css', '.svg', '.webmanifest'].includes(ext)) headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  }

  return http.createServer(async (req, res) => {
    const secure = {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' https://unpkg.com" + (config.googleMapsKey ? ' https://maps.googleapis.com' : '') + '; ' +
        "style-src 'self' 'unsafe-inline' https://unpkg.com" + (config.googleMapsKey ? ' https://fonts.googleapis.com' : '') + '; ' +
        "img-src 'self' data: https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://server.arcgisonline.com https://unpkg.com" + (config.googleMapsKey ? ' https://maps.gstatic.com https://maps.googleapis.com https://*.ggpht.com https://*.googleusercontent.com' : '') + '; ' +
        "font-src 'self' https://fonts.gstatic.com; " +
        "connect-src 'self'" + (config.googleMapsKey ? ' https://maps.googleapis.com https://*.googleapis.com' : '') + "; worker-src 'self' blob:; frame-ancestors 'none'"
    };
    for (const [k, v] of Object.entries(secure)) res.setHeader(k, v);
    try {
      const trust = process.env.TRUST_PROXY === 'true';
      const ip = (trust && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      if ((pathname.startsWith('/api/') || pathname === '/ussd' || pathname === '/sms/inbound') && limited('api:' + ip, 240)) {
        throw new HttpError(429, 'Too many requests');
      }
      const hasBody = ['POST', 'PUT', 'PATCH'].includes(req.method);
      const body = hasBody ? parseBody(await readBody(req), req.headers['content-type']) : {};
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = pathname.match(r.re);
        if (!m) continue;
        const out = (await r.handler({ req, body, query: url.searchParams, params: m.slice(1), ip })) || {};
        if (out.redirect) { res.writeHead(302, { Location: out.redirect, 'Cache-Control': 'no-store' }); return res.end(); }
        if (out.text !== undefined) {
          res.writeHead(out.status || 200, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end(out.text);
        }
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(out.json || {}));
      }
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...(e.headers || {}) });
      res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong.' : e.message }));
    }
  });
}

// First run: load the curated Uganda list (real hospitals, contact details flagged by confidence).
function seedFacilities(db) {
  if (facilities.count(db) > 0) return;
  const r = importCsv(db, path.join(__dirname, '..', 'seed', 'facilities.uganda.csv'));
  console.warn(`Loaded ${r.imported} hospitals from seed/facilities.uganda.csv. Add health centres and clinics with: npm run import:facilities`);
  console.warn('Phone numbers have contact_confidence flags. Confirm them by phone, and set alert_phone (a mobile) per facility so alerts can be sent by SMS.');
}

function main() {
  const db = open(config.dbPath);
  seedFacilities(db);
  if (config.env === 'production' && !config.dashboard.inviteCode && !config.dashboard.pass) {
    console.warn('WARNING: Set STAFF_INVITE_CODE to enable staff account registration (or DASHBOARD_USER and DASHBOARD_PASS for legacy access).');
  } else if (config.env !== 'production' && !config.dashboard.pass) {
    console.warn('DEVELOPMENT: staff account creation is open; dashboard data still requires sign-in.');
  }
  if (!sms.configured()) console.warn('SMS is in DRY-RUN mode: messages are recorded but not sent. Set EGOSMS_USERNAME and EGOSMS_PASSWORD to send.');
  const server = createServer(db);
  server.listen(config.port, () => console.log(`MamaSafe listening on http://localhost:${config.port}`));
  const tick = () => { try { const n = reminders.run(db); if (n) console.log(`Queued ${n} visit reminder(s).`); } catch (e) { console.error('reminders failed', e); } };
  setTimeout(tick, 10000).unref();
  setInterval(tick, 30 * 60000).unref();
  setInterval(() => sms.retryPending(db).catch(() => {}), 5 * 60000).unref();
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) main();

module.exports = { createServer, seedFacilities };
