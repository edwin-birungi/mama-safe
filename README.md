# MamaSafe

Antenatal care for mothers on **any phone**: visit reminders, a danger-sign check, emergency alerts to the nearest facility, and a map of nearby care. It works three ways, all backed by one database:

| Channel | Who it is for | How |
|---|---|---|
| Web app (installable PWA) | Mothers with smartphones | `/` |
| USSD (`*123#`) | Mothers with basic phones, no data | `POST /ussd` |
| SMS keywords | Anyone who can text; health workers | `POST /sms/inbound` |
| Facility dashboard | Midwives and clinic staff | `/dashboard` |

No database server and no `npm install`: it uses Node 22's built-in SQLite and HTTP server.

## Run it in 30 seconds

```bash
node -v        # must be 22.5 or newer
npm start      # http://localhost:3000
npm test       # 128 tests
```

On first start (development mode) it loads **22 real Ugandan hospitals** (`seed/facilities.uganda.csv`, see *Facility data* below) and runs SMS in **dry-run mode**: every message is recorded and visible in the dashboard's *Messages* tab, but nothing is actually sent. Web accounts use a password; phone is required and email is optional. Signup sends a one-time confirmation code by SMS to verify phone ownership. Development displays the code in the app; production requires a working SMS provider. Passwords are stored as salted scrypt hashes. If a mother forgets her password, she taps *Forgot your password?* and a code is sent by SMS to her phone. Email addresses are not verified.

Try it:
1. Open `http://localhost:3000`, create an account with a phone number, optional email, and password, then complete the pregnancy profile.
2. Open `http://localhost:3000/dashboard` in another tab. Press **SOS** in the app. The alert appears; click *I am acting on this*.
3. Simulate a feature phone:
   ```bash
   curl -d 'phoneNumber=+256712345678&text='        localhost:3000/ussd      # language menu
   curl -d 'phoneNumber=+256712345678&text=1'       localhost:3000/ussd      # English main menu
   curl -d 'phoneNumber=+256712345678&text=1*1'     localhost:3000/ussd      # English -> register
   curl -d 'phoneNumber=+256712345678&text=2*1'     localhost:3000/ussd      # Luganda -> register
   curl -d 'from=+256712345678&text=HELP'           localhost:3000/sms/inbound
   ```

## Facility dashboard setup

Open the same site and choose **Facility staff** in the header, or go directly to `/dashboard`. Staff can create individual accounts and sign in with their work email and password. In development, account creation is open. In production, set `MAMASAFE_ENV=production` and a strong, private `STAFF_INVITE_CODE`; share it only with staff you authorize to access maternal alerts and provider contact details. Existing `DASHBOARD_USER` and `DASHBOARD_PASS` credentials can still sign in while staff move to individual accounts.

Staff setup in the dashboard:
1. In **Facilities**, confirm each clinic's main, emergency and toll-free numbers. Add the monitored mobile `alert_phone` that should receive SOS texts, and set whether it is open 24 hours. A facility without `alert_phone` still appears in Care, but MamaSafe cannot text it about an emergency.
2. In **Transport**, add providers who agreed to be listed and contacted: name, type, mobile number, and district. Add their base latitude/longitude and service radius for GPS-based distance matching. District is required so mothers on USSD or without GPS can still match transport. Providers added here are saved in the same SQLite database the mother app reads.
3. To send real SMS, configure EgoSMS (`EGOSMS_USERNAME`, `EGOSMS_PASSWORD`, optional `EGOSMS_SENDER_ID`). In development without credentials, messages are dry-run; in production they are marked failed in the outbox instead of being reported as sent.

Keep `data/mamasafe.db` on persistent storage and back it up. Staff accounts and sessions are stored in this database. Accounts currently share the same dashboard permissions, so only invite people authorized to see maternal alerts and provider contact details. Set `STAFF_INVITE_CODE` to a long random value, for example one generated with `openssl rand -hex 24`.

## Going live

1. **EgoSMS account** (Pahappa Comms): configure `EGOSMS_USERNAME`, `EGOSMS_PASSWORD`, and, if enabled on your account, `EGOSMS_SENDER_ID`.
2. **Optional inbound SMS/USSD gateway.** If you use a gateway for incoming SMS or USSD, point its HTTPS callbacks to `/sms/inbound` and `/ussd`. The SMS route expects `from` and `text`; USSD expects `phoneNumber` and `text`. Add `?key=YOUR_WEBHOOK_KEY` to both URLs and set the matching `WEBHOOK_KEY`.
3. **Facility data and Google Maps.** See the next section.
4. **Host it.** Any small server works. `Dockerfile` included. Put it behind HTTPS (Caddy, nginx, a platform's built-in TLS), set `TRUST_PROXY=true`, mount `data/` on persistent storage and **back it up**.
5. **Set the environment** (see `.env.example`): `MAMASAFE_ENV=production`, `GOOGLE_MAPS_API_KEY`, `STAFF_INVITE_CODE`, `WEBHOOK_KEY`, `EGOSMS_USERNAME`, `EGOSMS_PASSWORD`, `EGOSMS_SENDER_ID`, `USSD_CODE`, `SMS_NUMBER`.
6. Send a test message to a number you control before enabling SMS workflows for real mothers.

## Facility data, Google Maps and contact numbers

**Find a hospital near me.** The *Find a hospital* screen works without signing in (button on the sign-in page; also *Care* in the app). It sorts by distance from the phone's GPS, searches by district or name, filters by hospital / health centre / clinic / open 24 hours, and shows a map with numbered pins. Every facility has tap-to-call buttons for each number we hold (main line, **emergency line**, **toll-free line**), a Google Maps directions link, and website/email when known. On USSD dial the menu's *Find a hospital*; by SMS text `CLINICS Gulu`.

**Google Maps.** Create a Maps JavaScript API key in Google Cloud, restrict it to your site's referrer (HTTP referrers), and set `GOOGLE_MAPS_API_KEY` (and optionally a Map ID in `GOOGLE_MAP_ID`; the default `DEMO_MAP_ID` is for testing). The app then uses Google Maps with advanced markers. Without a key, or if Google fails to load, it falls back to OpenStreetMap (Leaflet), and every facility still has a "Directions" link that opens Google Maps with no key. Google bills by usage; check their current pricing.

**Current location names.** When someone taps *Use current location*, MamaSafe can request an approximate area name from OpenStreetMap's Nominatim reverse-geocoding service. The coordinates are sent only after that user action; results are cached and lookups are queued to stay under one request per second per app. `REVERSE_GEOCODER_URL` can switch the lookup to another compatible service. The map itself is constrained to Uganda. Area names can be approximate or unavailable where map data is sparse.

**What is in the box (honest summary).** `seed/facilities.uganda.csv` holds 22 real hospitals (national and regional referral hospitals plus a few large private ones). Coordinates are mostly from Wikipedia (about 100 m accuracy at best). Contact numbers were collected from official hospital and directory pages and each row carries `contact_confidence` (`medium`, `low`, `none`), a `source` and `researched_on`. **Most rows have no phone number because none could be confirmed**; the app shows "No phone number on file" rather than guessing. Only Mulago has a facility toll-free line. `seed/helplines.json` lists national lines (999, 112, Uganda Red Cross 0800 211 088, Reproductive Health Uganda 0800 299 003) with sources; Ministry of Health lines seen only in 2020 sources are deliberately left out until confirmed. **Call every number before launch**, then re-check every few months.

**Health centres and clinics.** There are thousands in Uganda and no single clean public file, so load them from your sources:
```bash
npm run import:facilities -- my-facilities.csv          # Ministry of Health master list, district list, your own
npm run import:facilities -- --osm overpass.json        # OpenStreetMap export
```
CSV columns (aliases such as `facility_name`, `district`, `telephone`, `latitude` are understood): `code,name,kind,level,area,phone,emergency_phone,toll_free,alert_phone,email,website,lat,lng,open24,services`. Only `name` and `area` (district) are required. A phone cell with several numbers is split, and 0800/0801 numbers become the toll-free line. Re-running is safe (matched by code; curated rows win over OSM).
For OpenStreetMap, run this in https://overpass-turbo.eu (export as JSON) for Uganda, then import the file (data is ODbL, credit OpenStreetMap contributors):
```
[out:json][timeout:180];
area["ISO3166-1"="UG"]->.a;
( nwr["amenity"~"hospital|clinic|doctors"](area.a); nwr["healthcare"~"hospital|clinic|centre"](area.a); );
out center tags;
```

**Emergency alerts need a mobile number.** A hospital's landline or toll-free line cannot receive SMS. Set `alert_phone` (a monitored mobile, ideally the maternity ward's) per facility, via the CSV or the dashboard API (`PATCH /api/admin/facilities/:id`). Until it is set the alert is saved and shown on the dashboard, the mother is told **"we could not message them, please call"** with the facility's numbers, and the dashboard flags the alert as *not sent by SMS*. The app never claims a facility was told unless an SMS really went to it. `alert_phone` and internal notes are never shown publicly. Facilities acknowledge with `ACK <number>` from that mobile only.

## Emergency transport and emergency-contact codes

**Transport directory.** MamaSafe holds no transport data of its own, and it never invents phone numbers. Staff add the ambulances, boda riders, taxi drivers and volunteers who agreed to be contacted (dashboard *Transport* tab, or `npm run import:transport -- drivers.csv`; columns `name,kind,phone,area,lat,lng,radius_km,facility_code,notes`, see `test/fixtures/transport.sample.csv`). `kind` is `ambulance`, `boda`, `taxi`, `volunteer` or `other`. Each driver has a base location (optional), a service radius (default 15 km) and a district.

**What happens on an alert.** The nearest available drivers within their own radius are texted (the closest ambulance plus the nearest others, `TRANSPORT_DISPATCH_COUNT`, default 3). Without GPS (USSD or SMS) it uses drivers in the mother's district. The SMS says only "a pregnant woman needs urgent transport", with a map link or district. **It never includes her name, number or symptoms.** The driver replies `GO <alert number>`: the first to reply gets her name and number and a pickup link, the others are told it is taken, and the mother, the facility's alert mobile and her emergency contact are told who is coming. Drivers can text `BUSY` or `AVAILABLE` at any time; a driver who accepts is marked busy until they text `AVAILABLE`. The mother's app and the dashboard show who was asked and who accepted. Signed-in mothers can also tap to call the three nearest drivers. Set `TRANSPORT_AUTO_DISPATCH=false` to keep the directory but send nothing.

Limits you should know about:
- **Nobody is guaranteed to come.** It is a request to volunteers and riders, not an ambulance dispatch. Agree a response protocol with each facility and tell mothers plainly (the app guide does).
- **Driver locations are static** (their saved base), not live. A rider may be far from their base. Keep the list current and call-test every number.
- **Get consent and check legal duties** before listing anyone, and before texting a mother's pickup point to drivers. Only signed-in mothers and staff can see driver numbers.
- Staff, not drivers, add and remove people; there is no self-registration or rating yet.

**Emergency-contact confirmation.** On the Home screen a mother can save a contact and press *Send code to their phone*. The code goes to the **contact's** number (6 digits, hashed, expires in 10 minutes, 5 wrong tries, 3 codes an hour) and she types it in. This proves the number is right and that the person agrees. Over SMS: `CONTACT 0772123456` saves the number and texts it a code, then `CONFIRM 123456`. On USSD the main menu shows *7. Confirm contact* until it is done. Changing the number removes the confirmation. **Emergency alerts still go to an unconfirmed contact**, because an alert must not wait on this; the dashboard shows "(not confirmed)". Change that in `src/alerts.js` if you would rather send only to confirmed contacts.

## Payments (optional): MTN MoMo, Airtel Money and card

**MTN MoMo and Airtel Money (work on any phone).** The app, USSD (*Pay fee* in the menu) and SMS (`PAY`, or `PAY 0772123456` for another number) ask the mother's operator to put a payment prompt on her phone. She enters her mobile money PIN there. This is the route for mothers without smartphones. The network is chosen from the number's prefix (077/078/076/039 = MTN, 070/074/075 = Airtel); you can enable either or both. If a number has moved networks the operator refuses the prompt and the mother is told by SMS.

Setup (MTN MoMo Open API, Collection product):
1. Sandbox first: subscribe to the *Collection* product at https://momodeveloper.mtn.com to get your subscription key, create an API user and API key (the sandbox portal does this), then set `MOMO_SUBSCRIPTION_KEY`, `MOMO_API_USER`, `MOMO_API_KEY`. Leave `MOMO_TARGET_ENV=sandbox`. **The sandbox only accepts the currency EUR**, so set `PAYMENT_CURRENCY=EUR` while testing.
2. Production: MTN Uganda must approve you as a collections partner. You then create the API user and key in their Partner Portal, and set `MOMO_TARGET_ENV=mtnuganda`, `PAYMENT_CURRENCY=UGX` and the production keys. The base URL switches to `https://proxy.momoapi.mtn.com` automatically.
3. Callback: set `PUBLIC_URL` and a long random `MOMO_CALLBACK_KEY`; prompts then carry `X-Callback-Url: PUBLIC_URL/webhooks/momo/<key>`. MTN does not sign callbacks, so a callback only tells us when to check, and we always ask MTN for the status before crediting. Without callbacks the web app and a status poll still settle payments.

Behaviour: one open prompt per mother at a time (a second tap within 2 minutes re-uses it), the mother gets an SMS when payment is confirmed, and if the operator refuses the prompt she is told by SMS.

**Airtel Money setup** (Airtel Money Open API, collections):
1. Register at the Airtel Africa developer portal, create an application with the *Collection* product, and set `AIRTEL_CLIENT_ID` and `AIRTEL_CLIENT_SECRET`. Start with `AIRTEL_ENV=sandbox` (host `openapiuat.airtel.africa`); production uses `openapi.airtel.africa`. Airtel Uganda must approve your business for live use. The sandbox may require a different currency than UGX: set `PAYMENT_CURRENCY` to what the portal tells you.
2. In the portal set the callback URL to `https://YOUR-DOMAIN/webhooks/airtel/<AIRTEL_CALLBACK_KEY>` and put the same random key in `AIRTEL_CALLBACK_KEY`. As with MTN, a callback is only a hint: we call Airtel's status endpoint before crediting.
3. Flow used: `POST /auth/oauth2/token`, `POST /merchant/v2/payments/` (headers `X-Country: UG`, `X-Currency`), status via `GET /standard/v1/payments/{id}` where `TS` = paid, `TF` = failed, anything else keeps waiting.

---

**Card, and other mobile money, through Flutterwave.**

Off by default. Set `ENROLMENT_FEE` (for example `43000`) and mothers see a **Pay** button on the home screen. It sends them to **Flutterwave's hosted checkout**, where they choose MTN or Airtel mobile money or a card. Card numbers and mobile-money PINs are entered on Flutterwave's page, so this server never handles them.

Set up:
1. Create a Flutterwave account and get your **secret key** (`FLW_SECRET_KEY`). Use test keys first.
2. In the Flutterwave dashboard set the webhook URL to `https://YOUR-DOMAIN/webhooks/flutterwave` and choose a **secret hash**; put the same value in `FLW_SECRET_HASH`.
3. Set `PUBLIC_URL=https://YOUR-DOMAIN` (the return link), `ENROLMENT_FEE`, `PAYMENT_CURRENCY` (default `UGX`) and `PAYMENT_EMAIL_DOMAIN` (Flutterwave requires an email; mothers rarely have one, so we use `<phone>@that-domain`; use a domain you own).
4. Confirm in your Flutterwave account that UGX card payments and Uganda mobile money are enabled for your business.

How it stays safe:
- **Emergency help is never behind payment.** SOS alerts, the danger-sign check and the hospital finder are free for everyone. Only SMS visit reminders wait until a mother has paid or been waived (a test checks that alerts still fire for an unpaid mother).
- **We never trust the browser or the webhook body.** On return and on every webhook we ask Flutterwave directly (`verify_by_reference`) and check the reference, amount and currency against our own record. A payment is credited once. Unsigned webhooks are rejected; without `FLW_SECRET_HASH` the webhook endpoint refuses everything.
- **Waivers.** Staff can cover anyone's fee: `POST /api/admin/mothers/<id>/waive` (dashboard login). Payments are listed at `GET /api/admin/payments`.
- Without keys in development, a built-in **test mode** simulates the payment page. In production without keys, checkout is refused rather than faked.

Limits you should know about:
- **MTN and Airtel are tested only against fakes of their APIs.** I wrote it from MTN's public documentation and developer-community pages (MTN: `/collection/token/`, `POST /collection/v1_0/requesttopay`, `GET /collection/v1_0/requesttopay/{id}`; Airtel: the endpoints above) and public integration guides. Airtel's published details were less complete than MTN's (for example its callback payload and status values). Run both in their sandboxes and check field names against each operator's current documentation before taking real money.
- **Not tested against Flutterwave.** The integration follows their v3 API (`POST /v3/payments`, `GET /v3/transactions/verify_by_reference`, `verif-hash` webhook header) and is tested only against a fake of it. Run their test mode end to end, and check each endpoint against their current documentation, before taking real money. Flutterwave's published page for Uganda mobile money describes a redirect flow; hosted checkout should cover it, but confirm it for your account.
- Fees, refunds, receipts, tax and money-services rules (Bank of Uganda, data protection) are not handled here. Get advice before charging mothers, and think hard about whether a fee suits the mothers who need this most.

## How it works

- **USSD** is stateless: the gateway sends every answer so far (`1*2*5*1`); the first answer selects English, Luganda, Acholi, Kiswahili or Ateso, then we replay the rest through a small state machine (`src/ussd.js`). Localized strings live in `src/ussdLanguages.js`; current non-English wording is demo draft copy and needs fluent-speaker and clinical review before real use. Staff alerts stay English.
- **Web account sign-in** uses a phone number or optional email address plus password. Sign in with either identifier. A phone number is required to create a maternal care profile; email is an alternate sign-in identifier. Signup confirms phone ownership with a one-time code sent by SMS. Password recovery sends a one-time code by SMS to the phone on the account (no recovery code to keep).
- **Emergency alert** (`src/alerts.js`): saves an alert, SMSes the facility's alert mobile if it has one (they reply `ACK 12`), SMSes the emergency contact, and confirms to the mother. Repeated taps within 5 minutes do not page twice. Facility choice: nearest **24-hour** facility when GPS is available; otherwise her own facility if it is 24-hour, else a 24-hour one in her area.
- **Reminders** (`src/reminders.js`): 3 days before, 1 day before and on the day of the next visit, 08:00 to 19:00 East Africa time, each sent once. Visits follow the 8-contact WHO schedule (weeks 12, 20, 26, 30, 34, 36, 38, 40).
- **Triage** (`src/triage.js`): danger signs → *emergency*, check-up-soon signs → *urgent*, common symptoms → *mild*.

### SMS keywords
`REG DDMMYY CODE [name]` register (CODE or the number from a CLINICS reply) · `CLINICS district` find care · `VISIT` · `CLINIC` · `SYMPTOM 1 9` · `SOS` · `CONTACT 0772123456` / `CONFIRM 123456` emergency contact · `STOP` / `START` · `HELP`. Facilities reply `ACK <alert number>`. Drivers reply `GO <alert number>`, `BUSY` or `AVAILABLE`.

## Before real mothers use it (please read)

- **Clinical review is required.** The danger-sign list, advice wording and visit schedule are reasonable defaults, not clinical guidance. Have a qualified clinician or the national maternal health programme review and sign off `src/triage.js` and `src/schedule.js`.
- **Live SMS is untested.** EgoSMS delivery is tested against a simulated API, not a live account. Verify credentials and delivery to a number you control before enabling SMS workflows for real mothers.
- **No guaranteed ambulance.** An alert tells the facility, the emergency contact and the mother, and asks nearby registered drivers to collect her (see *Emergency transport*), but nothing books a vehicle. Agree a response protocol with each facility.
- **Facilities must respond.** An alert nobody reads is dangerous. Decide who watches the dashboard and phones, and what happens when an alert is not acknowledged (escalation is not built yet).
- **USSD has no GPS.** Alerts from basic phones carry no coordinates, only her registered facility and area.
- **Languages.** The USSD demo starts with English, Luganda, Acholi, Kiswahili and Ateso choices. Non-English copy is draft demo text and must be checked by fluent speakers and a qualified clinician before real mothers rely on it. Staff alerts and records remain in English.
- **Health data is sensitive.** Get legal advice on consent and data protection (in Uganda, the Data Protection and Privacy Act 2019), restrict dashboard access, and keep backups encrypted.
- **Maps.** The Google Maps path was tested only against a stand-in for the Google library (I had no key or network access): check it with your own key. The OpenStreetMap fallback loads Leaflet from a CDN; for heavy use self-host it and use a tile provider. The list and call buttons work without any map.
- **Dashboard login** is one shared password. Per-facility accounts, audit logging and unacknowledged-alert escalation are the next things to add.
- Not built yet: visit attendance tracking, postnatal care, health-worker/volunteer accounts, analytics.

## Layout

```
src/            server, USSD, SMS commands, triage, schedule, alerts, reminders
public/         mother web app (PWA) and facility dashboard
seed/           curated Uganda hospitals and national helplines (read-only reference data)
data/           the SQLite file (created on first run)
scripts/        facility and transport importers
test/           128 tests: npm test
```
