require('dotenv').config({ path: '/var/www/tchipa-api/.env' });
const forwarder = require('./forwarder');
const path = require("path");
const express = require('express');
const cors = require('cors');
const app = express();
const PORT = 3000;
// CORS: the Tchipa iPhone PWA (tchipa-pwa repo, served from GitHub Pages) calls
// this API from the browser, so it needs Access-Control-* headers. The native
// Android APK doesn't care about CORS. Allowlist the PWA origins; '*' would also
// work since no cookies/credentials are used.
app.use(cors({
  origin: [
    'https://tarik9991.github.io',
    'https://tchipa.co.uk',
    'https://www.tchipa.co.uk',
  ],
}));
// /shop/cart carries the whole cart (no line cap since 2026-11-30): larger body limit there only.
app.use('/shop/cart', express.json({ limit: '2mb' }));
app.use('/shop/lens', express.json({ limit: '600kb' }));   // photo search: base64 JPEG <= 300 KB
app.use(express.json());

// /admin/* was open to the whole internet (found 2026-09-28): anyone could
// POST /admin/re-add-order with their own address, then /admin/manual-forward
// to make the forwarder send the VPS wallet's USDT to it. Every admin route now
// needs the ADMIN_TOKEN header; without ADMIN_TOKEN in .env they are all closed.
// The two routes the app itself calls stay open until per-agent accounts exist.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// /admin/agents* checks its own access (Tarik's token OR a manager session): requireAgentAdmin.
const ADMIN_APP_ROUTES = [/^\/admin\/client-cards\b/, /^\/admin\/threeds\//, /^\/admin\/agents\b/];
app.use('/admin', (req, res, next) => {
  if (ADMIN_APP_ROUTES.some(r => r.test(req.originalUrl))) return next();
  const given = String(req.get('x-admin-token') || '');
  const ok = ADMIN_TOKEN.length >= 24 && given.length === ADMIN_TOKEN.length &&
             require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_TOKEN));
  if (!ok) return res.status(401).json({ error: 'admin token requis' });
  next();
});
forwarder.init().catch(console.error);

// ============================================================
// Orders database (SQLite via better-sqlite3)
// ============================================================
const Database = require('better-sqlite3');
const DB_PATH  = path.join(__dirname, 'orders.db');
const db       = new Database(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id           TEXT PRIMARY KEY,
    product_name TEXT NOT NULL DEFAULT 'Commande Tchipa',
    total_usdt   REAL NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    ref              TEXT,
    amount_expected  REAL,
    amount_received  REAL,
    currency         TEXT,
    tx_hash          TEXT,
    polygon_address  TEXT,
    status           TEXT,
    raw_payload      TEXT,
    received_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tx_ref ON transactions(ref);

  -- Bridge between agent-created orders and the client app:
  -- agent creates with phone X → row inserted here →
  -- client app polls /cards/for-phone/:X → fetches issued cards.
  -- Agents never see card details: redeem_link is only ever shared
  -- with the client device whose phone matches.
  CREATE TABLE IF NOT EXISTS agent_orders (
    redeem_id          TEXT PRIMARY KEY,
    phone              TEXT NOT NULL,
    holder_name        TEXT,
    amount_usd         REAL NOT NULL,
    flow               TEXT NOT NULL DEFAULT 'activation', -- 'activation' | 'recharge'
    status             TEXT NOT NULL DEFAULT 'pending',    -- 'pending' | 'paid' | 'completed'
    redeem_link        TEXT,
    delivered_at       TEXT,                               -- set when client app has fetched it
    claim_code         TEXT,                               -- 4-digit code, agent relays it to user out-of-band
    claim_attempts     INTEGER NOT NULL DEFAULT 0,         -- wrong-code attempts; locks at >= 5
    agent_order_token  TEXT UNIQUE,                        -- opaque UUID exposed to agent in place of redeem_id
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_agent_phone  ON agent_orders(phone);
  CREATE INDEX IF NOT EXISTS idx_agent_status ON agent_orders(status);

  -- Client-owned PIN, tied to a verified email. Set ONCE at install time,
  -- before any agent transaction. The PIN is the secret that gates
  -- /cards/claim-with-pin; the email is the trust anchor that an agent
  -- must repeat at order time so a phone-only squat is ineffective.
  CREATE TABLE IF NOT EXISTS user_pins (
    phone           TEXT PRIMARY KEY,        -- normalizePhone()
    pin_hash        TEXT NOT NULL,           -- scrypt(pin, salt)
    pin_salt        TEXT NOT NULL,           -- hex
    email           TEXT,                    -- plain, lowercased; needed to send magic link
    email_hash      TEXT,                    -- sha256(lowercased) — what /paygate/create-vcc matches against
    device_id       TEXT,                    -- first device that completed setup; informational
    verified        INTEGER NOT NULL DEFAULT 0,  -- 1 once the magic link was clicked
    verify_token    TEXT,                    -- one-shot, cleared on verify or expiry
    verify_expires  TEXT,                    -- ISO; rows past expiry can re-setup
    pin_attempts    INTEGER NOT NULL DEFAULT 0,  -- global wrong-pin counter; UI can show lockout
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_user_pin_email ON user_pins(email_hash);
  CREATE INDEX IF NOT EXISTS idx_user_pin_token ON user_pins(verify_token);

  -- Gas loans for the self-custody Tchipa Wallet app (separate product).
  -- A wallet with USDT but no POL can't pay gas; /gas/loan drips a little POL
  -- from the VPS wallet so the app can broadcast, and the app immediately
  -- repays the POL value back in USDT. One row per loan; used for cooldown.
  CREATE TABLE IF NOT EXISTS gas_loans (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    address     TEXT NOT NULL,           -- lowercased recipient wallet
    pol_amount  REAL NOT NULL,
    fee_usdt    REAL NOT NULL,
    tx_hash     TEXT,
    created_at  INTEGER NOT NULL         -- Date.now() ms
  );
  CREATE INDEX IF NOT EXISTS idx_gas_loans_addr ON gas_loans(address, created_at);

  -- Referral / affiliate program (1% of every card a referred user activates).
  -- Phone is the join key here too (same normalizePhone() as everywhere else).
  --   referral_codes  : each phone's own shareable code (1 per phone).
  --   referrals       : who referred whom — set ONCE per referred phone.
  --   referral_earnings: one commission row per completed card (redeem_id is the
  --                      PK so crediting is idempotent — fetchPayGateStatus can
  --                      run many times without double-paying).
  CREATE TABLE IF NOT EXISTS referral_codes (
    phone       TEXT PRIMARY KEY,        -- normalizePhone()
    code        TEXT NOT NULL UNIQUE,    -- 6-char A–Z/2–9, ambiguous chars removed
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS referrals (
    phone           TEXT PRIMARY KEY,    -- the REFERRED user (normalizePhone)
    referrer_phone  TEXT NOT NULL,       -- who invited them
    referrer_code   TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_phone);
  CREATE TABLE IF NOT EXISTS referral_earnings (
    redeem_id       TEXT PRIMARY KEY,    -- 1 commission per card order (idempotent)
    referrer_phone  TEXT NOT NULL,
    referred_phone  TEXT NOT NULL,
    card_amount     REAL NOT NULL,
    commission      REAL NOT NULL,       -- REFERRAL_RATE * card_amount, in USDT
    status          TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'paying' | 'paid'
    payout_id       INTEGER,             -- referral_payouts.id once batched into a payout
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    paid_at         TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_earnings_referrer ON referral_earnings(referrer_phone);

  -- Where a referrer wants their USDT paid. Set/changed ONLY via the PIN-gated
  -- /referral/set-payout-address (theft vector otherwise). Lowercased 0x… Polygon.
  CREATE TABLE IF NOT EXISTS referral_payout_addresses (
    phone       TEXT PRIMARY KEY,
    address     TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- One on-chain payout batch. The forwarder (sole USDT sender) drives the
  -- 'sending' → 'confirmed'/'failed' state machine; see forwarder.js.
  CREATE TABLE IF NOT EXISTS referral_payouts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    referrer_phone  TEXT NOT NULL,
    address         TEXT NOT NULL,
    amount          REAL NOT NULL,
    tx_hash         TEXT,
    status          TEXT NOT NULL DEFAULT 'sending',  -- 'sending' | 'confirmed' | 'failed'
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    confirmed_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_payouts_referrer ON referral_payouts(referrer_phone);
  CREATE INDEX IF NOT EXISTS idx_payouts_status   ON referral_payouts(status);
`);

// Defensive migration: add payout_id if an earlier build created referral_earnings without it.
try {
  const cols = db.prepare("PRAGMA table_info(referral_earnings)").all().map(c => c.name);
  if (cols.length && !cols.includes('payout_id')) {
    db.exec("ALTER TABLE referral_earnings ADD COLUMN payout_id INTEGER");
    console.log('[db] migrated: referral_earnings.payout_id added');
  }
} catch (_) { /* table may not exist yet on a truly fresh DB — created above */ }

// In-place migration for existing DBs created before these columns existed.
// Inline PRAGMA check (no migration tool — see CLAUDE.md conventions).
// Runs BEFORE the agent_order_token index creation, so a pre-existing table
// without the column doesn't blow up at index-create time.
{
  const cols = db.prepare("PRAGMA table_info(agent_orders)").all().map(c => c.name);
  if (!cols.includes('claim_code')) {
    db.exec("ALTER TABLE agent_orders ADD COLUMN claim_code TEXT");
    console.log('[db] migrated: agent_orders.claim_code added');
  }
  if (!cols.includes('claim_attempts')) {
    db.exec("ALTER TABLE agent_orders ADD COLUMN claim_attempts INTEGER NOT NULL DEFAULT 0");
    console.log('[db] migrated: agent_orders.claim_attempts added');
  }
  if (!cols.includes('agent_order_token')) {
    db.exec("ALTER TABLE agent_orders ADD COLUMN agent_order_token TEXT");
    console.log('[db] migrated: agent_orders.agent_order_token added');
  }
  if (!cols.includes('protected_by_pin')) {
    db.exec("ALTER TABLE agent_orders ADD COLUMN protected_by_pin INTEGER NOT NULL DEFAULT 0");
    console.log('[db] migrated: agent_orders.protected_by_pin added');
  }
}
db.exec("CREATE INDEX IF NOT EXISTS idx_agent_token ON agent_orders(agent_order_token)");

// Cryptographically random UUID v4 — used as the agent's opaque order handle
// so the agent's app never sees the underlying redeem_id (which would let
// them call /paygate/check-status directly and bypass the claim-code gate).
const { randomUUID, scryptSync, randomBytes, randomInt, createHash, timingSafeEqual } = require('crypto');

// PIN hashing: scrypt with per-row salt. Stored as hex; verifyPin uses
// timing-safe compare so wrong-PIN response time doesn't leak structure.
const PIN_HASH_BYTES = 32;
function hashPin(pin, saltHex) {
  return scryptSync(String(pin), Buffer.from(saltHex, 'hex'), PIN_HASH_BYTES).toString('hex');
}
function verifyPin(pin, saltHex, expectedHex) {
  const got = Buffer.from(hashPin(pin, saltHex), 'hex');
  const exp = Buffer.from(expectedHex, 'hex');
  if (got.length !== exp.length) return false;
  return timingSafeEqual(got, exp);
}
function normalizeEmail(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  // RFC-lite check — good enough for "is this plausibly an address"
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return null;
  return s;
}
function hashEmail(emailNorm) {
  return createHash('sha256').update(emailNorm).digest('hex');
}

// Magic-link email. Transport priority:
//   1. Gmail SMTP (GMAIL_USER + GMAIL_APP_PASSWORD) — free, reliable
//   2. Brevo HTTP API (BREVO_API_KEY) — fallback if Gmail not configured
//   3. PM2 logs — last resort so the operator can ship the link manually
const APP_BASE_URL    = process.env.APP_BASE_URL || 'https://api.tchipa.co.uk';
const MAIL_FROM_EMAIL = process.env.MAIL_FROM_EMAIL || 'no-reply@tchipa.co.uk';
const MAIL_FROM_NAME  = process.env.MAIL_FROM_NAME  || 'Tchipa';

const MAIL_HTML = (link) =>
  `<p>Bonjour,</p>` +
  `<p>Confirme ton email pour finaliser la création de ton PIN Tchipa :</p>` +
  `<p><a href="${link}">Confirmer mon email</a></p>` +
  `<p>Le lien expire dans 24h. Si tu n'es pas à l'origine de cette demande, ignore ce message.</p>` +
  `<p>— Tchipa</p>`;
const MAIL_SUBJECT = 'Tchipa — confirme ton email';

let _gmailTransporter = null;
function getGmailTransporter() {
  if (_gmailTransporter) return _gmailTransporter;
  const user = process.env.GMAIL_USER;
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''); // Google shows it with spaces; strip
  if (!user || !pass) return null;
  const nodemailer = require('nodemailer');
  _gmailTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
  return _gmailTransporter;
}

async function sendViaGmail(toEmail, link) {
  const tx = getGmailTransporter();
  if (!tx) return null;
  try {
    await tx.sendMail({
      from: `"${MAIL_FROM_NAME}" <${process.env.GMAIL_USER}>`,
      to:   toEmail,
      subject: MAIL_SUBJECT,
      html:    MAIL_HTML(link),
    });
    return { ok: true, transport: 'gmail' };
  } catch (e) {
    console.error('[mailer] Gmail SMTP error:', e.message);
    return { ok: false, transport: 'gmail', error: e.message };
  }
}

async function sendViaBrevo(toEmail, link) {
  const key = process.env.BREVO_API_KEY;
  if (!key) return null;
  try {
    const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'api-key': key,
      },
      body: JSON.stringify({
        sender:  { email: MAIL_FROM_EMAIL, name: MAIL_FROM_NAME },
        to:      [{ email: toEmail }],
        subject: MAIL_SUBJECT,
        htmlContent: MAIL_HTML(link),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      console.error('[mailer] Brevo error', resp.status, txt.slice(0, 200));
      return { ok: false, transport: 'brevo', error: 'mail_send_failed' };
    }
    return { ok: true, transport: 'brevo' };
  } catch (e) {
    console.error('[mailer] Brevo throw', e.message);
    return { ok: false, transport: 'brevo', error: e.message };
  }
}

async function sendMagicLinkEmail(toEmail, token) {
  const link = `${APP_BASE_URL}/auth/verify-email?token=${encodeURIComponent(token)}`;
  const gmail = await sendViaGmail(toEmail, link);
  if (gmail && gmail.ok) return gmail;
  const brevo = await sendViaBrevo(toEmail, link);
  if (brevo && brevo.ok) return brevo;
  // Last resort: log the link so the operator can deliver it out-of-band.
  console.log(`[mailer] no transport succeeded — magic link for ${toEmail}: ${link}`);
  return { ok: true, transport: 'log', link };
}

// Normalize a phone for stable lookup. Used by both write (agent) and read
// (client) paths, so every format a person may type must land on ONE key:
// clients and agents wrote 0555…, 555…, 213555…, 00213555… and +213555… for
// the same Algerian mobile (seen in prod 2026-10-03), and an agent credit was
// refused whenever the two sides didn't type it the same way.
// - '+' or '00' prefix → international: '+' + digits ('+213 0555…' drops the 0)
// - Algerian mobile without country code (0[5-7]XXXXXXXX, [5-7]XXXXXXXX,
//   213[5-7]XXXXXXXX) → '+213…'
// - anything else without a prefix stays digits-only, as before (we can't
//   guess the country of a foreign number written locally).
// Idempotent: normalizePhone(normalizePhone(x)) === normalizePhone(x).
function normalizePhone(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let digits = s.replace(/\D/g, '');
  let intl = s.startsWith('+');
  if (!intl && digits.startsWith('00')) { digits = digits.slice(2); intl = true; }
  if (digits.length < 6) return null;
  if (intl) {
    if (/^2130[5-7]\d{8}$/.test(digits)) digits = '213' + digits.slice(4);
    return '+' + digits;
  }
  if (/^0[5-7]\d{8}$/.test(digits))     return '+213' + digits.slice(1);
  if (/^[5-7]\d{8}$/.test(digits))      return '+213' + digits;
  if (/^213[5-7]\d{8}$/.test(digits))   return '+' + digits;
  return digits;
}
console.log('[db] Orders DB ready at', DB_PATH);

// ============================================================
// Referral / affiliate program — 1% of every referred activation
// ============================================================
const REFERRAL_RATE = 0.01; // 1% of the card amount, credited to the referrer
// No I/O/O/1/0 to keep codes unambiguous when spoken/typed.
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genReferralCode() {
  let c = '';
  for (let i = 0; i < 6; i++) c += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  return c;
}

// Idempotent per phone: returns the existing code or mints a new unique one.
function getOrCreateReferralCode(phone) {
  const existing = db.prepare('SELECT code FROM referral_codes WHERE phone = ?').get(phone);
  if (existing) return existing.code;
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = genReferralCode();
    try {
      db.prepare('INSERT INTO referral_codes (phone, code) VALUES (?, ?)').run(phone, code);
      return code;
    } catch (e) {
      // UNIQUE collision on code OR a concurrent insert on phone — re-check phone.
      const now = db.prepare('SELECT code FROM referral_codes WHERE phone = ?').get(phone);
      if (now) return now.code;
      // else: code collided, loop and try another code
    }
  }
  throw new Error('could not allocate referral code');
}

// Credit the referrer 1% when a referred user's card is actually issued.
// Called from fetchPayGateStatus on completion. INSERT OR IGNORE keyed on
// redeem_id means repeated status polls never double-credit.
function creditReferral(redeemId, referredPhone, cardAmount) {
  if (!referredPhone) return;
  const ref = db.prepare('SELECT referrer_phone, referrer_code FROM referrals WHERE phone = ?').get(referredPhone);
  if (!ref) return; // this user wasn't referred by anyone
  const amt = parseFloat(cardAmount) || 0;
  if (amt <= 0) return;
  const commission = parseFloat((amt * REFERRAL_RATE).toFixed(6));
  const info = db.prepare(`
    INSERT OR IGNORE INTO referral_earnings
      (redeem_id, referrer_phone, referred_phone, card_amount, commission, status)
    VALUES (?, ?, ?, ?, ?, 'pending')
  `).run(redeemId, ref.referrer_phone, referredPhone, amt, commission);
  if (info.changes > 0) {
    console.log('[referral] +' + commission + ' USDT to ' + ref.referrer_phone +
      ' (referred ' + referredPhone + ' activated $' + amt + ')');
  }
}


// ============================================================
// /auth/* — client PIN setup + email magic-link verification
// ============================================================
// Threat model fixed here: an agent who knows the redeem_id (or the 4-digit
// claim_code, since the agent reads it on their screen) can steal the card
// before the client. The new flow moves the secret to the client: a PIN set
// at install time, bound to a verified email, and the agent must repeat the
// client's email at order time. Email is the trust anchor — squatting a
// phone with a stranger's email then breaks at /paygate/create-vcc's
// email-match check.

const PIN_RE = /^\d{4,6}$/; // 4–6 digits is enough for a memorable secret
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h

// POST /auth/setup-pin { phone, email, pin, device_id? }
// First-time setup OR re-setup of an unverified/expired row. If a verified
// row already exists for this phone, we refuse — the user must use
// /auth/change-pin (which requires the old PIN) or contact support to reset.
app.post('/auth/setup-pin', async (req, res) => {
  const { phone, email, pin, device_id } = req.body || {};
  const normPhone = normalizePhone(phone);
  const normEmail = normalizeEmail(email);
  if (!normPhone) return res.status(400).json({ error: 'Téléphone invalide' });
  if (!normEmail) return res.status(400).json({ error: 'Email invalide' });
  if (!pin || !PIN_RE.test(String(pin))) {
    return res.status(400).json({ error: 'PIN invalide (4 à 6 chiffres)' });
  }

  const existing = db.prepare('SELECT verified, verify_expires FROM user_pins WHERE phone = ?').get(normPhone);
  const stillPendingValid = existing && !existing.verified
    && existing.verify_expires && new Date(existing.verify_expires).getTime() > Date.now();
  if (existing && existing.verified) {
    return res.status(409).json({ error: 'PIN_ALREADY_SET', message: 'PIN déjà configuré pour ce numéro.' });
  }

  const salt    = randomBytes(16).toString('hex');
  const pinHash = hashPin(String(pin), salt);
  const emailHash = hashEmail(normEmail);
  const token = randomUUID();
  const expires = new Date(Date.now() + VERIFY_TOKEN_TTL_MS).toISOString();

  if (existing) {
    db.prepare(`
      UPDATE user_pins
         SET pin_hash=?, pin_salt=?, email=?, email_hash=?, device_id=?,
             verified=0, verify_token=?, verify_expires=?,
             pin_attempts=0, updated_at=datetime('now')
       WHERE phone=?
    `).run(pinHash, salt, normEmail, emailHash, device_id || null, token, expires, normPhone);
  } else {
    db.prepare(`
      INSERT INTO user_pins
        (phone, pin_hash, pin_salt, email, email_hash, device_id,
         verified, verify_token, verify_expires)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(normPhone, pinHash, salt, normEmail, emailHash, device_id || null, token, expires);
  }

  const mail = await sendMagicLinkEmail(normEmail, token);
  console.log(`[/auth/setup-pin] phone=${normPhone} email=${normEmail} mail=${mail.transport} ok=${mail.ok}${stillPendingValid ? ' (re-setup before expiry)' : ''}`);
  // On success we never echo the token in the response — only the email
  // inbox controller can prove they hold the address.
  return res.json({ ok: true, pendingVerification: true, mailTransport: mail.transport });
});

// GET /auth/verify-email?token=...
// Magic link landing. Marks the row verified and shows a simple HTML page.
app.get('/auth/verify-email', (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).send('Token manquant');
  const row = db.prepare(
    'SELECT phone, verify_expires FROM user_pins WHERE verify_token = ?'
  ).get(String(token));
  if (!row) {
    return res.status(404).send('<h1>Lien invalide</h1><p>Ce lien a déjà été utilisé ou n\'existe pas.</p>');
  }
  if (row.verify_expires && new Date(row.verify_expires).getTime() < Date.now()) {
    return res.status(410).send('<h1>Lien expiré</h1><p>Recommence le setup PIN depuis l\'app Tchipa.</p>');
  }
  db.prepare(`
    UPDATE user_pins
       SET verified=1, verify_token=NULL, verify_expires=NULL, updated_at=datetime('now')
     WHERE phone=?
  `).run(row.phone);
  console.log(`[/auth/verify-email] verified phone=${row.phone}`);
  return res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Tchipa — Email vérifié</title>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#0a0e1a;color:#fff;text-align:center;padding:60px 24px}
    .ok{color:#22D3A1;font-size:64px}h1{margin:16px 0 8px}p{color:#9ca3af}</style></head>
    <body><div class="ok">✓</div><h1>Email vérifié</h1><p>Retourne dans l'app Tchipa pour continuer.</p></body></html>`);
});

// GET /auth/pin-status?phone=+213...
// Used by the client app to poll whether the email has been verified yet.
app.get('/auth/pin-status', (req, res) => {
  const normPhone = normalizePhone(req.query.phone);
  if (!normPhone) return res.status(400).json({ error: 'Téléphone invalide' });
  const row = db.prepare(
    'SELECT verified, email FROM user_pins WHERE phone = ?'
  ).get(normPhone);
  if (!row) return res.json({ exists: false, verified: false });
  return res.json({ exists: true, verified: !!row.verified, email: row.email });
});

// POST /auth/change-pin { phone, old_pin, new_pin }
app.post('/auth/change-pin', (req, res) => {
  const { phone, old_pin, new_pin } = req.body || {};
  const normPhone = normalizePhone(phone);
  if (!normPhone) return res.status(400).json({ error: 'Téléphone invalide' });
  if (!new_pin || !PIN_RE.test(String(new_pin))) {
    return res.status(400).json({ error: 'Nouveau PIN invalide (4 à 6 chiffres)' });
  }
  const row = db.prepare(
    'SELECT pin_hash, pin_salt, verified FROM user_pins WHERE phone = ?'
  ).get(normPhone);
  if (!row || !row.verified) return res.status(404).json({ error: 'PIN_NOT_SET' });
  if (!verifyPin(String(old_pin || ''), row.pin_salt, row.pin_hash)) {
    return res.status(403).json({ error: 'Ancien PIN incorrect' });
  }
  const salt = randomBytes(16).toString('hex');
  const pinHash = hashPin(String(new_pin), salt);
  db.prepare(`
    UPDATE user_pins SET pin_hash=?, pin_salt=?, pin_attempts=0, updated_at=datetime('now')
     WHERE phone=?
  `).run(pinHash, salt, normPhone);
  return res.json({ ok: true });
});


// ---------------------------------------------------------------------------
// PayGate.to integration
// ---------------------------------------------------------------------------

const PAYGATE_ADDRESS    = '0xF1d2574F796d59Fb1289A5E32950F0FbF1227f9F';
const PAYGATE_WALLET_URL = 'https://api.paygate.to/control/wallet.php';

// ── Gas-loan tunables (Tchipa Wallet app) ──────────────────────────────────
const GAS_LOAN_POL      = 0.1;   // POL dripped per loan from the VPS wallet
const GAS_FEE_USDT      = 0.40;  // flat USDT the app repays to the VPS wallet
const GAS_THRESHOLD_POL = 0.02;  // a wallet under this POL "needs" a loan
const GAS_LOAN_COOLDOWN_MS = 5 * 60 * 1000; // one loan per address / 5 min
const { isAddress } = require('ethers');

app.post('/paygate/create-wallet', async (req, res) => {
  const { callback, orderId } = req.body || {};

  let callbackUrl = callback;
  if (!callbackUrl && orderId) {
    callbackUrl = `https://api.tchipa.com/paygate/callback?order_id=${encodeURIComponent(orderId)}`;
  }
  if (!callbackUrl) {
    return res.status(400).json({ error: 'Missing required field: callback (or orderId to auto-generate one)' });
  }

  try { new URL(callbackUrl); } catch {
    return res.status(400).json({ error: 'Invalid callback URL format' });
  }

  const params = new URLSearchParams({
    address:  PAYGATE_ADDRESS,
    callback: callbackUrl,
  });

  const url = `${PAYGATE_WALLET_URL}?${params}`;
  console.log('[/paygate/create-wallet] calling:', url);

  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const body = await resp.json();

    if (!resp.ok) {
      console.error('[/paygate/create-wallet] PayGate error:', resp.status, body);
      return res.status(502).json({ error: 'PayGate.to returned an error', status: resp.status, details: body });
    }

    console.log('[/paygate/create-wallet] success, polygon_address_in:', body.polygon_address_in);
    return res.json({
      address_in:         body.address_in,
      polygon_address_in: body.polygon_address_in,
      callback_url:       body.callback_url,
      ipn_token:          body.ipn_token,
    });
  } catch (err) {
    console.error('[/paygate/create-wallet] fetch error:', err.message);
    return res.status(502).json({ error: 'Failed to reach PayGate.to: ' + err.message });
  }
});


// ============================================================
// GET /orders/:id  — fetch order details for AgentScreen
// ============================================================
app.get('/orders/:id', (req, res) => {
  const { id } = req.params;
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!row) {
    return res.status(404).json({ error: 'Commande introuvable', orderId: id });
  }
  return res.json({
    orderId:     row.id,
    productName: row.product_name,
    totalUsdt:   row.total_usdt,
    status:      row.status,
    createdAt:   row.created_at,
  });
});

// ============================================================
// POST /orders  — create or update an order (called by the app at checkout)
// ============================================================
app.post('/orders', (req, res) => {
  const { orderId, productName, totalUsdt, status } = req.body || {};
  if (!orderId || totalUsdt == null) {
    return res.status(400).json({ error: 'Champs requis: orderId, totalUsdt' });
  }
  db.prepare(`
    INSERT INTO orders (id, product_name, total_usdt, status)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      product_name = excluded.product_name,
      total_usdt   = excluded.total_usdt,
      status       = excluded.status
  `).run(
    orderId,
    productName || 'Commande Tchipa',
    parseFloat(totalUsdt),
    status || 'pending'
  );
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  return res.status(201).json({
    orderId:     row.id,
    productName: row.product_name,
    totalUsdt:   row.total_usdt,
    status:      row.status,
    createdAt:   row.created_at,
  });
});


// ============================================================
// POST /paygate/generate-vcc
// Body: { amount, orderId?, vccRef? }
// Creates a PayGate wallet for VCC generation and returns
// the deposit address + a ready-to-use checkout URL.
// ============================================================
app.post('/paygate/generate-vcc', async (req, res) => {
  const { amount, orderId, vccRef } = req.body || {};

  const amountUsdt = parseFloat(amount);
  if (!amount || isNaN(amountUsdt) || amountUsdt <= 0) {
    return res.status(400).json({ error: 'Champ requis: amount (USDT > 0)' });
  }

  const amountStr   = amountUsdt.toFixed(2);
  const ref         = vccRef || orderId || `vcc-${Date.now()}`;
  const callbackUrl = `https://api.tchipa.com/paygate/vcc-callback?ref=${encodeURIComponent(ref)}&amount=${amountStr}`;

  const params = new URLSearchParams({
    address:  PAYGATE_ADDRESS,
    callback: callbackUrl,
  });

  console.log(`[/paygate/generate-vcc] amount=${amountStr} ref=${ref}`);

  try {
    const resp = await fetch(
      `${PAYGATE_WALLET_URL}?${params}`,
      { signal: AbortSignal.timeout(30_000) }
    );
    const body = await resp.json();

    if (!resp.ok) {
      console.error('[/paygate/generate-vcc] PayGate error:', resp.status, body);
      return res.status(502).json({ error: 'PayGate.to error', details: body });
    }

    const polygonAddress = body.polygon_address_in;
    const ipnToken       = decodeURIComponent(body.ipn_token  || '');
    const addressIn      = decodeURIComponent(body.address_in || '');

    // Hosted checkout page — open in WebView or browser
    const checkoutUrl = `https://paygate.to/checkout?${new URLSearchParams({
      address:  polygonAddress,
      amount:   amountStr,
      currency: 'USDT_POLYGON',
      ref,
    })}`;

    console.log(`[/paygate/generate-vcc] ok polygon=${polygonAddress}`);

    return res.json({
      ref,
      amountUsdt:    amountUsdt,
      walletAddress: polygonAddress,
      addressIn,
      checkoutUrl,
      callbackUrl:   body.callback_url || callbackUrl,
      ipnToken,
    });

  } catch (err) {
    console.error('[/paygate/generate-vcc] fetch error:', err.message);
    return res.status(502).json({ error: 'Failed to reach PayGate.to: ' + err.message });
  }
});


// ============================================================
// POST /paygate/vcc-callback
// Called by PayGate.to when a USDT payment is confirmed.
// Query params: ?ref=<orderId>&amount=<expected>
// Body: PayGate IPN payload (JSON or form-encoded)
// ============================================================
app.post('/paygate/vcc-callback', express.urlencoded({ extended: true }), (req, res) => {
  // PayGate sends either JSON or form-encoded — merge both
  const payload = Object.assign({}, req.query, req.body);

  const ref             = payload.ref             || payload.order_id  || null;
  const amountExpected  = parseFloat(payload.amount)                   || null;
  const amountReceived  = parseFloat(payload.amount_paid ?? payload.amount_received ?? payload.value) || null;
  const currency        = payload.currency        || payload.coin      || 'USDT_POLYGON';
  const txHash          = payload.hash            || payload.tx_hash   || payload.txid || null;
  const polygonAddress  = payload.address_in      || payload.polygon_address_in       || null;
  const status          = payload.status          || 'confirmed';
  const rawPayload      = JSON.stringify(payload);

  console.log(`[/paygate/vcc-callback] ref=${ref} amount_received=${amountReceived} status=${status} tx=${txHash}`);

  // Log the transaction
  const insertTx = db.prepare(`
    INSERT INTO transactions
      (ref, amount_expected, amount_received, currency, tx_hash, polygon_address, status, raw_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  try {
    const info = insertTx.run(ref, amountExpected, amountReceived, currency, txHash, polygonAddress, status, rawPayload);
    console.log(`[/paygate/vcc-callback] logged tx id=${info.lastInsertRowid}`);
  } catch (dbErr) {
    console.error('[/paygate/vcc-callback] DB insert error:', dbErr.message);
  }

  // Update matching order status to 'paid'
  if (ref) {
    const order = db.prepare('SELECT id FROM orders WHERE id = ?').get(ref);
    if (order) {
      db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(ref);
      console.log(`[/paygate/vcc-callback] order ${ref} marked as paid`);
    }
  }

  // PayGate expects a 200 with plain text "OK"
  res.status(200).send('OK');
});

// GET /paygate/vcc-callback/transactions — list recent transactions (debug)
app.get('/paygate/vcc-callback/transactions', (req, res) => {
  const rows = db.prepare(
    'SELECT id, ref, amount_expected, amount_received, currency, tx_hash, status, received_at FROM transactions ORDER BY id DESC LIMIT 50'
  ).all();
  res.json({ count: rows.length, transactions: rows });
});



// ---------------------------------------------------------------------------
// PayGate.to VCC (Virtual Credit Card) — Crypto Cards API
// Docs: https://github.com/paygate-to/anonymous-virtual-credit-card
// ---------------------------------------------------------------------------

const PAYGATE_VCC_WALLET = 'https://api.paygate.to/crypto/cards/wallet.php';
const PAYGATE_VCC_STATUS = 'https://api.paygate.to/crypto/cards/status.php';
const TCHIPA_MARGIN = 0.10; // 10% majoration sur le prix PayGate

// PayGate answers some failures as PLAIN TEXT with HTTP 200 instead of JSON
// ("Out of stock!", "Invalid amount!", "Invalid or expired redeem_id"). Feeding
// that to resp.json() is what produced the useless
//   Unexpected token 'O', "Out of stock!" is not valid JSON
// that agents stared at for the whole July-2026 issuer outage — the app looked
// broken when the upstream was simply out of cards. Parse defensively.
const PAYGATE_TEXT_ERRORS = [
  { match: 'out of stock', code: 'CARDS_OUT_OF_STOCK', status: 503,
    message: "Cartes indisponibles chez le fournisseur. N'encaisse aucun paiement — passe en émission manuelle." },
  { match: 'invalid amount', code: 'AMOUNT_OUT_OF_RANGE', status: 400,
    message: 'Montant hors limites du fournisseur (Mastercard 5–499 USD, Visa/PayPal 5–1000 USD).' },
  { match: 'unsupported provider', code: 'UNSUPPORTED_PROVIDER', status: 400,
    message: 'Type de carte non supporté par le fournisseur.' },
  { match: 'invalid or expired', code: 'REDEEM_ID_EXPIRED', status: 410,
    message: 'Commande expirée chez le fournisseur — elle ne peut plus être payée.' },
];

class PayGateError extends Error {
  constructor({ code, status, message, raw }) {
    super(message);
    this.name = 'PayGateError';
    this.code = code; this.status = status; this.raw = raw;
  }
}

async function paygateFetchJson(url, timeoutMs = 30_000) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = (await resp.text()).trim();
  try {
    return JSON.parse(text);
  } catch (_) {
    const low   = text.toLowerCase();
    const known = PAYGATE_TEXT_ERRORS.find(e => low.includes(e.match));
    if (known) throw new PayGateError({ ...known, raw: text.slice(0, 200) });
    throw new PayGateError({
      code: 'PAYGATE_BAD_RESPONSE', status: 502,
      message: 'Réponse inattendue du fournisseur de cartes.',
      raw: text.slice(0, 200),
    });
  }
}

// Uniform body so the app can branch on `error` (code) and show `message`
// (already French, already agent-facing).
function sendPayGateError(res, err, fallbackPrefix) {
  if (err instanceof PayGateError) {
    return res.status(err.status).json({ error: err.code, message: err.message, detail: err.raw });
  }
  return res.status(502).json({ error: fallbackPrefix + err.message });
}

// POST /paygate/create-vcc
// Body: { amount, cardType?, holderName?, phone?, paypalEmail?, flow? }
// cardType: 'mastercard' (5-499 USD) | 'visa' (5-1000 USD) | 'paypal' (5-1000 USD)
// flow (only with phone): 'activation' (default) | 'recharge'
app.post('/paygate/create-vcc', async (req, res) => {
  const { amount, cardType = 'mastercard', holderName, phone, paypalEmail, fromAddress, flow, source, clientEmail } = req.body || {};
  const parsed = parseFloat(amount);
  if (!parsed || isNaN(parsed) || parsed < 5) {
    return res.status(400).json({ error: 'amount doit etre >= 5 USD' });
  }

  // Agent flow: gate creation on the client having a verified PIN+email
  // that matches what the agent typed. We fail BEFORE hitting PayGate so
  // a bad email doesn't burn an order / a USDT round-trip.
  const normPhonePre = normalizePhone(phone);
  let pinRow = null;
  if (normPhonePre && source === 'agent') {
    const inputEmail = normalizeEmail(clientEmail);
    if (!inputEmail) {
      return res.status(400).json({ error: 'CLIENT_EMAIL_REQUIRED', message: 'Email du client requis (le client doit l\'avoir configuré dans son app).' });
    }
    pinRow = db.prepare(
      'SELECT email_hash, verified FROM user_pins WHERE phone = ?'
    ).get(normPhonePre);
    if (!pinRow) {
      return res.status(400).json({ error: 'CLIENT_NO_PIN', message: 'Le client doit installer Tchipa et configurer son PIN avant que tu crées la commande.' });
    }
    if (!pinRow.verified) {
      return res.status(400).json({ error: 'CLIENT_EMAIL_NOT_VERIFIED', message: 'Le client n\'a pas encore confirmé son email. Demande-lui de cliquer le lien reçu.' });
    }
    if (pinRow.email_hash !== hashEmail(inputEmail)) {
      return res.status(400).json({ error: 'PHONE_EMAIL_MISMATCH', message: 'Ce numéro est lié à un autre email. Vérifie l\'email auprès du client.' });
    }
  }
  // Validation optionnelle de fromAddress (adresse Ethereum)
  let fromAddr = null;
  if (fromAddress) {
    const fa = String(fromAddress).trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(fa)) {
      return res.status(400).json({ error: 'fromAddress invalide (attendu: 0x + 40 hex)' });
    }
    fromAddr = fa.toLowerCase();
  }
  const provider = String(cardType).toLowerCase();
  let url = PAYGATE_VCC_WALLET + '?provider=' + provider + '&amount=' + parsed.toFixed(2);
  if (provider === 'paypal') {
    if (!paypalEmail) return res.status(400).json({ error: 'paypalEmail requis pour PayPal' });
    url += '&paypal_email=' + encodeURIComponent(paypalEmail);
  }
  console.log('[/paygate/create-vcc]', url, fromAddr ? ('from=' + fromAddr) : '(no fromAddress)');
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const data = await resp.json();
    if (!data.address_in || !data.redeem_id) {
      throw new Error(data.error || 'PayGate VCC API error (status ' + resp.status + ')');
    }
    console.log('[/paygate/create-vcc] ok, redeem_id:', data.redeem_id);
    const paygateAmount = parseFloat(data.amount || parsed);
    const baseClient    = parseFloat((paygateAmount * (1 + TCHIPA_MARGIN)).toFixed(2));
    const { clientAmount, suffix } = forwarder.buildUniqueClientAmount(baseClient);
    forwarder.addOrder(data.redeem_id, clientAmount, paygateAmount, data.address_in, fromAddr);
    console.log('[/paygate/create-vcc] paygate=' + paygateAmount + ' client=' + clientAmount.toFixed(6) + ' USDT (base=' + baseClient + ', suffix=' + suffix + ')');

    // Bridge row in agent_orders is only useful when an agent creates a card
    // FOR someone else — the client app then discovers it via /cards/for-phone.
    // For self-serve (user paying for their own card), the redeem_id is held
    // privately by the creator's device, so no bridge row is needed; writing
    // one would actually leak the redeem_id to anyone who knows the user's
    // phone (they could pull it from /cards/for-phone and bypass the code
    // challenge via /paygate/check-status).
    //
    // source: 'self' → skip insert. 'agent' or missing (legacy clients) → insert.
    // source='agent' with a verified PIN row (pinRow != null) → protected_by_pin path,
    // no claim_code generated (the client's own PIN is the secret).
    // source missing (legacy app build) → fall back to claim_code flow so we
    // don't brick older clients that don't know about PINs yet.
    const normPhone = normalizePhone(phone);
    const isAgentBridge = !!normPhone && source !== 'self';
    let claimCode = null;
    let agentOrderToken = null;
    let protectedByPin = 0;
    if (isAgentBridge) {
      agentOrderToken = randomUUID();
      if (source === 'agent' && pinRow) {
        protectedByPin = 1; // PIN gate, no per-order code
      } else {
        claimCode = String(Math.floor(1000 + Math.random() * 9000));
      }
      try {
        db.prepare(`
          INSERT INTO agent_orders
            (redeem_id, phone, holder_name, amount_usd, flow, status, claim_code, agent_order_token, protected_by_pin)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(data.redeem_id, normPhone, holderName || null,
               parseFloat(String(data.card_value || parsed)),
               flow === 'recharge' ? 'recharge' : 'activation',
               claimCode, agentOrderToken, protectedByPin);
        console.log('[/paygate/create-vcc] agent_order recorded for phone=' + normPhone +
          (protectedByPin ? ' (pin-gated)' : ' (code-gated, legacy)'));
      } catch (e) {
        console.error('[/paygate/create-vcc] agent_orders insert error:', e.message);
      }
    }

    // For agent flow we deliberately omit redeem_id from the response — the
    // agent only needs agentOrderToken to track status, and not knowing the
    // redeem_id prevents them from calling /paygate/check-status directly
    // (which would bypass the claim-code gate).
    return res.json({
      redeemId:         isAgentBridge ? null : data.redeem_id,
      agentOrderToken,  // null for self-serve
      cryptoAddress:    forwarder.getAddress(),
      amountUsdt:       clientAmount.toFixed(6),
      qrCode:           null,
      cardValue:        parseFloat(String(data.card_value || parsed)),
      cardCurrency:     data.card_currency || 'USD',
      cardType:         provider,
      holderName:       holderName || null,
      claimCode,
    });
  } catch (err) {
    console.error('[/paygate/create-vcc] error:', err.message);
    return sendPayGateError(res, err, 'Erreur PayGate VCC: ');
  }
});

// ---------------------------------------------------------------------------
// MANUAL ISSUANCE — provider-independent path
//
// Written after the July-2026 Swype/PayGate outage killed automated issuance
// for three weeks. The lesson: Tchipa must never again be unable to sell
// because one upstream API is down.
//
// Here the agent buys a card by hand on ANY provider dashboard (FlexCard,
// Kripicard, whatever is alive today) and pastes it in. The client sees the
// exact same flow as before — same phone join key, same PIN gate, same
// WebView — so nothing changes on their side.
//
// Storage rule: prefer a one-time LINK (card_link). Only store PAN/CVV when
// the provider gives no link, and then encrypted + purged on delivery, so we
// keep card data out of the database wherever possible.
// ---------------------------------------------------------------------------

// AES-256-GCM at rest for the rare case where we must hold PAN/CVV.
// Key comes from the same .env as the wallet key; without it, manual issuance
// refuses PAN input entirely and only accepts links.
const { createCipheriv, createDecipheriv } = require('crypto');

const CARD_ENC_KEY = process.env.CARD_ENC_KEY
  ? createHash('sha256').update(process.env.CARD_ENC_KEY).digest()
  : null;

function encryptCardBlob(plain) {
  if (!CARD_ENC_KEY) throw new Error('CARD_ENC_KEY absent: saisie PAN refusee');
  const iv  = randomBytes(12);
  const c   = createCipheriv('aes-256-gcm', CARD_ENC_KEY, iv);
  const enc = Buffer.concat([c.update(JSON.stringify(plain), 'utf8'), c.final()]);
  return [iv.toString('hex'), c.getAuthTag().toString('hex'), enc.toString('hex')].join(':');
}

function decryptCardBlob(blob) {
  if (!CARD_ENC_KEY) throw new Error('CARD_ENC_KEY absent');
  const [ivHex, tagHex, dataHex] = String(blob).split(':');
  const d = createDecipheriv('aes-256-gcm', CARD_ENC_KEY, Buffer.from(ivHex, 'hex'));
  d.setAuthTag(Buffer.from(tagHex, 'hex'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(dataHex, 'hex')), d.final()]).toString('utf8'));
}

// Extra columns on agent_orders for the manual path (idempotent migration).
try {
  const cols = db.prepare(`PRAGMA table_info(agent_orders)`).all().map(c => c.name);
  const add = (name, decl) => {
    if (!cols.includes(name)) {
      db.exec(`ALTER TABLE agent_orders ADD COLUMN ${name} ${decl}`);
      console.log('[migration] agent_orders.' + name + ' added');
    }
  };
  add('provider',         `TEXT`); // 'paygate' | 'flexcard' | 'manual:<name>'
  add('card_blob',        `TEXT`); // AES-GCM PAN/CVV/exp, purged on delivery
  add('issued_by',        `TEXT`); // free-text agent marker, for audit
  // The card's id ON THE PROVIDER's side. Without it the agent cannot find
  // which upstream card to top up once they have more than a few clients —
  // and top-ups are where the margin is (issuance fee is paid once, recharges
  // only cost the deposit %), so this field is what makes the business work.
  add('provider_card_id', `TEXT`);
} catch (e) {
  console.error('[migration] agent_orders:', e.message);
}

// Recharges are bookkeeping events: the card itself never changes, the client
// already holds it. We record them separately from the issuance amount so that
// "how much has this client actually put through" stays answerable.
db.exec(`
  CREATE TABLE IF NOT EXISTS manual_recharges (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    redeem_id   TEXT NOT NULL,
    amount_usd  REAL NOT NULL,
    issued_by   TEXT,
    note        TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_recharge_redeem ON manual_recharges(redeem_id);
`);

// 3DS relay: the OTP lands on the ACCOUNT OWNER's side (agent), never on the
// client's phone — that is inherent to reselling. Each request is bound to one
// card so an agent handling several clients at once knows which code goes
// where. TTL is deliberately short: an OTP that arrives late is worse than
// none, because the checkout page has already expired.
db.exec(`
  CREATE TABLE IF NOT EXISTS threeds_requests (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    redeem_id     TEXT NOT NULL,       -- agent_orders.redeem_id (which card)
    phone         TEXT NOT NULL,       -- normalizePhone(), who asked
    merchant      TEXT,                -- 'AliExpress', 'Temu'… client-supplied
    status        TEXT NOT NULL DEFAULT 'pending', -- pending|answered|expired|cancelled
    code          TEXT,                -- the OTP, written by the agent
    requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
    answered_at   TEXT,
    expires_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_3ds_status ON threeds_requests(status);
  CREATE INDEX IF NOT EXISTS idx_3ds_phone  ON threeds_requests(phone);
`);

const THREEDS_TTL_SEC = 300; // 5 min — matches typical OTP validity

function expireStale3ds() {
  const info = db.prepare(`
    UPDATE threeds_requests SET status = 'expired'
     WHERE status = 'pending' AND expires_at < datetime('now')
  `).run();
  return info.changes;
}

// POST /cards/manual-issue  (agent)
// Body: { phone, amountUsd, flow?, provider?, cardLink?, pan?, cvv?, exp?, holderName?, issuedBy? }
// Mirrors the agent branch of /paygate/create-vcc: same agent_orders row shape,
// same PIN/claim-code gating, so /cards/for-phone and the claim endpoints work
// unchanged. Difference: status goes straight to 'completed' — the agent has
// the card in hand, there is no upstream payment to wait for.
app.post('/cards/manual-issue', (req, res) => {
  const { phone, amountUsd, flow, provider, cardLink, pan, cvv, exp,
          holderName, issuedBy, providerCardId } = req.body || {};

  const normPhone = normalizePhone(phone);
  if (!normPhone) return res.status(400).json({ error: 'phone requis' });

  const amount = parseFloat(amountUsd);
  if (!amount || isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'amountUsd doit etre > 0' });
  }

  const link = cardLink ? String(cardLink).trim() : null;
  if (link && !/^https:\/\//i.test(link)) {
    return res.status(400).json({ error: 'cardLink doit etre une URL https' });
  }
  const hasPan = !!(pan && cvv && exp);
  if (!link && !hasPan) {
    return res.status(400).json({
      error: 'CARD_PAYLOAD_REQUIRED',
      message: 'Fournis soit cardLink (préférable), soit pan + cvv + exp.',
    });
  }

  // Same gate as the automated path: a client with a verified PIN gets the
  // PIN lock; otherwise fall back to a 4-digit claim code the agent relays.
  const pinRow = db.prepare(
    'SELECT verified FROM user_pins WHERE phone = ?'
  ).get(normPhone);
  const protectedByPin = pinRow && pinRow.verified ? 1 : 0;
  const claimCode = protectedByPin ? null : String(Math.floor(1000 + Math.random() * 9000));

  let cardBlob = null;
  if (!link) {
    try {
      cardBlob = encryptCardBlob({ pan: String(pan), cvv: String(cvv), exp: String(exp) });
    } catch (e) {
      return res.status(503).json({
        error: 'CARD_ENC_UNAVAILABLE',
        message: 'Stockage chiffré indisponible — utilise cardLink, ou configure CARD_ENC_KEY.',
      });
    }
  }

  const redeemId = 'man_' + randomUUID().replace(/-/g, '').slice(0, 22);
  const token    = randomUUID();

  try {
    db.prepare(`
      INSERT INTO agent_orders
        (redeem_id, phone, holder_name, amount_usd, flow, status, redeem_link,
         claim_code, agent_order_token, protected_by_pin, provider, card_blob,
         issued_by, provider_card_id)
      VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(redeemId, normPhone, holderName || null, amount,
           flow === 'recharge' ? 'recharge' : 'activation',
           link, claimCode, token, protectedByPin,
           provider ? String(provider).slice(0, 40) : 'manual',
           cardBlob, issuedBy ? String(issuedBy).slice(0, 60) : null,
           providerCardId ? String(providerCardId).slice(0, 80) : null);
  } catch (e) {
    console.error('[/cards/manual-issue] insert error:', e.message);
    return res.status(500).json({ error: 'Enregistrement impossible: ' + e.message });
  }

  console.log('[/cards/manual-issue] ' + redeemId + ' phone=' + normPhone +
    ' $' + amount + ' provider=' + (provider || 'manual') +
    (link ? ' (link)' : ' (pan, encrypted)') +
    (protectedByPin ? ' pin-gated' : ' code-gated'));

  // The automated path credits the referrer when PayGate flips the order to
  // completed. Manual issuance jumps straight to completed, so it has to do it
  // here or referrers silently stop earning.
  try { creditReferral(redeemId, normPhone, amount); }
  catch (e) { console.error('[manual-issue] referral:', e.message); }

  // redeem_id is never returned to the agent — same anti-card-theft rule as
  // the automated path. The agent tracks the order via the opaque token.
  return res.json({
    ok: true,
    agentOrderToken: token,
    claimCode,                 // null when PIN-gated
    protectedByPin: !!protectedByPin,
    deliveredVia: link ? 'link' : 'card_data',
  });
});

// GET /admin/client-cards?phone=  (agent)
// Everything the agent needs to top a client up: which upstream card, on which
// provider, how much has already gone through it. Deliberately NOT exposing
// redeem_link or card data — the agent has no business reading either.
app.get('/admin/client-cards', (req, res) => {
  const normPhone = normalizePhone(req.query.phone);
  if (!normPhone) return res.status(400).json({ error: 'phone requis' });

  const rows = db.prepare(`
    SELECT a.redeem_id, a.agent_order_token, a.holder_name, a.amount_usd,
           a.flow, a.provider, a.provider_card_id, a.created_at, a.delivered_at,
           COALESCE((SELECT SUM(r.amount_usd) FROM manual_recharges r
                      WHERE r.redeem_id = a.redeem_id), 0) AS recharged_usd,
           (SELECT COUNT(*) FROM manual_recharges r
             WHERE r.redeem_id = a.redeem_id)              AS recharge_count
      FROM agent_orders a
     WHERE a.phone = ? AND a.status = 'completed'
     ORDER BY a.created_at DESC
  `).all(normPhone);

  return res.json({
    phone: normPhone,
    count: rows.length,
    cards: rows.map(r => ({
      cardToken:      r.agent_order_token,
      holderName:     r.holder_name,
      issuedUsd:      r.amount_usd,
      rechargedUsd:   r.recharged_usd,
      totalUsd:       r.amount_usd + r.recharged_usd,
      rechargeCount:  r.recharge_count,
      provider:       r.provider,
      providerCardId: r.provider_card_id,   // what the agent types upstream
      flow:           r.flow,
      createdAt:      r.created_at,
      delivered:      !!r.delivered_at,
    })),
  });
});

// POST /cards/manual-recharge  (agent)
// Body: { cardToken, amountUsd, issuedBy?, note?, providerCardId? }
// The agent already topped the card up on the provider dashboard; this only
// records it. The card in the client's hands is unchanged — no new PAN, no
// re-delivery, which is exactly why recharges are so much cheaper than a new
// card and why this is the path that actually earns.
app.post('/cards/manual-recharge', (req, res) => {
  const { cardToken, amountUsd, issuedBy, note, providerCardId } = req.body || {};
  if (!cardToken) return res.status(400).json({ error: 'cardToken requis' });

  const amount = parseFloat(amountUsd);
  if (!amount || isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'amountUsd doit etre > 0' });
  }

  const card = db.prepare(`
    SELECT redeem_id, phone, provider_card_id FROM agent_orders
     WHERE agent_order_token = ? AND status = 'completed'
  `).get(String(cardToken));
  if (!card) return res.status(404).json({ error: 'Carte introuvable' });

  // Backfill the upstream id if it was missing when the card was issued.
  if (providerCardId && !card.provider_card_id) {
    db.prepare('UPDATE agent_orders SET provider_card_id = ? WHERE redeem_id = ?')
      .run(String(providerCardId).slice(0, 80), card.redeem_id);
  }

  const info = db.prepare(`
    INSERT INTO manual_recharges (redeem_id, amount_usd, issued_by, note)
    VALUES (?, ?, ?, ?)
  `).run(card.redeem_id, amount,
         issuedBy ? String(issuedBy).slice(0, 60) : null,
         note ? String(note).slice(0, 200) : null);

  db.prepare(`UPDATE agent_orders SET updated_at = datetime('now') WHERE redeem_id = ?`)
    .run(card.redeem_id);

  console.log('[/cards/manual-recharge] #' + info.lastInsertRowid +
              ' ' + card.redeem_id + ' +$' + amount + ' phone=' + card.phone);

  // Referral commission applies to recharges too — the referrer earns on the
  // client's whole lifetime, not just the first card.
  try { creditReferral(card.redeem_id + ':r' + info.lastInsertRowid, card.phone, amount); }
  catch (e) { console.error('[manual-recharge] referral:', e.message); }

  return res.json({ ok: true, rechargeId: info.lastInsertRowid });
});

// GET /cards/recharges/:cardToken  (client app — its own history)
app.get('/cards/recharges/:cardToken', (req, res) => {
  const card = db.prepare(
    'SELECT redeem_id, amount_usd FROM agent_orders WHERE agent_order_token = ?'
  ).get(String(req.params.cardToken));
  if (!card) return res.status(404).json({ error: 'Carte introuvable' });
  const rows = db.prepare(`
    SELECT amount_usd, created_at FROM manual_recharges
     WHERE redeem_id = ? ORDER BY created_at DESC
  `).all(card.redeem_id);
  const total = rows.reduce((a, r) => a + r.amount_usd, 0);
  return res.json({
    issuedUsd: card.amount_usd,
    rechargedUsd: total,
    totalUsd: card.amount_usd + total,
    recharges: rows,
  });
});

// POST /threeds/request  (client app)
// Body: { phone, cardToken, merchant? }
// The client is mid-checkout and needs the OTP. Creates a pending request
// bound to that specific card so the agent knows which code to relay.
app.post('/threeds/request', (req, res) => {
  expireStale3ds();
  const { phone, cardToken, merchant } = req.body || {};
  const normPhone = normalizePhone(phone);
  if (!normPhone || !cardToken) {
    return res.status(400).json({ error: 'phone et cardToken requis' });
  }

  const card = db.prepare(`
    SELECT redeem_id FROM agent_orders
     WHERE agent_order_token = ? AND phone = ? AND status = 'completed'
  `).get(cardToken, normPhone);
  if (!card) return res.status(404).json({ error: 'Carte introuvable pour ce numéro' });

  // One live request per card: a second checkout attempt supersedes the first.
  db.prepare(`
    UPDATE threeds_requests SET status = 'cancelled'
     WHERE redeem_id = ? AND status = 'pending'
  `).run(card.redeem_id);

  const info = db.prepare(`
    INSERT INTO threeds_requests (redeem_id, phone, merchant, expires_at)
    VALUES (?, ?, ?, datetime('now', '+${THREEDS_TTL_SEC} seconds'))
  `).run(card.redeem_id, normPhone, merchant ? String(merchant).slice(0, 60) : null);

  console.log('[/threeds/request] #' + info.lastInsertRowid + ' phone=' + normPhone +
              ' merchant=' + (merchant || '?'));
  return res.json({ ok: true, requestId: info.lastInsertRowid, ttlSeconds: THREEDS_TTL_SEC });
});

// GET /threeds/status/:id  (client app, polled)
app.get('/threeds/status/:id', (req, res) => {
  expireStale3ds();
  const row = db.prepare(`
    SELECT id, status, code, merchant, requested_at, answered_at, expires_at
      FROM threeds_requests WHERE id = ?
  `).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Demande introuvable' });
  return res.json({
    requestId: row.id,
    status:    row.status,
    code:      row.status === 'answered' ? row.code : null,
    merchant:  row.merchant,
    expiresAt: row.expires_at,
  });
});

// POST /threeds/ingest  (Telegram bridge — takes the agent out of the loop)
// Body: { cardRef, code, secret }
//
// The provider's own Telegram bot posts 3DS codes into a private group. Our
// bot sits in that group (privacy mode OFF so it can read messages), parses
// the code plus the card reference, and calls this endpoint. Attribution works
// ONLY because the agent names each card with its Tchipa order ref when
// creating it upstream — that ref comes back inside the 3DS message, so we
// know which client is waiting without a human reading anything.
//
// The manual /admin/threeds/answer path stays as the fallback for when the
// bridge is down or the provider changes its message format.
const THREEDS_INGEST_SECRET = process.env.THREEDS_INGEST_SECRET || null;

app.post('/threeds/ingest', (req, res) => {
  if (!THREEDS_INGEST_SECRET) {
    return res.status(503).json({ error: 'INGEST_DISABLED', message: 'THREEDS_INGEST_SECRET non configuré.' });
  }
  const { cardRef, code, secret } = req.body || {};
  const given    = Buffer.from(String(secret || ''), 'utf8');
  const expected = Buffer.from(THREEDS_INGEST_SECRET, 'utf8');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'BAD_SECRET' });
  }
  if (!cardRef || !code) return res.status(400).json({ error: 'cardRef et code requis' });
  const clean = String(code).trim();
  if (!/^[0-9]{4,10}$/.test(clean)) return res.status(400).json({ error: 'code invalide' });

  expireStale3ds();

  // cardRef is what the agent typed as the card title upstream. We match it
  // against issued_by/redeem_id so either convention works.
  const ref  = String(cardRef).trim();
  const card = db.prepare(`
    SELECT redeem_id, phone FROM agent_orders
     WHERE (redeem_id = ? OR issued_by = ?) AND status = 'completed'
     ORDER BY created_at DESC LIMIT 1
  `).get(ref, ref);
  if (!card) {
    console.warn('[/threeds/ingest] ref inconnue: ' + ref);
    return res.status(404).json({ error: 'CARD_REF_UNKNOWN', message: 'Aucune carte pour ref ' + ref });
  }

  const pending = db.prepare(`
    SELECT id FROM threeds_requests
     WHERE redeem_id = ? AND status = 'pending'
     ORDER BY requested_at DESC LIMIT 1
  `).get(card.redeem_id);

  if (pending) {
    db.prepare(`
      UPDATE threeds_requests
         SET status = 'answered', code = ?, answered_at = datetime('now')
       WHERE id = ?
    `).run(clean, pending.id);
    console.log('[/threeds/ingest] #' + pending.id + ' auto-relayed for ' + ref);
    return res.json({ ok: true, requestId: pending.id, matched: 'pending_request' });
  }

  // Code arrived before the client pressed "I need my code" (common — the
  // provider pushes as soon as the merchant challenges). Park it as an
  // already-answered row so the client's next poll finds it immediately.
  const info = db.prepare(`
    INSERT INTO threeds_requests (redeem_id, phone, merchant, status, code, answered_at, expires_at)
    VALUES (?, ?, 'auto', 'answered', ?, datetime('now'), datetime('now', '+${THREEDS_TTL_SEC} seconds'))
  `).run(card.redeem_id, card.phone, clean);
  console.log('[/threeds/ingest] #' + info.lastInsertRowid + ' pre-delivered for ' + ref);
  return res.json({ ok: true, requestId: info.lastInsertRowid, matched: 'pre_delivered' });
});

// GET /threeds/latest?phone=&cardToken=  (client app)
// Returns the freshest un-expired code for that card, whether it came from the
// bridge ahead of time or from the agent after a request.
app.get('/threeds/latest', (req, res) => {
  expireStale3ds();
  const normPhone = normalizePhone(req.query.phone);
  const cardToken = req.query.cardToken;
  if (!normPhone || !cardToken) return res.status(400).json({ error: 'phone et cardToken requis' });

  const row = db.prepare(`
    SELECT t.id, t.code, t.answered_at, t.expires_at
      FROM threeds_requests t
      JOIN agent_orders a ON a.redeem_id = t.redeem_id
     WHERE a.agent_order_token = ? AND a.phone = ?
       AND t.status = 'answered' AND t.expires_at > datetime('now')
     ORDER BY t.answered_at DESC LIMIT 1
  `).get(cardToken, normPhone);

  if (!row) return res.json({ available: false });
  return res.json({ available: true, requestId: row.id, code: row.code, expiresAt: row.expires_at });
});

// GET /admin/threeds/pending  (agent panel)
// Shows which client is waiting, on which card, for how long — the attribution
// the FlexCard Telegram feed cannot give you when several clients buy at once.
app.get('/admin/threeds/pending', (req, res) => {
  expireStale3ds();
  const rows = db.prepare(`
    SELECT t.id, t.phone, t.merchant, t.requested_at, t.expires_at,
           a.amount_usd, a.provider, a.holder_name,
           CAST((julianday(t.expires_at) - julianday('now')) * 86400 AS INTEGER) AS seconds_left
      FROM threeds_requests t
      JOIN agent_orders a ON a.redeem_id = t.redeem_id
     WHERE t.status = 'pending'
     ORDER BY t.requested_at ASC
  `).all();
  return res.json({ count: rows.length, requests: rows });
});

// POST /admin/threeds/answer  (agent panel)
// Body: { id, code }
app.post('/admin/threeds/answer', (req, res) => {
  expireStale3ds();
  const { id, code } = req.body || {};
  if (!id || !code) return res.status(400).json({ error: 'id et code requis' });
  const clean = String(code).trim();
  if (!/^[0-9]{4,10}$/.test(clean)) {
    return res.status(400).json({ error: 'code invalide (4 à 10 chiffres)' });
  }
  const row = db.prepare('SELECT status FROM threeds_requests WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Demande introuvable' });
  if (row.status !== 'pending') {
    return res.status(409).json({
      error: 'REQUEST_NOT_PENDING',
      message: 'Demande déjà ' + row.status + ' — le client doit en relancer une.',
    });
  }
  db.prepare(`
    UPDATE threeds_requests
       SET status = 'answered', code = ?, answered_at = datetime('now')
     WHERE id = ?
  `).run(clean, id);
  console.log('[/admin/threeds/answer] #' + id + ' relayed');
  return res.json({ ok: true });
});

// Shared helper: hit PayGate status + sync any agent_orders bridge row.
async function fetchPayGateStatus(redeemId) {
  const url = PAYGATE_VCC_STATUS + '?redeem_id=' + encodeURIComponent(redeemId);
  const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const data = await resp.json();
  if (!data.payment_status) throw new Error('redeem_id invalide ou erreur PayGate');
  const redeemLink = (data.redeem_link && data.redeem_link !== 'N/A') ? data.redeem_link : null;
  const isPaid     = data.payment_status === 'paid';
  const isReady    = data.card_issuer_status === 'completed';

  // Mirror progress into agent_orders if this redeem_id was created via the agent flow.
  const agentRow = db.prepare('SELECT status, phone, amount_usd FROM agent_orders WHERE redeem_id = ?').get(redeemId);
  if (agentRow) {
    const newStatus = isReady ? 'completed' : (isPaid ? 'paid' : 'pending');
    if (newStatus !== agentRow.status || (isReady && redeemLink)) {
      db.prepare(`
        UPDATE agent_orders
           SET status = ?, redeem_link = COALESCE(?, redeem_link), updated_at = datetime('now')
         WHERE redeem_id = ?
      `).run(newStatus, redeemLink, redeemId);
    }
    // Referral payout: the card is now actually issued → credit the referrer 1%.
    // Idempotent (redeem_id PK), so repeated status polls are safe.
    if (isReady) {
      try { creditReferral(redeemId, agentRow.phone, agentRow.amount_usd); }
      catch (e) { console.error('[referral] credit error:', e.message); }
    }
  }

  return {
    paymentStatus: data.payment_status,
    cardStatus:    data.card_issuer_status || 'pending',
    redeemLink,
    isPaid,
    isReady,
  };
}

// GET /paygate/check-status?redeem_id=XXX  (self-serve client polling — full response with link)
// Refuses to operate on redeem_ids that belong to an agent-flow order, so that
// even a leaked redeem_id can't be turned into a redeem_link without going
// through /cards/claim-with-code (which enforces the 4-digit gate).
app.get('/paygate/check-status', async (req, res) => {
  const { redeem_id } = req.query;
  if (!redeem_id) return res.status(400).json({ error: 'Parametre redeem_id manquant' });
  console.log('[/paygate/check-status]', redeem_id);
  const guarded = db.prepare(`
    SELECT 1 FROM agent_orders
     WHERE redeem_id = ? AND agent_order_token IS NOT NULL
  `).get(String(redeem_id));
  if (guarded) {
    return res.status(403).json({ error: 'Cette carte doit etre recuperee via l app client (code requis).' });
  }
  try {
    return res.json(await fetchPayGateStatus(String(redeem_id)));
  } catch (err) {
    console.error('[/paygate/check-status] error:', err.message);
    return res.status(502).json({ error: 'Verification echouee: ' + err.message });
  }
});

// GET /agent/order-status?token=UUID  (preferred — agent's opaque handle)
// GET /agent/order-status?redeem_id=XXX  (legacy, only for rows without a token)
// Strips redeem_link / paymentStatus regardless. Agents must never receive
// card-recovery URLs, and the redeem_id itself is treated as a secret for
// rows that have a token (otherwise the agent could just curl
// /paygate/check-status to bypass the gate).
app.get('/agent/order-status', async (req, res) => {
  const { redeem_id, token } = req.query;
  if (!redeem_id && !token) {
    return res.status(400).json({ error: 'Parametre token (ou redeem_id legacy) requis' });
  }
  // Token path: look up the real redeem_id from the token.
  let resolvedRedeemId = null;
  let agentRow = null;
  if (token) {
    agentRow = db.prepare(`
      SELECT redeem_id, phone, holder_name, delivered_at
        FROM agent_orders WHERE agent_order_token = ?
    `).get(String(token));
    if (!agentRow) return res.status(404).json({ error: 'Commande introuvable' });
    resolvedRedeemId = agentRow.redeem_id;
  } else {
    // Legacy redeem_id path — only allowed if no token is set on that row
    // (otherwise we'd be re-exposing the secret we just hid from the agent).
    agentRow = db.prepare(`
      SELECT redeem_id, phone, holder_name, delivered_at, agent_order_token
        FROM agent_orders WHERE redeem_id = ?
    `).get(String(redeem_id));
    if (agentRow && agentRow.agent_order_token) {
      return res.status(403).json({ error: 'Utiliser le token' });
    }
    resolvedRedeemId = String(redeem_id);
  }
  try {
    const s = await fetchPayGateStatus(resolvedRedeemId);
    return res.json({
      // Echo only what the agent already knows. Do not return redeem_id.
      agentOrderToken: token ? String(token) : null,
      state:           s.isReady ? 'completed' : (s.isPaid ? 'paid' : 'pending'),
      isPaid:          s.isPaid,
      isReady:         s.isReady,
      delivered:       !!(agentRow && agentRow.delivered_at),
      phone:           agentRow ? agentRow.phone : null,
      holderName:      agentRow ? agentRow.holder_name : null,
    });
  } catch (err) {
    console.error('[/agent/order-status] error:', err.message);
    return res.status(502).json({ error: 'Verification echouee: ' + err.message });
  }
});

// GET /cards/for-phone/:phone
// Returns any completed agent_orders for this phone that haven't been marked
// delivered yet. The client app polls this on startup and pull-to-refresh to
// discover cards generated for it by an agent.
app.get('/cards/for-phone/:phone', async (req, res) => {
  const phone = normalizePhone(req.params.phone);
  if (!phone) return res.status(400).json({ error: 'Numero invalide' });

  // First pass: refresh any pending rows from PayGate so a freshly-paid card
  // can be delivered without waiting for the next agent-side poll.
  const pendingRows = db.prepare(
    "SELECT redeem_id FROM agent_orders WHERE phone = ? AND status != 'completed'"
  ).all(phone);
  for (const r of pendingRows) {
    try { await fetchPayGateStatus(r.redeem_id); } catch (_) {}
  }

  const rows = db.prepare(`
    SELECT redeem_id, holder_name, amount_usd, flow, redeem_link,
           created_at, delivered_at, claim_code, agent_order_token, protected_by_pin
      FROM agent_orders
     WHERE phone = ? AND status = 'completed' AND redeem_link IS NOT NULL
     ORDER BY created_at DESC
  `).all(phone);

  // Locked cards (agent flow, secret not yet validated) expose ONLY an
  // opaque cardToken — not redeem_id, not redeem_link. Two lock modes:
  //   - PIN-gated (protected_by_pin=1) → unlock via /cards/claim-with-pin
  //   - Code-gated (legacy, claim_code set) → unlock via /cards/claim-with-code
  // Delivered rows keep redeemId exposed so the legitimate device can
  // mark-delivered / re-display.
  return res.json({
    phone,
    count: rows.length,
    cards: rows.map(r => {
      const pinLocked  = !!r.protected_by_pin && !r.delivered_at;
      const codeLocked = !pinLocked && !!r.claim_code && !r.delivered_at;
      const locked     = pinLocked || codeLocked;
      return {
        redeemId:     locked ? null : r.redeem_id,
        cardToken:    r.agent_order_token,
        holderName:   r.holder_name,
        cardValue:    r.amount_usd,
        flow:         r.flow,
        redeemLink:   locked ? null : r.redeem_link,
        requiresPin:  pinLocked,
        requiresCode: codeLocked,
        createdAt:    r.created_at,
        delivered:    !!r.delivered_at,
      };
    }),
  });
});

// POST /cards/mark-delivered { redeem_id }
// Called by the client app once it has successfully extracted card data, so
// that subsequent polls don't keep re-surfacing the same card.
app.post('/cards/mark-delivered', (req, res) => {
  const { redeem_id } = req.body || {};
  if (!redeem_id) return res.status(400).json({ error: 'redeem_id requis' });
  const r = db.prepare(`
    UPDATE agent_orders SET delivered_at = datetime('now'), updated_at = datetime('now')
     WHERE redeem_id = ?
  `).run(String(redeem_id));
  return res.json({ ok: true, changes: r.changes });
});

// POST /cards/claim-with-code { phone, card_token, code }
//   (legacy fallback: { phone, redeem_id, code } — only for rows without a token)
// Unlocks the redeem_link for a code-gated agent order. Phone must match the
// order's recorded phone, AND the 4-digit code must match what was issued to
// the agent. Returns redeemLink + redeemId on success so the legitimate
// client device can later call /cards/mark-delivered.
const CLAIM_MAX_ATTEMPTS = 5;
app.post('/cards/claim-with-code', (req, res) => {
  const { phone, card_token, redeem_id, code } = req.body || {};
  const normPhone = normalizePhone(phone);
  if (!normPhone || (!card_token && !redeem_id) || !code) {
    return res.status(400).json({ error: 'phone, card_token (ou redeem_id legacy) et code requis' });
  }
  const row = card_token
    ? db.prepare(`
        SELECT redeem_id, phone, redeem_link, claim_code, claim_attempts, delivered_at, agent_order_token
          FROM agent_orders
         WHERE agent_order_token = ?
      `).get(String(card_token))
    : db.prepare(`
        SELECT redeem_id, phone, redeem_link, claim_code, claim_attempts, delivered_at, agent_order_token
          FROM agent_orders
         WHERE redeem_id = ?
      `).get(String(redeem_id));
  if (!row || row.phone !== normPhone) {
    return res.status(404).json({ error: 'Commande introuvable' });
  }
  // If the row has a token, only token-based lookup is honored — otherwise
  // a leaked redeem_id could bypass the indirection we just introduced.
  if (!card_token && row.agent_order_token) {
    return res.status(403).json({ error: 'Utiliser card_token' });
  }
  if (!row.redeem_link) {
    return res.status(409).json({ error: 'Carte pas encore prete' });
  }
  if (!row.claim_code) {
    // Legacy row with no code — link is already public via /cards/for-phone.
    return res.json({ redeemLink: row.redeem_link, redeemId: row.redeem_id });
  }
  if (row.claim_attempts >= CLAIM_MAX_ATTEMPTS) {
    return res.status(429).json({ error: 'Trop de tentatives. Demandez un nouveau code a l agent.' });
  }
  if (String(code).trim() !== row.claim_code) {
    db.prepare(`
      UPDATE agent_orders
         SET claim_attempts = claim_attempts + 1, updated_at = datetime('now')
       WHERE redeem_id = ?
    `).run(row.redeem_id);
    const remaining = Math.max(0, CLAIM_MAX_ATTEMPTS - (row.claim_attempts + 1));
    return res.status(403).json({ error: 'Code invalide', attemptsRemaining: remaining });
  }
  // Success: burn the code so the link is no longer gated for this row.
  // delivered_at is left to /cards/mark-delivered (called after extraction).
  db.prepare(`
    UPDATE agent_orders
       SET claim_code = NULL, updated_at = datetime('now')
     WHERE redeem_id = ?
  `).run(row.redeem_id);
  return res.json({ redeemLink: row.redeem_link, redeemId: row.redeem_id });
});

// POST /cards/claim-with-pin { phone, card_token, pin }
// Unlocks a PIN-protected agent order. The PIN is the client's own secret
// (set at install via /auth/setup-pin), so even a malicious agent — who has
// the phone and the card_token — cannot claim. Lockout shared with the
// code path via agent_orders.claim_attempts.
app.post('/cards/claim-with-pin', (req, res) => {
  const { phone, card_token, pin } = req.body || {};
  const normPhone = normalizePhone(phone);
  if (!normPhone || !card_token || !pin) {
    return res.status(400).json({ error: 'phone, card_token et pin requis' });
  }
  const row = db.prepare(`
    SELECT redeem_id, phone, redeem_link, claim_attempts, delivered_at,
           protected_by_pin, card_blob
      FROM agent_orders
     WHERE agent_order_token = ?
  `).get(String(card_token));
  if (!row || row.phone !== normPhone) {
    return res.status(404).json({ error: 'Commande introuvable' });
  }
  if (!row.protected_by_pin) {
    return res.status(409).json({ error: 'Cette carte n\'utilise pas le PIN' });
  }
  // Manually-issued cards carry either a one-time link OR an encrypted
  // PAN blob — both count as "ready".
  if (!row.redeem_link && !row.card_blob) {
    return res.status(409).json({ error: 'Carte pas encore prete' });
  }
  if (row.claim_attempts >= CLAIM_MAX_ATTEMPTS) {
    return res.status(429).json({ error: 'Trop de tentatives. Contacte le support.' });
  }
  const userRow = db.prepare(
    'SELECT pin_hash, pin_salt, verified FROM user_pins WHERE phone = ?'
  ).get(normPhone);
  if (!userRow || !userRow.verified) {
    return res.status(409).json({ error: 'PIN non configuré pour ce numéro' });
  }
  if (!verifyPin(String(pin), userRow.pin_salt, userRow.pin_hash)) {
    db.prepare(`
      UPDATE agent_orders
         SET claim_attempts = claim_attempts + 1, updated_at = datetime('now')
       WHERE redeem_id = ?
    `).run(row.redeem_id);
    const remaining = Math.max(0, CLAIM_MAX_ATTEMPTS - (row.claim_attempts + 1));
    return res.status(403).json({ error: 'PIN invalide', attemptsRemaining: remaining });
  }
  // Clear the protection flag so subsequent reads of /cards/for-phone return
  // the link directly (the legitimate device can re-display after restart).
  db.prepare(`
    UPDATE agent_orders
       SET protected_by_pin = 0, claim_attempts = 0, updated_at = datetime('now')
     WHERE redeem_id = ?
  `).run(row.redeem_id);

  // PAN path: decrypt once, hand it to the verified device, then WIPE it from
  // the database. The card lives on the client's phone from here — we keep no
  // copy, which is what keeps Tchipa out of PCI scope for stored card data.
  let card = null;
  if (!row.redeem_link && row.card_blob) {
    try {
      card = decryptCardBlob(row.card_blob);
      db.prepare(`
        UPDATE agent_orders
           SET card_blob = NULL, delivered_at = datetime('now'), updated_at = datetime('now')
         WHERE redeem_id = ?
      `).run(row.redeem_id);
      console.log('[/cards/claim-with-pin] card data delivered + purged for ' + row.redeem_id);
    } catch (e) {
      console.error('[/cards/claim-with-pin] decrypt failed:', e.message);
      return res.status(500).json({ error: 'Données de carte illisibles. Contacte le support.' });
    }
  }

  return res.json({
    redeemLink: row.redeem_link,
    redeemId:   row.redeem_id,
    card,       // { pan, cvv, exp } — one shot only, never returned twice
  });
});

// POST /paygate/request-recharge — alias create-vcc pour compat Flutter
app.post('/paygate/request-recharge', async (req, res) => {
  const { amount, amountUsd, phone } = req.body || {};
  const parsed = parseFloat(amount || amountUsd);
  if (!parsed || isNaN(parsed) || parsed < 5) {
    return res.status(400).json({ error: 'amount doit etre >= 5 USD' });
  }
  const url = PAYGATE_VCC_WALLET + '?provider=mastercard&amount=' + parsed.toFixed(2);
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const data = await resp.json();
    if (!data.address_in || !data.redeem_id) throw new Error(data.error || 'API error');
    return res.json({
      redeemId:      data.redeem_id,
      cryptoAddress: data.address_in,
      amountUsdt:    String(data.amount || parsed),
      qrCode:        data.qr_code || null,
      cardValue:     parseFloat(String(data.card_value || parsed)),
      cardType:      'mastercard',
    });
  } catch (err) {
    return res.status(502).json({ error: 'Erreur recharge: ' + err.message });
  }
});

// GET /paygate/vcc-balance/:cardId — balance via redeem link (pas d API directe PayGate VCC)
app.get('/paygate/vcc-balance/:cardId', (req, res) => {
  return res.json({ balance: 0, note: 'Consultez votre lien de carte PayGate pour le solde' });
});


// ============================================================
// Referral / affiliate endpoints (client app)
// ============================================================

// GET /referral/code/:phone — the caller's own shareable code (minted on first ask).
app.get('/referral/code/:phone', (req, res) => {
  const phone = normalizePhone(req.params.phone);
  if (!phone) return res.status(400).json({ error: 'phone invalide' });
  try {
    const code = getOrCreateReferralCode(phone);
    res.json({ code, link: 'https://tchipa.co.uk/?ref=' + code });
  } catch (e) {
    console.error('[/referral/code] error:', e.message);
    res.status(500).json({ error: 'could not allocate code' });
  }
});

// POST /referral/claim { phone, code } — the caller says "I was referred by <code>".
// Set once, immutable afterwards. Can't refer yourself; code must exist.
app.post('/referral/claim', (req, res) => {
  const { phone, code } = req.body || {};
  const normPhone = normalizePhone(phone);
  const normCode  = String(code || '').trim().toUpperCase();
  if (!normPhone) return res.status(400).json({ error: 'phone invalide' });
  if (!/^[A-Z2-9]{6}$/.test(normCode)) return res.status(400).json({ error: 'BAD_CODE', message: 'Code invalide.' });

  const existing = db.prepare('SELECT referrer_code FROM referrals WHERE phone = ?').get(normPhone);
  if (existing) return res.status(409).json({ error: 'ALREADY_REFERRED', message: 'Un code de parrainage est déjà lié à ce compte.', referrerCode: existing.referrer_code });

  const owner = db.prepare('SELECT phone FROM referral_codes WHERE code = ?').get(normCode);
  if (!owner) return res.status(404).json({ error: 'CODE_NOT_FOUND', message: 'Ce code n\'existe pas.' });
  if (owner.phone === normPhone) return res.status(400).json({ error: 'SELF_REFERRAL', message: 'Tu ne peux pas utiliser ton propre code.' });

  db.prepare('INSERT INTO referrals (phone, referrer_phone, referrer_code) VALUES (?, ?, ?)')
    .run(normPhone, owner.phone, normCode);
  console.log('[referral] ' + normPhone + ' referred by ' + owner.phone + ' (' + normCode + ')');
  res.json({ ok: true, referrerCode: normCode });
});

// POST /referral/set-payout-address { phone, pin, address }
// PIN-gated so nobody can redirect another user's earnings (the only theft
// vector for auto-payout). Reuses the client's own verified PIN (user_pins).
app.post('/referral/set-payout-address', (req, res) => {
  const { phone, pin, address } = req.body || {};
  const normPhone = normalizePhone(phone);
  if (!normPhone || !pin || !address) return res.status(400).json({ error: 'phone, pin et address requis' });
  const addr = String(address).trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
    return res.status(400).json({ error: 'BAD_ADDRESS', message: 'Adresse Polygon invalide (0x + 40 caractères hex).' });
  }
  const userRow = db.prepare('SELECT pin_hash, pin_salt, verified FROM user_pins WHERE phone = ?').get(normPhone);
  if (!userRow || !userRow.verified) {
    return res.status(409).json({ error: 'PIN_NOT_SET', message: 'Configure ton PIN Tchipa (Profil) avant d\'ajouter une adresse de retrait.' });
  }
  if (!verifyPin(String(pin), userRow.pin_salt, userRow.pin_hash)) {
    return res.status(403).json({ error: 'BAD_PIN', message: 'PIN invalide.' });
  }
  db.prepare(`
    INSERT INTO referral_payout_addresses (phone, address, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(phone) DO UPDATE SET address = excluded.address, updated_at = datetime('now')
  `).run(normPhone, addr.toLowerCase());
  console.log('[referral] payout address set for ' + normPhone + ' -> ' + addr.toLowerCase());
  res.json({ ok: true, address: addr.toLowerCase() });
});

// GET /referral/summary/:phone — my code, my referrals count, my earnings.
app.get('/referral/summary/:phone', (req, res) => {
  const phone = normalizePhone(req.params.phone);
  if (!phone) return res.status(400).json({ error: 'phone invalide' });
  const code = getOrCreateReferralCode(phone);
  const referredCount = db.prepare('SELECT COUNT(*) n FROM referrals WHERE referrer_phone = ?').get(phone).n;
  const totals = db.prepare(`
    SELECT
      COALESCE(SUM(commission), 0) total,
      COALESCE(SUM(CASE WHEN status IN ('pending','paying') THEN commission ELSE 0 END), 0) pending,
      COALESCE(SUM(CASE WHEN status = 'paid'                THEN commission ELSE 0 END), 0) paid
    FROM referral_earnings WHERE referrer_phone = ?
  `).get(phone);
  const earnings = db.prepare(`
    SELECT card_amount, commission, status, created_at
      FROM referral_earnings WHERE referrer_phone = ?
     ORDER BY created_at DESC LIMIT 50
  `).all(phone);
  const mine = db.prepare('SELECT referrer_code FROM referrals WHERE phone = ?').get(phone);
  const addrRow = db.prepare('SELECT address FROM referral_payout_addresses WHERE phone = ?').get(phone);
  const payouts = db.prepare(`
    SELECT amount, tx_hash, status, created_at
      FROM referral_payouts WHERE referrer_phone = ?
     ORDER BY created_at DESC LIMIT 20
  `).all(phone);
  res.json({
    code,
    link: 'https://tchipa.co.uk/?ref=' + code,
    referrerCode:  mine ? mine.referrer_code : null,  // whose code I used, if any
    referredCount,
    totalEarned:   +(+totals.total).toFixed(6),
    pendingEarned: +(+totals.pending).toFixed(6),
    paidEarned:    +(+totals.paid).toFixed(6),
    payoutAddress:   addrRow ? addrRow.address : null,
    payoutThreshold: forwarder.PAYOUT_THRESHOLD,
    payoutDailyCap:  forwarder.PAYOUT_DAILY_CAP,
    payouts,
    earnings,
  });
});

// ============================================================
// Admin endpoints (gestion manuelle VCC)
// ============================================================

// GET /admin/referral-earnings?status=pending — payout worklist for the operator.
app.get('/admin/referral-earnings', (req, res) => {
  const status = req.query.status;
  const rows = status
    ? db.prepare('SELECT * FROM referral_earnings WHERE status = ? ORDER BY created_at DESC').all(String(status))
    : db.prepare('SELECT * FROM referral_earnings ORDER BY created_at DESC').all();
  const byReferrer = db.prepare(`
    SELECT referrer_phone,
           COALESCE(SUM(CASE WHEN status='pending' THEN commission ELSE 0 END),0) pending,
           COALESCE(SUM(commission),0) total
      FROM referral_earnings GROUP BY referrer_phone ORDER BY pending DESC
  `).all();
  res.json({ count: rows.length, rows, byReferrer });
});

// POST /admin/referral-mark-paid { redeem_id? , referrer_phone? }
// Mark one earning (by redeem_id) or all pending earnings of a referrer as paid.
app.post('/admin/referral-mark-paid', (req, res) => {
  const { redeem_id, referrer_phone } = req.body || {};
  let info;
  if (redeem_id) {
    info = db.prepare("UPDATE referral_earnings SET status='paid', paid_at=datetime('now') WHERE redeem_id = ? AND status='pending'").run(String(redeem_id));
  } else if (referrer_phone) {
    info = db.prepare("UPDATE referral_earnings SET status='paid', paid_at=datetime('now') WHERE referrer_phone = ? AND status='pending'").run(normalizePhone(referrer_phone));
  } else {
    return res.status(400).json({ error: 'redeem_id ou referrer_phone requis' });
  }
  res.json({ ok: true, marked: info.changes });
});

// GET /admin/pending-orders — liste les ordres en attente de paiement
app.get('/admin/pending-orders', (req, res) => {
  const orders = forwarder.getPendingOrders();
  res.json({ count: orders.length, orders });
});

// GET /admin/recent-vcc — les derniers redeem_id créés (depuis les logs PM2 via DB)
app.get('/admin/recent-vcc', (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM pending_orders ORDER BY created_at DESC LIMIT 20
  `).all();
  res.json({ count: rows.length, orders: rows });
});

// POST /admin/manual-forward
// Body: { redeem_id }  — force l'envoi vers PayGate pour un ordre bloqué
app.post('/admin/manual-forward', async (req, res) => {
  const { redeem_id } = req.body || {};
  if (!redeem_id) return res.status(400).json({ error: 'redeem_id requis' });
  console.log(`[admin] manual-forward demandé pour ${redeem_id}`);
  const result = await forwarder.manualForward(redeem_id);
  res.status(result.ok ? 200 : 500).json(result);
});

// POST /admin/re-add-order
// Body: { redeem_id, client_amount, paygate_amount, paygate_address }
// Recrée un ordre perdu (ex: après un redémarrage PM2)
app.post('/admin/re-add-order', (req, res) => {
  const { redeem_id, client_amount, paygate_amount, paygate_address } = req.body || {};
  if (!redeem_id || !client_amount || !paygate_amount || !paygate_address)
    return res.status(400).json({ error: 'Champs requis: redeem_id, client_amount, paygate_amount, paygate_address' });
  forwarder.addOrder(redeem_id, client_amount, paygate_amount, paygate_address);
  res.json({ ok: true, message: `Ordre ${redeem_id} réenregistré` });
});

// GET /admin/orphan-payments — paiements recus mais non matches a un ordre
app.get('/admin/orphan-payments', (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 50;
  const orphans = forwarder.getOrphanPayments(limit);
  res.json({ count: orphans.length, orphans });
});

// GET /admin/recent-txs — historique recent des transferts traites
app.get('/admin/recent-txs', (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 50;
  const txs = forwarder.getRecentTxs(limit);
  res.json({ count: txs.length, txs });
});

// POST /debug/webview-snippet { snippet, url }
// Logs the first ~400 chars of Swype's rendered DOM when in-app card-data
// extraction times out, so we can iterate on selectors without needing
// adb logcat from end users. Best-effort: never fails the caller.
app.post('/debug/webview-snippet', (req, res) => {
  try {
    const snippet = String(req.body?.snippet || '').slice(0, 600);
    const url     = String(req.body?.url || '').slice(0, 200);
    console.log(`[webview-extract-failed] url=${url}\n  snippet=${snippet.replace(/\n/g, ' ').slice(0, 500)}`);
  } catch (_) {}
  return res.json({ ok: true });
});

// GET /wallet-address — adresse fixe du wallet VPS (pour les agents)
app.get('/wallet-address', async (req, res) => {
  const balance = await forwarder.getBalance();
  return res.json({ address: forwarder.getAddress(), network: 'Polygon', token: 'USDT', balance });
});

// ── Gas loan for the Tchipa Wallet app ─────────────────────────────────────
// A self-custody wallet that holds USDT but no POL can't pay gas. We drip a
// little POL from the VPS wallet so the app can broadcast; the app then repays
// the value in USDT (GAS_FEE_USDT) in the same flow. Anti-abuse: only fund a
// wallet that already holds USDT (so it can repay), only when it actually
// lacks POL, and at most one loan per address per cooldown window.
app.post('/gas/loan', async (req, res) => {
  try {
    const address = String((req.body && req.body.address) || '').trim();
    if (!isAddress(address)) {
      return res.status(400).json({ error: 'Adresse invalide.' });
    }
    const addrLc = address.toLowerCase();

    const usdt = await forwarder.getUsdtBalance(address);
    if (usdt < GAS_FEE_USDT) {
      return res.status(400).json({
        error: `Le wallet doit détenir au moins ${GAS_FEE_USDT} USDT pour un prêt de gas.`,
      });
    }

    const pol = await forwarder.getPolBalance(address);
    if (pol >= GAS_THRESHOLD_POL) {
      return res.json({
        funded: false, reason: 'POL suffisant', pol,
        repayTo: forwarder.getAddress(), feeUsdt: GAS_FEE_USDT,
      });
    }

    const last = db.prepare(
      'SELECT created_at FROM gas_loans WHERE address = ? ORDER BY created_at DESC LIMIT 1'
    ).get(addrLc);
    if (last && (Date.now() - last.created_at) < GAS_LOAN_COOLDOWN_MS) {
      return res.status(429).json({ error: 'Prêt déjà accordé récemment. Réessayez dans quelques minutes.' });
    }

    const txHash = await forwarder.sendPol(address, GAS_LOAN_POL);
    db.prepare(
      'INSERT INTO gas_loans (address, pol_amount, fee_usdt, tx_hash, created_at) VALUES (?,?,?,?,?)'
    ).run(addrLc, GAS_LOAN_POL, GAS_FEE_USDT, txHash, Date.now());

    console.log(`[/gas/loan] ${GAS_LOAN_POL} POL -> ${address} tx=${txHash}`);
    return res.json({
      funded: true, txHash, polAmount: GAS_LOAN_POL,
      repayTo: forwarder.getAddress(), feeUsdt: GAS_FEE_USDT,
    });
  } catch (e) {
    console.error('[/gas/loan]', e.message);
    return res.status(500).json({ error: 'Échec du prêt de gas.' });
  }
});

// ── Exchange rates (scraped from squareportsaid.com) ─────────────────────────
// The page is statically rendered Astro: the live rates ride along in the
// `props` attribute of the Calculator island as HTML-entity-encoded JSON, where
// every value is wrapped Astro-style as [typeCode, payload]. We decode the
// entities, slice out the balanced `latestRates` block, then de-Astro it.
// Cached in-process so we hit the source at most once per RATES_CACHE_TTL_MS —
// the parallel market only moves a few times a day.
const RATES_SOURCE_URL   = 'https://www.squareportsaid.com';
const RATES_CACHE_TTL_MS  = 10 * 60 * 1000;
// USDT first (it's what the wallet holds), then the rest in source order.
const RATES_ORDER = ['USDT', 'EUR', 'USD', 'GBP', 'CAD', 'CHF', 'TRY', 'CNY', 'SAR', 'AED', 'TND', 'MAD'];
let _ratesCache = { at: 0, data: null };

function htmlDecode(s) {
  return s.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// Astro serializes each value as [typeCode, payload]; 1 = array, 0 = object/scalar.
function deAstro(v) {
  if (!Array.isArray(v)) return v;
  const [code, payload] = v;
  if (code === 1) return payload.map(deAstro);
  if (code === 0 && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const o = {};
    for (const k of Object.keys(payload)) o[k] = deAstro(payload[k]);
    return o;
  }
  return payload;
}

// Return the balanced [...] substring beginning at the first '[' on/after `from`.
function balancedSlice(str, from) {
  const start = str.indexOf('[', from);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') { if (--depth === 0) return str.slice(start, i + 1); }
  }
  return null;
}

function parseRatesFromHtml(html) {
  const decoded = htmlDecode(html);
  const at = decoded.indexOf('"latestRates":');
  if (at < 0) throw new Error('latestRates introuvable dans la page source');
  const slice = balancedSlice(decoded, at);
  if (!slice) throw new Error('bloc latestRates illisible');
  const flat = deAstro(JSON.parse(slice)); // { date, EUR:{buy,sell}, ..., USDT:{buy,sell} }
  const rates = [];
  for (const code of RATES_ORDER) {
    const r = flat[code];
    if (r && typeof r.buy === 'number' && typeof r.sell === 'number') {
      rates.push({ code, buy: r.buy, sell: r.sell });
    }
  }
  if (rates.length === 0) throw new Error('aucun taux exploitable');
  return { date: flat.date || null, source: 'Square Port-Saïd', rates };
}

async function fetchRates() {
  if (_ratesCache.data && (Date.now() - _ratesCache.at) < RATES_CACHE_TTL_MS) {
    return _ratesCache.data;
  }
  const resp = await fetch(RATES_SOURCE_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TchipaApp/1.0)' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const parsed = parseRatesFromHtml(await resp.text());
  const data = { ...parsed, updatedAt: Date.now() };
  _ratesCache = { at: Date.now(), data };
  return data;
}

// GET /rates — current parallel-market rates (USDT first), DZD buy/sell.
app.get('/rates', async (req, res) => {
  try {
    res.json(await fetchRates());
  } catch (e) {
    if (_ratesCache.data) return res.json({ ..._ratesCache.data, stale: true });
    console.error('[/rates]', e.message);
    res.status(502).json({ error: 'Taux indisponibles pour le moment.' });
  }
});

// ---------------------------------------------------------------------------
// WALLET — client balance in USD, for the 1688 clothing shop (2026-09-28)
//
// PayGate/Swype are gone, so Tchipa sells products instead of cards: the client
// holds a USD balance and pays for clothes with it. Money comes in through a
// human agent (dinars via BaridiMob → the agent credits the client in USD).
//
// Rules this block enforces:
// - Amounts are INTEGER CENTS everywhere. No floats touch a balance.
// - Every change is a wallet_ledger row carrying balance_after; the wallets
//   row is only a cache of the last balance_after, updated in the SAME
//   transaction. better-sqlite3 transactions are synchronous, so two debits
//   can never interleave: a balance can't go negative.
// - Writes carry an idempotency key: an agent tapping "Créditer" twice on a
//   bad connection credits once.
// - Each agent has their own token (only its sha256 is stored). Agents are
//   PREPAID (Tarik, 2026-09-28: "l'agent me doit rien et j'avance pas de
//   l'argent que je ne possède pas"): the agent pays Tarik first, Tarik loads
//   that amount as the agent's provision (agent_settlements), and every client
//   credit is taken from it. provision = paid - credited; max_outstanding is
//   an optional overdraft, 0 by default (only Tarik's own agent account has one).
// ---------------------------------------------------------------------------
db.exec(`
  CREATE TABLE IF NOT EXISTS wallets (
    phone          TEXT PRIMARY KEY,               -- normalizePhone()
    balance_cents  INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS wallet_ledger (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    phone               TEXT NOT NULL,
    delta_cents         INTEGER NOT NULL,          -- + credit, - debit
    balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
    kind                TEXT NOT NULL,             -- agent_credit | purchase | refund | adjust
    agent_id            INTEGER,                   -- set for agent_credit
    ref                 TEXT,                      -- order id, BaridiMob ref…
    note                TEXT,
    dzd_amount          INTEGER,                   -- dinars the agent received (agent_credit)
    idem_key            TEXT UNIQUE,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ledger_phone ON wallet_ledger(phone, id);
  CREATE INDEX IF NOT EXISTS idx_ledger_agent ON wallet_ledger(agent_id, id);
  CREATE TABLE IF NOT EXISTS agents (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    name                  TEXT NOT NULL,
    phone                 TEXT,
    token_hash            TEXT NOT NULL UNIQUE,    -- sha256(token); the token is shown once
    active                INTEGER NOT NULL DEFAULT 1,
    max_outstanding_cents INTEGER NOT NULL DEFAULT 0,       -- overdraft allowed beyond the prepaid provision
    created_at            TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS agent_settlements (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id    INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    note        TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS wallet_sessions (
    token_hash  TEXT PRIMARY KEY,                  -- sha256(session token)
    phone       TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Agent activation PIN: Tarik hands a one-time 4-digit PIN to the agent, who
// types phone + PIN in the app and receives the agt_ token without ever seeing it.
{
  const cols = db.prepare("PRAGMA table_info(agents)").all().map(c => c.name);
  for (const [col, type] of [['invite_pin_hash', 'TEXT'], ['invite_pin_salt', 'TEXT'],
                             ['invite_expires', 'TEXT'], ['invite_attempts', 'INTEGER NOT NULL DEFAULT 0'],
                             ['created_by', 'TEXT']]) {
    if (!cols.includes(col)) {
      db.exec(`ALTER TABLE agents ADD COLUMN ${col} ${type}`);
      console.log(`[db] migrated: agents.${col} added`);
    }
  }
}
// Managers: people Tarik trusts to recruit and run agents (the /gestion page).
db.exec(`
  CREATE TABLE IF NOT EXISTS admin_users (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    name             TEXT NOT NULL,
    phone            TEXT NOT NULL,
    token_hash       TEXT NOT NULL UNIQUE,    -- sha256(adm_ token), received once via /manager/activate
    active           INTEGER NOT NULL DEFAULT 1,
    invite_pin_hash  TEXT,
    invite_pin_salt  TEXT,
    invite_expires   TEXT,
    invite_attempts  INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const WALLET_SESSION_DAYS = 30;
const WALLET_PIN_MAX_ATTEMPTS = 5;         // same counter as user_pins.pin_attempts
const AGENT_CREDIT_MAX_CENTS = 50000;      // 500 $ max per single credit (typo guard)
const AGENT_PIN_TTL_HOURS = 48;            // activation PIN validity
const AGENT_PIN_MAX_ATTEMPTS = 5;          // then Tarik must issue a new PIN

const sha256 = s => createHash('sha256').update(String(s)).digest('hex');

function toCents(v) {
  // "12.5", 12.5, "12,50" → 1250. Rejects NaN, <= 0 and more than 2 decimals.
  const s = String(v ?? '').trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [u, d = ''] = s.split('.');
  const c = parseInt(u, 10) * 100 + parseInt((d + '00').slice(0, 2), 10);
  return c > 0 ? c : null;
}
const fromCents = c => Math.round(c) / 100;

function walletBalance(phone) {
  const r = db.prepare('SELECT balance_cents FROM wallets WHERE phone = ?').get(phone);
  return r ? r.balance_cents : 0;
}

// The only function that moves money. Throws on insufficient funds; returns
// the existing row when the idempotency key was already used.
const walletApply = db.transaction(({ phone, deltaCents, kind, agentId = null, ref = null,
                                      note = null, dzd = null, idemKey = null }) => {
  if (idemKey) {
    const prev = db.prepare('SELECT * FROM wallet_ledger WHERE idem_key = ?').get(idemKey);
    if (prev) {
      if (prev.phone !== phone || prev.delta_cents !== deltaCents) {
        const e = new Error('idempotency key reused for a different operation'); e.code = 'IDEM_CONFLICT'; throw e;
      }
      return { row: prev, replay: true };
    }
  }
  const after = walletBalance(phone) + deltaCents;
  if (after < 0) { const e = new Error('Solde insuffisant'); e.code = 'INSUFFICIENT_FUNDS'; throw e; }
  const info = db.prepare(`
    INSERT INTO wallet_ledger (phone, delta_cents, balance_after_cents, kind, agent_id, ref, note, dzd_amount, idem_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(phone, deltaCents, after, kind, agentId, ref, note, dzd, idemKey);
  db.prepare(`
    INSERT INTO wallets (phone, balance_cents, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(phone) DO UPDATE SET balance_cents = excluded.balance_cents, updated_at = excluded.updated_at
  `).run(phone, after);
  return { row: db.prepare('SELECT * FROM wallet_ledger WHERE id = ?').get(info.lastInsertRowid), replay: false };
});

function agentOutstandingCents(agentId) {
  const credited = db.prepare(`SELECT COALESCE(SUM(delta_cents),0) s FROM wallet_ledger
                                WHERE agent_id = ? AND kind = 'agent_credit'`).get(agentId).s;
  const settled  = db.prepare('SELECT COALESCE(SUM(amount_cents),0) s FROM agent_settlements WHERE agent_id = ?')
                     .get(agentId).s;
  return credited - settled;
}

function bearer(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
  return m ? m[1] : null;
}

function requireAgent(req, res, next) {
  const t = bearer(req);
  const agent = t && db.prepare('SELECT * FROM agents WHERE token_hash = ? AND active = 1').get(sha256(t));
  if (!agent) return res.status(401).json({ error: 'Agent non reconnu' });
  req.agent = agent;
  next();
}

function requireClient(req, res, next) {
  const t = bearer(req);
  const s = t && db.prepare(`SELECT phone FROM wallet_sessions
                              WHERE token_hash = ? AND expires_at > datetime('now')`).get(sha256(t));
  if (!s) return res.status(401).json({ error: 'Session expirée, reconnecte-toi avec ton PIN' });
  req.clientPhone = s.phone;
  next();
}

const ledgerView = r => ({
  id: r.id, amountUsd: fromCents(r.delta_cents), balanceAfterUsd: fromCents(r.balance_after_cents),
  kind: r.kind, ref: r.ref, note: r.note, dzd: r.dzd_amount, at: r.created_at,
});

// POST /wallet/login { phone, pin } → { token, balanceUsd }
// The client proves ownership of the phone with the PIN set at install time.
app.post('/wallet/login', (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const pin = String(req.body?.pin ?? '');
  if (!phone || !/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'phone et pin requis' });
  const u = db.prepare('SELECT pin_hash, pin_salt, verified, pin_attempts FROM user_pins WHERE phone = ?').get(phone);
  if (!u || !u.verified) return res.status(409).json({ error: 'PIN non configuré pour ce numéro' });
  if (u.pin_attempts >= WALLET_PIN_MAX_ATTEMPTS) {
    return res.status(429).json({ error: 'Trop de PIN faux. Contacte ton agent ou le support.' });
  }
  if (!verifyPin(pin, u.pin_salt, u.pin_hash)) {
    db.prepare(`UPDATE user_pins SET pin_attempts = pin_attempts + 1, updated_at = datetime('now') WHERE phone = ?`).run(phone);
    return res.status(403).json({ error: 'PIN invalide',
                                  attemptsRemaining: Math.max(0, WALLET_PIN_MAX_ATTEMPTS - u.pin_attempts - 1) });
  }
  db.prepare(`UPDATE user_pins SET pin_attempts = 0 WHERE phone = ?`).run(phone);
  const token = randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO wallet_sessions (token_hash, phone, expires_at)
              VALUES (?, ?, datetime('now', ?))`).run(sha256(token), phone, `+${WALLET_SESSION_DAYS} days`);
  res.json({ token, balanceUsd: fromCents(walletBalance(phone)) });
});

// GET /wallet/me → balance + last 50 movements (client session)
app.get('/wallet/me', requireClient, (req, res) => {
  const rows = db.prepare('SELECT * FROM wallet_ledger WHERE phone = ? ORDER BY id DESC LIMIT 50').all(req.clientPhone);
  res.json({ phone: req.clientPhone, balanceUsd: fromCents(walletBalance(req.clientPhone)),
             history: rows.map(ledgerView) });
});

// POST /wallet/logout (client session)
app.post('/wallet/logout', requireClient, (req, res) => {
  db.prepare('DELETE FROM wallet_sessions WHERE token_hash = ?').run(sha256(bearer(req)));
  res.json({ ok: true });
});

// POST /wallet/delete-account { pin } (client session) — required by Google Play.
// Refused while money or an order is still pending, so nothing is lost silently
// (privacy.html promises we settle those first). Deletes PIN, email and sessions;
// orders and ledger stay for accounting but under an anonymous id, with the
// delivery details wiped.
app.post('/wallet/delete-account', requireClient, (req, res) => {
  const phone = req.clientPhone;
  const u = db.prepare('SELECT pin_hash, pin_salt FROM user_pins WHERE phone = ?').get(phone);
  if (!u || !verifyPin(String(req.body?.pin ?? ''), u.pin_salt, u.pin_hash)) {
    return res.status(403).json({ error: 'PIN invalide' });
  }
  const balance = walletBalance(phone);
  if (balance > 0) {
    return res.status(409).json({ error: `Il te reste ${fromCents(balance)} $ de solde. Utilise-le ou contacte ton agent avant de supprimer ton compte.` });
  }
  const open = db.prepare(`SELECT COUNT(*) n FROM shop_orders WHERE phone = ? AND status NOT IN ('livree','annulee')`).get(phone).n;
  if (open) return res.status(409).json({ error: 'Une commande est encore en cours. Attends sa livraison avant de supprimer ton compte.' });

  const anon = 'supprime:' + sha256(phone).slice(0, 16);
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('agents', 'user_pins', 'wallet_sessions')`).all()
    .map(t => t.name)
    .filter(t => db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === 'phone'));
  db.transaction(() => {
    db.prepare(`UPDATE shop_orders SET full_name = '', contact_phone = '', commune = NULL, address = NULL WHERE phone = ?`).run(phone);
    for (const t of tables) db.prepare(`UPDATE ${t} SET phone = ? WHERE phone = ?`).run(anon, phone);
    db.prepare('DELETE FROM wallet_sessions WHERE phone = ?').run(phone);
    db.prepare('DELETE FROM user_pins WHERE phone = ?').run(phone);
  })();
  console.log(`[wallet] compte supprimé ${anon}`);
  res.json({ ok: true });
});

// Where agents send USDT to recharge their provision. Served by /agent/me so a
// change here doesn't need a new APK. Nothing watches these addresses: Tarik
// checks the payment, then loads the provision by hand on /gestion.
const AGENT_PAYMENT_ADDRESSES = [
  { network: 'Polygon', token: 'USDT', address: '0x41A5720eD1e0817A036400a9B8c91d8F2534cF75' },
  { network: 'Solana', token: 'USDT', address: 'EMkTvBWXX2BRPdYf3X9TW6DgSDTW7EWQ2s8aoJzHzjZv' },
];

// GET /agent/me → who am I, my prepaid provision, what I can still credit
app.get('/agent/me', requireAgent, (req, res) => {
  const out = agentOutstandingCents(req.agent.id);            // credited - paid
  res.json({ id: req.agent.id, name: req.agent.name, provisionUsd: fromCents(-out),
             outstandingUsd: fromCents(Math.max(0, out)),
             maxOutstandingUsd: fromCents(req.agent.max_outstanding_cents),
             availableUsd: fromCents(Math.max(0, req.agent.max_outstanding_cents - out)),
             paymentAddresses: AGENT_PAYMENT_ADDRESSES });
});

// POST /agent/wallet/credit { phone, amountUsd, dzd?, ref?, idempotencyKey }
// The agent received dinars (BaridiMob) and credits the client in USD.
app.post('/agent/wallet/credit', requireAgent, (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const cents = toCents(req.body?.amountUsd);
  const idem  = String(req.body?.idempotencyKey || '').trim();
  const dzd   = req.body?.dzd != null ? parseInt(req.body.dzd, 10) : null;
  if (!phone) return res.status(400).json({ error: 'phone requis' });
  if (!cents) return res.status(400).json({ error: 'amountUsd invalide (ex. 25 ou 25.50)' });
  if (cents > AGENT_CREDIT_MAX_CENTS) {
    return res.status(400).json({ error: `Maximum ${fromCents(AGENT_CREDIT_MAX_CENTS)} $ par crédit` });
  }
  if (idem.length < 8) return res.status(400).json({ error: 'idempotencyKey requis (8 caractères min.)' });
  // Credit only a phone whose owner can log in: a typo in the number would
  // otherwise park money on a wallet nobody can open.
  const u = db.prepare('SELECT verified FROM user_pins WHERE phone = ?').get(phone);
  if (!u || !u.verified) {
    return res.status(409).json({ error: "Ce client n'a pas encore activé Tchipa (PIN + email). Crédit refusé." });
  }
  // Ceiling check is outside walletApply, so an idempotent replay is let through first.
  const prev = db.prepare('SELECT * FROM wallet_ledger WHERE idem_key = ?').get(`agent:${req.agent.id}:${idem}`);
  if (!prev && agentOutstandingCents(req.agent.id) + cents > req.agent.max_outstanding_cents) {
    return res.status(403).json({ error: 'Provision insuffisante : recharge ta provision auprès de Tchipa.',
                                  availableUsd: fromCents(Math.max(0, req.agent.max_outstanding_cents
                                                                  - agentOutstandingCents(req.agent.id))) });
  }
  try {
    const { row, replay } = walletApply({ phone, deltaCents: cents, kind: 'agent_credit', agentId: req.agent.id,
      ref: req.body?.ref ? String(req.body.ref).slice(0, 80) : null, dzd: Number.isFinite(dzd) ? dzd : null,
      idemKey: `agent:${req.agent.id}:${idem}` });
    if (!replay) console.log(`[wallet] agent ${req.agent.id} credite ${fromCents(cents)} $ -> ${phone}`);
    res.json({ ok: true, replay, entry: ledgerView(row) });
  } catch (e) {
    if (e.code === 'IDEM_CONFLICT') return res.status(409).json({ error: 'Clé déjà utilisée pour une autre opération' });
    console.error('[wallet] credit:', e.message);
    res.status(500).json({ error: 'Erreur interne' });
  }
});

// GET /agent/credits → my last 100 credits
app.get('/agent/credits', requireAgent, (req, res) => {
  const rows = db.prepare(`SELECT * FROM wallet_ledger WHERE agent_id = ? AND kind = 'agent_credit'
                           ORDER BY id DESC LIMIT 100`).all(req.agent.id);
  res.json({ credits: rows.map(r => ({ ...ledgerView(r), phone: r.phone })) });
});

// ── Activation by one-time PIN (agents and managers) ────────────────────────
// Tarik (or a manager) creates the account with a phone number and gets a 4-digit
// PIN; the person types phone + PIN once and their app/browser receives a long
// token it keeps. Issuing a new PIN rotates token_hash to a token nobody knows,
// so a lost/old phone stops working at once. `table` is always a constant.
function issueActivationPin(table, id) {
  const pin = String(randomInt(0, 10000)).padStart(4, '0');
  const salt = randomBytes(16).toString('hex');
  const expires = new Date(Date.now() + AGENT_PIN_TTL_HOURS * 3600e3).toISOString();
  db.prepare(`UPDATE ${table} SET token_hash = ?, invite_pin_hash = ?, invite_pin_salt = ?,
              invite_expires = ?, invite_attempts = 0 WHERE id = ?`)
    .run(sha256(randomBytes(24).toString('hex')), hashPin(pin, salt), salt, expires, id);
  return { pin, expiresAt: expires };
}

// Exchanges phone + PIN for a fresh token. Sends the HTTP error itself and
// returns null on failure.
function activateWithPin(table, prefix, req, res) {
  const phone = normalizePhone(req.body?.phone);
  const pin = String(req.body?.pin ?? '');
  if (!phone || !/^\d{4}$/.test(pin)) { res.status(400).json({ error: 'Numéro et PIN à 4 chiffres requis' }); return null; }
  const a = db.prepare(`SELECT * FROM ${table} WHERE phone = ? AND active = 1 AND invite_pin_hash IS NOT NULL
                        ORDER BY id DESC LIMIT 1`).get(phone);
  if (!a) { res.status(404).json({ error: 'Aucune activation en attente pour ce numéro. Demande un PIN à Tchipa.' }); return null; }
  if (a.invite_attempts >= AGENT_PIN_MAX_ATTEMPTS) {
    res.status(429).json({ error: 'PIN bloqué après trop d\'essais. Demande un nouveau PIN à Tchipa.' }); return null;
  }
  if (new Date(a.invite_expires).getTime() < Date.now()) {
    res.status(410).json({ error: 'PIN expiré. Demande un nouveau PIN à Tchipa.' }); return null;
  }
  if (!verifyPin(pin, a.invite_pin_salt, a.invite_pin_hash)) {
    db.prepare(`UPDATE ${table} SET invite_attempts = invite_attempts + 1 WHERE id = ?`).run(a.id);
    res.status(403).json({ error: 'PIN incorrect',
                           attemptsRemaining: Math.max(0, AGENT_PIN_MAX_ATTEMPTS - a.invite_attempts - 1) });
    return null;
  }
  const token = prefix + randomBytes(24).toString('hex');
  db.prepare(`UPDATE ${table} SET token_hash = ?, invite_pin_hash = NULL, invite_pin_salt = NULL,
              invite_expires = NULL, invite_attempts = 0 WHERE id = ?`).run(sha256(token), a.id);
  console.log(`[${table}] ${a.id} (${a.name}) activé sur un téléphone`);
  return { token, name: a.name };
}

const pendingView = r => r.invite_pin_hash
  ? { pending: true, pinExpired: new Date(r.invite_expires).getTime() < Date.now(),
      pinBlocked: r.invite_attempts >= AGENT_PIN_MAX_ATTEMPTS, pinExpiresAt: r.invite_expires }
  : { pending: false };

// Agent routes accept Tarik's ADMIN_TOKEN or a manager session (Bearer adm_…).
// The global /admin guard lets /admin/agents* through (ADMIN_APP_ROUTES) to here.
function requireAgentAdmin(req, res, next) {
  const given = String(req.get('x-admin-token') || '');
  if (ADMIN_TOKEN.length >= 24 && given.length === ADMIN_TOKEN.length &&
      timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_TOKEN))) {
    req.adminName = 'Tarik'; req.isMaster = true; return next();
  }
  const t = bearer(req);
  const m = t && db.prepare('SELECT id, name FROM admin_users WHERE token_hash = ? AND active = 1').get(sha256(t));
  if (!m) return res.status(401).json({ error: 'Accès gestion refusé' });
  req.adminName = m.name; req.isMaster = false;
  next();
}

// GET /gestion → the agents admin page (Tarik + managers), same origin as the API
app.get('/gestion', (req, res) => res.sendFile(path.join(__dirname, 'gestion.html')));

// POST /manager/activate { phone, pin } → { token, name } for the /gestion page
app.post('/manager/activate', (req, res) => {
  const r = activateWithPin('admin_users', 'adm_', req, res);
  if (r) res.json(r);
});

// GET /manager/me → who is logged in on /gestion
app.get('/manager/me', requireAgentAdmin, (req, res) => res.json({ name: req.adminName, master: req.isMaster }));

// POST /admin/agents { name, phone, maxOutstandingUsd? } → activation PIN (the agt_ token goes to the app)
app.post('/admin/agents', requireAgentAdmin, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const phone = normalizePhone(req.body?.phone);
  if (!name || !phone) return res.status(400).json({ error: 'Nom et téléphone requis' });
  const max = req.body?.maxOutstandingUsd != null ? toCents(req.body.maxOutstandingUsd) : 0;
  if (max === null) return res.status(400).json({ error: 'maxOutstandingUsd invalide' });
  if (max && !req.isMaster) return res.status(403).json({ error: 'Seul Tarik peut accorder un découvert' });
  if (db.prepare('SELECT 1 FROM agents WHERE phone = ? AND active = 1').get(phone)) {
    return res.status(409).json({ error: 'Un agent actif existe déjà avec ce numéro' });
  }
  const info = db.prepare('INSERT INTO agents (name, phone, token_hash, max_outstanding_cents, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(name, phone, sha256(randomBytes(24).toString('hex')), max, req.adminName);
  const { pin, expiresAt } = issueActivationPin('agents', info.lastInsertRowid);
  console.log(`[agents] ${info.lastInsertRowid} (${name}) créé par ${req.adminName}`);
  res.json({ id: info.lastInsertRowid, name, phone, pin, expiresAt,
             note: `Donne ce PIN à l'agent : il l'entre dans l'app avec son numéro ${phone} (valable ${AGENT_PIN_TTL_HOURS} h, une seule fois).` });
});

// POST /admin/agents/:id/pin → new activation PIN (new phone, PIN expired or blocked).
// The agent's current phone is logged out immediately.
app.post('/admin/agents/:id/pin', requireAgentAdmin, (req, res) => {
  const a = db.prepare('SELECT id, name, phone FROM agents WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!a) return res.status(404).json({ error: 'Agent introuvable' });
  if (!a.phone) return res.status(409).json({ error: 'Agent sans téléphone : impossible de lier un PIN' });
  const { pin, expiresAt } = issueActivationPin('agents', a.id);
  console.log(`[agents] ${a.id} (${a.name}) nouveau PIN par ${req.adminName}`);
  res.json({ id: a.id, name: a.name, phone: a.phone, pin, expiresAt });
});

// POST /agent/activate { phone, pin } → { token, name }
// One-time exchange of the activation PIN for the agt_ token, stored by the app.
app.post('/agent/activate', (req, res) => {
  const r = activateWithPin('agents', 'agt_', req, res);
  if (r) res.json(r);
});

// GET /admin/agents → every agent with what they owe
app.get('/admin/agents', requireAgentAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM agents ORDER BY id DESC').all();
  res.json({ agents: rows.map(a => ({ id: a.id, name: a.name, phone: a.phone, active: !!a.active,
    provisionUsd: fromCents(-agentOutstandingCents(a.id)), maxOutstandingUsd: fromCents(a.max_outstanding_cents),
    createdAt: a.created_at, createdBy: a.created_by, ...pendingView(a) })) });
});

// GET /admin/agents/settlements → last 100 provision loads, with who entered them
app.get('/admin/agents/settlements', requireAgentAdmin, (req, res) => {
  const rows = db.prepare(`SELECT s.*, a.name AS agent_name FROM agent_settlements s
                           LEFT JOIN agents a ON a.id = s.agent_id ORDER BY s.id DESC LIMIT 100`).all();
  res.json({ settlements: rows.map(s => ({ id: s.id, agentId: s.agent_id, agentName: s.agent_name,
    amountUsd: fromCents(s.amount_cents), note: s.note, at: s.created_at })) });
});

// POST /admin/agents/:id/provision { amountUsd, note? } → the agent paid: load their provision
// (/settle kept as an alias for the first version of this route). The note keeps who did it.
app.post(['/admin/agents/:id/provision', '/admin/agents/:id/settle'], requireAgentAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const cents = toCents(req.body?.amountUsd);
  const a = db.prepare('SELECT name FROM agents WHERE id = ?').get(id);
  if (!a) return res.status(404).json({ error: 'Agent introuvable' });
  if (!cents) return res.status(400).json({ error: 'Montant invalide' });
  const note = `[${req.adminName}]` + (req.body?.note ? ' ' + String(req.body.note).slice(0, 180) : '');
  db.prepare('INSERT INTO agent_settlements (agent_id, amount_cents, note) VALUES (?, ?, ?)').run(id, cents, note);
  console.log(`[agents] ${id} (${a.name}) provision +${fromCents(cents)} $ par ${req.adminName}`);
  res.json({ ok: true, provisionUsd: fromCents(-agentOutstandingCents(id)) });
});

// POST /admin/agents/:id/active { active: bool } → block / unblock an agent
app.post('/admin/agents/:id/active', requireAgentAdmin, (req, res) => {
  const info = db.prepare('UPDATE agents SET active = ? WHERE id = ?').run(req.body?.active ? 1 : 0, parseInt(req.params.id, 10));
  if (!info.changes) return res.status(404).json({ error: 'Agent introuvable' });
  console.log(`[agents] ${req.params.id} ${req.body?.active ? 'débloqué' : 'bloqué'} par ${req.adminName}`);
  res.json({ ok: true });
});

// Managers (people who run agents in Algeria): only Tarik's ADMIN_TOKEN, via the global /admin guard.
// GET /admin/managers
app.get('/admin/managers', (req, res) => {
  const rows = db.prepare('SELECT * FROM admin_users ORDER BY id DESC').all();
  res.json({ managers: rows.map(m => ({ id: m.id, name: m.name, phone: m.phone, active: !!m.active,
    createdAt: m.created_at, ...pendingView(m) })) });
});

// POST /admin/managers { name, phone } → activation PIN for the /gestion page
app.post('/admin/managers', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const phone = normalizePhone(req.body?.phone);
  if (!name || !phone) return res.status(400).json({ error: 'Nom et téléphone requis' });
  if (db.prepare('SELECT 1 FROM admin_users WHERE phone = ? AND active = 1').get(phone)) {
    return res.status(409).json({ error: 'Un gérant actif existe déjà avec ce numéro' });
  }
  const info = db.prepare('INSERT INTO admin_users (name, phone, token_hash) VALUES (?, ?, ?)')
    .run(name, phone, sha256(randomBytes(24).toString('hex')));
  const { pin, expiresAt } = issueActivationPin('admin_users', info.lastInsertRowid);
  res.json({ id: info.lastInsertRowid, name, phone, pin, expiresAt });
});

// POST /admin/managers/:id/pin → new PIN, logs the manager's current phone out
app.post('/admin/managers/:id/pin', (req, res) => {
  const m = db.prepare('SELECT id, name, phone FROM admin_users WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!m) return res.status(404).json({ error: 'Gérant introuvable' });
  res.json({ id: m.id, name: m.name, phone: m.phone, ...issueActivationPin('admin_users', m.id) });
});

// POST /admin/managers/:id/active { active: bool }
app.post('/admin/managers/:id/active', (req, res) => {
  const info = db.prepare('UPDATE admin_users SET active = ? WHERE id = ?').run(req.body?.active ? 1 : 0, parseInt(req.params.id, 10));
  if (!info.changes) return res.status(404).json({ error: 'Gérant introuvable' });
  res.json({ ok: true });
});

// GET /admin/wallets → every non-empty wallet
app.get('/admin/wallets', (req, res) => {
  const rows = db.prepare('SELECT * FROM wallets WHERE balance_cents > 0 ORDER BY balance_cents DESC').all();
  const total = rows.reduce((s, r) => s + r.balance_cents, 0);
  res.json({ totalUsd: fromCents(total), wallets: rows.map(r => ({ phone: r.phone, balanceUsd: fromCents(r.balance_cents),
                                                                    updatedAt: r.updated_at })) });
});

// POST /admin/wallet/adjust { phone, amountUsd (+/-), note, idempotencyKey } → manual correction
app.post('/admin/wallet/adjust', (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const raw = String(req.body?.amountUsd ?? '').trim();
  const neg = raw.startsWith('-');
  const cents = toCents(neg ? raw.slice(1) : raw);
  const note = String(req.body?.note || '').trim();
  const idem = String(req.body?.idempotencyKey || '').trim();
  if (!phone || !cents || !note || idem.length < 8) {
    return res.status(400).json({ error: 'phone, amountUsd, note et idempotencyKey requis' });
  }
  try {
    const { row, replay } = walletApply({ phone, deltaCents: neg ? -cents : cents, kind: 'adjust', note,
                                          idemKey: `admin:${idem}` });
    res.json({ ok: true, replay, entry: ledgerView(row) });
  } catch (e) {
    if (e.code === 'INSUFFICIENT_FUNDS') return res.status(409).json({ error: 'Solde insuffisant pour ce retrait' });
    if (e.code === 'IDEM_CONFLICT') return res.status(409).json({ error: 'Clé déjà utilisée pour une autre opération' });
    res.status(500).json({ error: 'Erreur interne' });
  }
});

// ---------------------------------------------------------------------------
// SHOP — 1688 clothing catalogue paid with the wallet (2026-09-28)
//
// catalogue.db is built offline by ~/tchipa-boutique/import_catalogue.py (TMAPI)
// and copied next to this file; it is opened READ-ONLY here. Prices shown and
// charged always come from it: the app sends product + variant, never a price.
// Each 1688 variant (colour x size) has its own price — vendors hide a cheap
// accessory among the variants to advertise a bait price, so we never charge
// "the product price", only the chosen variant's.
// ---------------------------------------------------------------------------
const CATALOGUE_PATH = path.join(__dirname, 'catalogue.db');
let catalogue = null;
function cat() {
  if (!catalogue && require('fs').existsSync(CATALOGUE_PATH)) {
    catalogue = new Database(CATALOGUE_PATH, { readonly: true });
    // Sheets bought on demand live in orders.db (shop_fiches) so they survive a catalogue copy.
    catalogue.prepare('ATTACH DATABASE ? AS o').run(DB_PATH);
  }
  return catalogue;
}
const SHOP_CATEGORIES = ['Femme', 'Homme', 'Hijab', 'Abaya', 'Ados', 'Enfants', 'Bijoux'];   // Ados: 12-16 ans (2026-11-06) ; Bijoux (2026-11-09)
// Nothing above this "from" price is listed (Tarik 2026-11-06: 150 $ wool coats don't sell in DZ).
// The catalogue copy is also pruned at build time; this catches exact sheet prices above the cap.
const SHOP_PRICE_MAX = 100;
const SHOP_NO_CAP = ['Bijoux'];   // diamonds / moissanite stay listed whatever the price (Tarik 2026-11-09)
// Products pulled from the shop entirely (listings, search, sheet, orders) —
// photos not acceptable for a family audience in Algeria.
const SHOP_HIDDEN_ITEMS = [
  564750788956,   // short de compression : best-seller, so it was the Homme cover + first "meilleure vente"
];
// Hand-picked category covers ("Catégorie" or "Catégorie/Sous-catégorie" → item_id).
// Without one, the cover is the best seller whose title doesn't match SHOP_COVER_SKIP.
const SHOP_COVERS = {
  'Homme': 674751419567,             // doudoune à capuche
  'Homme/Pantalons': 685481482336,   // pantalon doublé polaire
};
const SHOP_COVER_SKIP = /compression|cale[cç]on|boxer|slip|culotte|lingerie|soutien|string|bikini|maillot de bain|sous-v[eê]tement|underwear|brief|panties|thong|legging|collant/i;
const SHOP_PAGE = 20;
const SHOP_MAX_QTY = 10;
const SHOP_STATUSES = ['payee', 'achetee', 'entrepot', 'expediee', 'livree', 'annulee'];

db.exec(`
  CREATE TABLE IF NOT EXISTS shop_orders (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    phone        TEXT NOT NULL,
    total_cents  INTEGER NOT NULL,
    status       TEXT NOT NULL DEFAULT 'payee',
    full_name    TEXT NOT NULL,
    contact_phone TEXT NOT NULL,
    wilaya       TEXT NOT NULL,
    commune      TEXT,
    address      TEXT,
    tracking     TEXT,
    admin_note   TEXT,
    idem_key     TEXT UNIQUE,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_shop_orders_phone ON shop_orders(phone, id);
  CREATE TABLE IF NOT EXISTS shop_order_items (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id        INTEGER NOT NULL,
    item_id         INTEGER NOT NULL,          -- 1688 offer id
    title           TEXT,
    image           TEXT,
    variant         TEXT NOT NULL,             -- 1688 props_names, e.g. "Color:Black;Size:L"
    qty             INTEGER NOT NULL,
    unit_cents      INTEGER NOT NULL,          -- client price charged
    cost_cents      INTEGER,                   -- our cost (1688 + agent + freight), for margin
    url_1688        TEXT
  );
`);
// Sourcing for the China agent (2026-11-06): the exact 1688 variant in Chinese, fetched once per ordered line.
{
  const have = new Set(db.prepare('PRAGMA table_info(shop_order_items)').all().map(c => c.name));
  for (const [c, t] of [['sku_id', 'TEXT'], ['props_ids', 'TEXT'], ['title_cn', 'TEXT'], ['variant_cn', 'TEXT'],
                        ['sku_image', 'TEXT'], ['price_cny', 'REAL']]) {
    if (!have.has(c)) db.exec(`ALTER TABLE shop_order_items ADD COLUMN ${c} ${t}`);
  }
}

// ---------------------------------------------------------------------------
// Vitrine large (2026-10-12): rows with estime = 1 come from 1688 SEARCH pages only
// (~1 TMAPI credit per product instead of 20): photo, Chinese title, sales and a
// price "from" ESTIMATED with a prudent weight (~/tchipa-boutique/import_vitrine.py).
// The full sheet (variants, real weight, stock) is bought from TMAPI the first time
// someone opens the product and kept in shop_fiches; from then on its exact price
// replaces the estimate everywhere (list, sheet, order). Unsellable products found
// that way (sold out, sold by lots, no weight) are hidden from the list for everyone.
// Price formula = prix() in ~/tchipa-boutique/echantillon.py — keep both in sync.
// ---------------------------------------------------------------------------
const TMAPI_ITEM_URL = 'http://api.tmapi.top/1688/item_detail';
const SHOP_FRET_USD_KG = 17.0;         // freight to Algeria, customs included (Tarik 2026-11-06; was 10)
const SHOP_COMMISSION_AGENT = 0.10;
const SHOP_MARGE = 0.25;
const SHOP_POIDS_MIN_KG = 0.10;
// Max believable package weight (kg) per "category/sub-category" (else per category). Some 1688 sellers
// type 2-6 kg for a child's T-shirt set: at 17 $/kg that alone made a 46 $ "débardeur + short" (2026-11-28).
// ~p97 of the 7 748 full sheets, rounded up; above it the weight is taken as a typo. Bags, accessories and
// jewellery are not capped. Keep in sync with POIDS_MAX in ~/tchipa-boutique/echantillon.py.
const SHOP_POIDS_MAX = {
  'Enfants/Bébé': 0.6, 'Enfants/Fille': 0.9, 'Enfants/Garçon': 0.9, 'Enfants/Fille & garçon': 0.9,
  'Enfants/Pyjamas': 0.7, 'Enfants/Chaussures': 1.0, 'Enfants/Vestes & manteaux': 1.3,
  'Femme/Hauts & T-shirts': 0.5, 'Femme/Chemises & blouses': 0.5, 'Femme/Jupes': 0.7, 'Femme/Robes': 1.0,
  'Femme/Robes de soirée & mariage': 1.5, 'Femme/Pulls & gilets': 1.0, 'Femme/Pantalons & jeans': 1.0,
  'Femme/Ensembles': 1.2, 'Femme/Pyjamas': 1.0, 'Femme/Vestes & manteaux': 1.6, 'Femme/Chaussures': 1.3,
  'Homme/T-shirts': 0.7, 'Homme/Polos': 0.7, 'Homme/Chemises': 0.7, 'Homme/Shorts': 0.7, 'Homme/Qamis': 1.0,
  'Homme/Sweats & pulls': 1.0, 'Homme/Pantalons': 1.1, 'Homme/Jeans': 1.2, 'Homme/Ensembles': 1.3,
  'Homme/Pyjamas': 1.1, 'Homme/Costumes': 1.5, 'Homme/Vestes & manteaux': 1.8, 'Homme/Chaussures': 1.6,
  'Homme/Babouches & sandales': 1.0,
  'Ados/T-shirts & chemises': 0.7, 'Ados/Robes & jupes': 0.9, 'Ados/Sweats & pulls': 1.0,
  'Ados/Pantalons & jeans': 1.0, 'Ados/Ensembles': 1.2, 'Ados/Pyjamas': 0.9, 'Ados/Vestes & manteaux': 1.5,
  'Ados/Chaussures': 1.3,
  'Hijab/Hijabs': 0.35, 'Hijab/Bonnets sous-hijab': 0.25, 'Abaya/Abayas': 1.3,
  'Photo': 2.0,   // products found by photo search (any category): coat-level cap
};
const poidsMaxFor = (cat, sub) => SHOP_POIDS_MAX[`${cat}/${sub}`] ?? SHOP_POIDS_MAX[cat] ?? Infinity;
const FICHE_MAX_AGE_DAYS = 30;         // older sheets are bought again on open (price/stock drift)
const FICHE_DAILY_MAX = 1500;          // new sheets per day (x 20 credits) — caps a scraping bot
const FICHE_IP_HOURLY = 120;           // new sheets per IP per hour (40 blocked a whole home wifi, 2026-11-09)
const TMAPI_PARALLEL = 3;              // TMAPI limit: 3 calls/s, a sheet takes 2-3 s
const CNY_USD_FALLBACK = 0.14;
// 1688 sellers asking 2 pieces minimum (MOQ 2): sold as "Lot de 2" at the price of 2 (Tarik 2026-11-09).
// Above SHOP_LOT_MAX the product stays unavailable.
const SHOP_LOT_MAX = 2;

db.exec(`
  CREATE TABLE IF NOT EXISTS shop_fiches (
    item_id        INTEGER PRIMARY KEY,
    status         TEXT NOT NULL,          -- 'ok' | 'indispo'
    titre_en       TEXT,
    images         TEXT,
    video          TEXT,
    variantes      TEXT,
    variantes_prix TEXT,
    poids_kg       REAL,
    prix_des_usd   REAL,
    prix_max_usd   REAL,
    stock          INTEGER,
    fetched_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

{
  const have = new Set(db.prepare('PRAGMA table_info(shop_fiches)').all().map(c => c.name));
  if (!have.has('lot')) db.exec('ALTER TABLE shop_fiches ADD COLUMN lot INTEGER');
  const haveItems = new Set(db.prepare('PRAGMA table_info(shop_order_items)').all().map(c => c.name));
  if (!haveItems.has('lot')) db.exec('ALTER TABLE shop_order_items ADD COLUMN lot INTEGER');   // pieces per unit sold
}

// Freight rate change → re-price the sheets already bought (each variant keeps its
// fret_usd, so no TMAPI call is needed). Runs once per rate; shop_meta remembers it.
db.exec(`CREATE TABLE IF NOT EXISTS shop_meta (k TEXT PRIMARY KEY, v TEXT)`);
(function repriceSheetsForFreight() {
  const row = db.prepare(`SELECT v FROM shop_meta WHERE k = 'fret_usd_kg'`).get();
  const old = row ? parseFloat(row.v) : 10.0;     // sheets bought before this code used 10 $/kg
  if (old === SHOP_FRET_USD_KG) return;
  const r2 = x => Math.round(x * 100) / 100;
  const upd = db.prepare(`UPDATE shop_fiches SET variantes_prix = ?, prix_des_usd = ?, prix_max_usd = ? WHERE item_id = ?`);
  let n = 0;
  db.transaction(() => {
    for (const f of db.prepare(`SELECT item_id, variantes_prix FROM shop_fiches WHERE status = 'ok'`).all()) {
      const vp = JSON.parse(f.variantes_prix || '[]').map(v => {
        const fret = r2(v.fret_usd * SHOP_FRET_USD_KG / old);
        const revient = r2(v.revient_usd + fret - v.fret_usd);
        return { ...v, fret_usd: fret, revient_usd: revient, prix_client_usd: r2(revient * (1 + SHOP_MARGE)) };
      });
      if (!vp.length) continue;
      const px = vp.map(v => v.prix_client_usd).sort((a, b) => a - b);
      const ref = px[Math.floor(px.length / 2)];
      upd.run(JSON.stringify(vp), Math.min(...px.filter(x => x >= ref / 3)), px[px.length - 1], f.item_id);
      n++;
    }
    db.prepare(`INSERT OR REPLACE INTO shop_meta (k, v) VALUES ('fret_usd_kg', ?)`).run(String(SHOP_FRET_USD_KG));
  })();
  console.log(`[shop] fret ${old} -> ${SHOP_FRET_USD_KG} $/kg : ${n} fiches re-tarifees`);
})();

// Sheets of jewellery / accessories marked 'indispo' before SHEET_MIN_WEIGHT existed: forget them once,
// they are bought again (with the right weight rule) on the next open.
(function forgetLightIndispo() {
  const key = 'indispo_legers_oublies';
  if (!cat() || db.prepare('SELECT 1 FROM shop_meta WHERE k = ?').get(key)) return;
  const ids = cat().prepare(`SELECT f.item_id FROM o.shop_fiches f JOIN produits p ON p.item_id = f.item_id
                             WHERE f.status = 'indispo' AND (p.categorie = 'Bijoux' OR p.sous_categorie = 'Accessoires')`)
    .all().map(r => r.item_id);
  const del = db.prepare('DELETE FROM shop_fiches WHERE item_id = ?');
  db.transaction(() => ids.forEach(i => del.run(i)))();
  const n = ids.length;
  db.prepare('INSERT OR REPLACE INTO shop_meta (k, v) VALUES (?, ?)').run(key, new Date().toISOString());
  console.log(`[shop] ${n} fiches bijoux/accessoires 'indispo' oubliees (poids leger accepte)`);
})();

// Lots de 2 (2026-11-09): every sheet marked 'indispo' so far is forgotten once — MOQ-2 products become
// "Lot de 2", the really sold-out ones are found again (and hidden) when someone opens them.
(function forgetIndispoForLots() {
  const key = 'indispo_lot2_oublies';
  if (db.prepare('SELECT 1 FROM shop_meta WHERE k = ?').get(key)) return;
  const n = db.prepare(`DELETE FROM shop_fiches WHERE status = 'indispo'`).run().changes;
  db.prepare('INSERT OR REPLACE INTO shop_meta (k, v) VALUES (?, ?)').run(key, new Date().toISOString());
  console.log(`[shop] ${n} fiches 'indispo' oubliees (lots de 2)`);
})();

// SHOP_POIDS_MAX (2026-11-28): sheets bought before it keep a seller's absurd weight → cap the freight of each
// variant once (fret_usd is stored, so no TMAPI call), same rule as sheetFromTmapi.
(function capSheetWeights() {
  const key = 'poids_plafonnes_v1';
  if (!cat() || db.prepare('SELECT 1 FROM shop_meta WHERE k = ?').get(key)) return;
  const r2 = x => Math.round(x * 100) / 100;
  const rows = cat().prepare(`SELECT f.item_id, f.variantes_prix, f.poids_kg, p.categorie, p.sous_categorie
                              FROM o.shop_fiches f JOIN produits p ON p.item_id = f.item_id WHERE f.status = 'ok'`).all();
  const upd = db.prepare(`UPDATE shop_fiches SET variantes_prix = ?, prix_des_usd = ?, prix_max_usd = ?, poids_kg = ?
                          WHERE item_id = ?`);
  let n = 0;
  db.transaction(() => {
    for (const f of rows) {
      const cap = poidsMaxFor(f.categorie, f.sous_categorie);
      if (!Number.isFinite(cap)) continue;
      let changed = false;
      const vp = JSON.parse(f.variantes_prix || '[]').map(v => {
        const maxFret = r2(Math.max(cap * (v.lot || 1), SHOP_POIDS_MIN_KG) * SHOP_FRET_USD_KG);
        if (!(v.fret_usd > maxFret + 0.01)) return v;
        changed = true;
        const revient = r2(v.revient_usd - v.fret_usd + maxFret);
        return { ...v, fret_usd: maxFret, revient_usd: revient, prix_client_usd: r2(revient * (1 + SHOP_MARGE)) };
      });
      if (!changed) continue;
      const px = vp.map(v => v.prix_client_usd).sort((a, b) => a - b);
      const ref = px[Math.floor(px.length / 2)];
      upd.run(JSON.stringify(vp), Math.min(...px.filter(x => x >= ref / 3)), px[px.length - 1],
              Math.min(f.poids_kg || 0, cap), f.item_id);
      n++;
    }
    db.prepare('INSERT OR REPLACE INTO shop_meta (k, v) VALUES (?, ?)').run(key, new Date().toISOString());
  })();
  console.log(`[shop] poids plafonne sur ${n} fiches achetees`);
})();

function productRow(id) {
  if (SHOP_HIDDEN_ITEMS.includes(id)) return undefined;
  let p = cat() && cat().prepare('SELECT * FROM produits WHERE item_id = ?').get(id);
  if (!p) p = lensRow(id);             // found by photo search, outside the catalogue
  if (!p || !p.estime) return p;
  const f = db.prepare('SELECT * FROM shop_fiches WHERE item_id = ?').get(id) || null;
  if (!f || f.status !== 'ok') return { ...p, fiche: f, variantes_prix: null };
  const { item_id, status, fetched_at, ...sheet } = f;
  return { ...p, ...sheet, fiche: f };
}
// Words Algerian clients don't know (Tarik 2026-11-09). Moissanite is NOT a diamond (selling it as one
// is misleading): it becomes "simili-diamant"; lab-grown diamonds are real diamonds: "diamant industriel".
// Display only — variant names sent back with orders stay raw.
const relabel = t => t == null ? t : String(t)
  .replace(/(?:diamants?\s+)?moissanites?(?:\s+diamonds?)?/gi, 'simili-diamant')
  .replace(/diamants?\s+(?:de\s+laboratoire|synth[ée]tiques?|cultiv[ée]s?)(?:\s+synth[ée]tiques?)?|lab[- ]?grown\s+diamonds?|laboratory\s+diamonds?|cvd\s+diamonds?/gi,
           'diamant industriel')
  .replace(/^./, c => c.toUpperCase());
function productTitle(p) { return (p.lot > 1 ? `Lot de ${p.lot} · ` : '') + relabel(p.titre_fr || p.titre_en || p.titre_cn); }

let cnyUsd = { rate: CNY_USD_FALLBACK, at: 0 };
async function cnyToUsd() {
  if (Date.now() - cnyUsd.at > 12 * 3600_000) {
    cnyUsd.at = Date.now();            // also on failure: keep the last rate, retry in 12 h
    try {
      const r = await fetch('https://open.er-api.com/v6/latest/CNY', { signal: AbortSignal.timeout(10_000) });
      const rate = (await r.json())?.rates?.USD;
      if (rate > 0) cnyUsd.rate = rate;
    } catch (e) { console.error('[shop] taux CNY:', e.message); }
  }
  return cnyUsd.rate;
}

function shopPrice(cny, fraisCn, poids, fx) {
  const r2 = x => Math.round(x * 100) / 100;
  const achat = (cny + fraisCn) * fx;
  const fret = Math.max(poids, SHOP_POIDS_MIN_KG) * SHOP_FRET_USD_KG;
  const revient = achat * (1 + SHOP_COMMISSION_AGENT) + fret;
  return { achat_usd: r2(achat), fret_usd: r2(fret), revient_usd: r2(revient),
           prix_client_usd: r2(revient * (1 + SHOP_MARGE)) };
}

// TMAPI item_detail -> shop_fiches row (same filters as echantillon.fiche()).
// Minimum 1688 package weight for a sheet to be trusted: below it a garment has no real weight.
// Jewellery (2-8 g) and small accessories (hair clips, gloves) are genuinely that light (2026-11-09:
// almost every ring was shown "no longer available"). The price still uses SHOP_POIDS_MIN_KG.
const SHEET_MIN_WEIGHT = { Bijoux: 0.001, Accessoires: 0.001 };   // by category, or by sub-category
const SHEET_MIN_WEIGHT_DEFAULT = 0.05;
function sheetFromTmapi(d, fx, cat, sub) {
  const tp = d.tiered_price_info || {};
  const firstTier = (tp.prices || [])[0]?.beginAmount;
  // Minimum pieces asked by the seller (moq, first tier): 1 = by unit, 2 = sold here as a lot of 2.
  const lot = Math.max(1, ...[d.moq, tp.begin_num, firstTier].map(x => parseInt(x, 10) || 1));
  const byUnit = lot <= SHOP_LOT_MAX;
  const skus = (d.skus || []).filter(s => s.stock && s.sale_price);
  const cap = poidsMaxFor(cat, sub);
  const poidsMax = Math.max(0, ...skus.map(s => s.package_info?.weight || 0));
  const minW = SHEET_MIN_WEIGHT[cat] ?? SHEET_MIN_WEIGHT[sub] ?? SHEET_MIN_WEIGHT_DEFAULT;
  if (d.is_sold_out || !d.stock || !byUnit || !skus.length || poidsMax < minW) return { status: 'indispo' };
  const fraisCn = parseFloat(d.delivery_info?.delivery_fee) || 0;
  // sku / ids = 1688 skuid + props_ids: identical in the Chinese sheet, so the China agent sees the exact variant.
  const vp = skus.map(s => ({ nom: s.props_names, stock: s.stock, sku: s.skuid || null, ids: s.props_ids || null,
    ...(lot > 1 ? { lot } : {}),
    ...shopPrice(lot * parseFloat(s.sale_price), fraisCn, lot * Math.min(s.package_info?.weight || poidsMax, cap), fx) }));
  // A cheap "accessory" variant (5 ¥ crown on a 49 ¥ dress) stays buyable but is not the "from" price.
  const px = vp.map(v => v.prix_client_usd).sort((a, b) => a - b);
  const ref = px[Math.floor(px.length / 2)];
  return {
    status: 'ok', titre_en: d.title, images: JSON.stringify((d.main_imgs || []).slice(0, 5)),
    video: d.video_url || null,
    variantes: JSON.stringify(Object.fromEntries((d.sku_props || []).map(v => [v.prop_name, v.values.map(x => x.name)]))),
    variantes_prix: JSON.stringify(vp), poids_kg: Math.min(poidsMax, cap), lot: lot > 1 ? lot : null,
    prix_des_usd: Math.min(...px.filter(x => x >= ref / 3)), prix_max_usd: px[px.length - 1], stock: d.stock,
  };
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }
const sheetInflight = new Map();       // item_id -> Promise (two clients opening it = one purchase)
const sheetIpHits = new Map();         // ip -> timestamps of sheets bought in the last hour
let sheetDay = '', sheetDayCount = 0, tmapiActive = 0;
const tmapiWaiters = [];

async function tmapiSlot(fn) {
  while (tmapiActive >= TMAPI_PARALLEL) await new Promise(r => tmapiWaiters.push(r));
  tmapiActive++;
  try { return await fn(); } finally { tmapiActive--; tmapiWaiters.shift()?.(); }
}

// Raw 1688 sheet (TMAPI item_detail, English) for SnapFox, which prices and caches it itself
// (sf_sheets). Throws an Error with .status on failure; 404 = removed from 1688.
async function tmapiItem(id) {
  if (!process.env.TMAPI_KEY) throw httpError(503, 'sheet unavailable');
  return tmapiSlot(async () => {
    const r = await fetch(`${TMAPI_ITEM_URL}?${new URLSearchParams({ item_id: String(id), language: 'en' })}`,
      { headers: { apikey: process.env.TMAPI_KEY }, signal: AbortSignal.timeout(40_000) });
    const j = await r.json();
    if (j?.code === 200 && j.data) return j.data;
    if (j?.code === 404) throw httpError(404, 'this offer was removed from 1688');
    console.error('[snapfox] TMAPI item', id, j?.code, j?.msg || j?.message);
    throw httpError(503, '1688 sheet unavailable, try again in a moment');
  });
}

function buySheet(id, ip, cat, sub) {
  if (sheetInflight.has(id)) return sheetInflight.get(id);
  if (!process.env.TMAPI_KEY) return Promise.reject(httpError(503, 'Fiche indisponible pour le moment'));
  const day = new Date().toISOString().slice(0, 10);
  if (day !== sheetDay) { sheetDay = day; sheetDayCount = 0; }
  const hits = (sheetIpHits.get(ip) || []).filter(t => Date.now() - t < 3600_000);
  if (sheetDayCount >= FICHE_DAILY_MAX || hits.length >= FICHE_IP_HOURLY) {
    return Promise.reject(httpError(429, 'Trop de demandes, réessayez plus tard'));
  }
  sheetDayCount++;
  sheetIpHits.set(ip, [...hits, Date.now()]);
  const job = tmapiSlot(async () => {
    const fx = await cnyToUsd();
    const url = `${TMAPI_ITEM_URL}?${new URLSearchParams({ item_id: String(id), language: 'en' })}`;
    let j = null;
    try {
      const r = await fetch(url, { headers: { apikey: process.env.TMAPI_KEY }, signal: AbortSignal.timeout(40_000) });
      j = await r.json();
    } catch (e) { console.error('[shop] TMAPI', id, e.message); }
    let sheet;
    if (j?.code === 200 && j.data) sheet = sheetFromTmapi(j.data, fx, cat, sub);
    else if (j?.code === 404) sheet = { status: 'indispo' };               // removed from 1688
    else {
      console.error('[shop] TMAPI', id, j?.code, j?.msg || j?.message);  // 439 = credits exhausted
      throw httpError(503, 'Fiche indisponible pour le moment, réessayez dans un instant');
    }
    const cols = ['item_id', ...Object.keys(sheet), 'fetched_at'];
    db.prepare(`INSERT OR REPLACE INTO shop_fiches (${cols.join(', ')})
                VALUES (${cols.map(c => c === 'fetched_at' ? "datetime('now')" : '@' + c).join(', ')})`)
      .run({ item_id: id, ...sheet });
    console.log(`[shop] fiche ${id} achetée : ${sheet.status}${sheet.prix_des_usd ? ' dès ' + sheet.prix_des_usd + ' $' : ''}`);
  }).finally(() => sheetInflight.delete(id));
  sheetInflight.set(id, job);
  return job;
}

function sheetIsFresh(f) {
  return f && (f.status !== 'ok' || Date.now() - Date.parse(f.fetched_at + 'Z') < FICHE_MAX_AGE_DAYS * 86400_000);
}
function parseVariant(name) {
  // "Color:White leopard print;Size:L" -> { Color: 'White leopard print', Size: 'L' }
  const o = {};
  for (const part of String(name || '').split(';')) {
    const i = part.indexOf(':');
    if (i > 0) o[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return o;
}
// Vitrine price still ESTIMATED (sheet never bought): the 1688 search page gives no weight, so
// import_vitrine.py priced it with a prudent ~p90 weight. Measured 2026-11-08 on 500 bought sheets:
// the exact price was LOWER in 93 % of cases (median -42 %, -10.6 $) — the "price difference" clients
// see when they open a product. SHOP_ESTIMATE_FACTOR pulls the estimate down per category to ~p85 of
// exact/estimate (so the exact price stays <= the list price for ~85-90 % of products); the app shows
// these prices with "≈" and the exact price replaces them as soon as the sheet is bought.
const SHOP_ESTIMATE_FACTOR = { Femme: 0.85, Homme: 1.0, Hijab: 0.8, Abaya: 0.95, Ados: 1.0, Enfants: 0.85 };
const isEstimated = p => !!p.estime && p.f_des == null && p.fiche?.status !== 'ok';
const estimatedPrice = (p, x) => x == null ? x : Math.round(x * (SHOP_ESTIMATE_FACTOR[p.categorie] ?? 1) * 100) / 100;
const productCard = p => {
  const est = isEstimated(p);
  return {
    id: p.item_id, title: productTitle(p), category: p.categorie, sub: p.sous_categorie || null,
    image: (JSON.parse(p.images || '[]')[0]) || null,
    priceFrom: est ? estimatedPrice(p, p.prix_des_usd) : (p.f_des ?? p.prix_des_usd),
    priceTo: est ? estimatedPrice(p, p.prix_max_usd) : (p.f_max ?? p.prix_max_usd),
    estimated: est, sold: p.ventes_n || 0,
  };
};
// Sub-categories (sous_categorie) and 1688 sales (ventes_n) are computed offline by
// ~/tchipa-boutique/classer.py. Older catalogue files may lack them: checked once.
let catHasSubs = null;
function hasSubs() {
  if (catHasSubs === null && cat()) {
    catHasSubs = cat().prepare('PRAGMA table_info(produits)').all().some(c => c.name === 'sous_categorie');
  }
  return !!catHasSubs;
}
const SHOP_MIN_SUB = 12;   // smaller sub-categories stay reachable under "Tout"
// Exact once the sheet was bought, else the estimate x SHOP_ESTIMATE_FACTOR (same as productCard).
const SHOP_PRICE = `COALESCE(f.prix_des_usd, CASE WHEN p.estime = 1 THEN ROUND(p.prix_des_usd * CASE p.categorie ${
  Object.entries(SHOP_ESTIMATE_FACTOR).map(([c, k]) => `WHEN '${c}' THEN ${k}`).join(' ')} ELSE 1 END, 2)
  ELSE p.prix_des_usd END)`;
const SHOP_SORTS = {
  pop: 'p.ventes_n DESC, p.rowid', price_asc: `${SHOP_PRICE} ASC, p.rowid`, price_desc: `${SHOP_PRICE} DESC, p.rowid`,
};

// GET /shop/categories → [{name, count, image, subs:[{name, count, image}]}]
app.get('/shop/categories', (req, res) => {
  if (!cat()) return res.json({ categories: [] });
  const counts = Object.fromEntries(cat().prepare('SELECT categorie c, COUNT(*) n FROM produits GROUP BY 1').all()
                                      .map(r => [r.c, r.n]));
  const firstImage = r => (r && JSON.parse(r.images || '[]')[0]) || null;
  const cover = (key, where, args) => {
    if (SHOP_COVERS[key]) {
      const img = firstImage(cat().prepare('SELECT images FROM produits WHERE item_id = ?').get(SHOP_COVERS[key]));
      if (img) return img;
    }
    const rows = cat().prepare(`SELECT item_id, images, titre_fr, titre_en FROM produits WHERE ${where}
                                ORDER BY ${hasSubs() ? 'ventes_n DESC' : 'rowid'} LIMIT 30`).all(...args);
    const ok = rows.find(r => !SHOP_HIDDEN_ITEMS.includes(r.item_id)
                              && !SHOP_COVER_SKIP.test(`${r.titre_fr || ''} ${r.titre_en || ''}`));
    return firstImage(ok || rows[0]);
  };
  res.json({ categories: SHOP_CATEGORIES.filter(c => counts[c]).map(c => ({
    name: c, count: counts[c], image: cover(c, 'categorie = ?', [c]),
    subs: hasSubs()
      ? cat().prepare(`SELECT sous_categorie s, COUNT(*) n FROM produits WHERE categorie = ? AND sous_categorie IS NOT NULL
                       GROUP BY 1 HAVING n >= ? ORDER BY n DESC`).all(c, SHOP_MIN_SUB)
          .map(r => ({ name: r.s, count: r.n, image: cover(`${c}/${r.s}`, 'categorie = ? AND sous_categorie = ?', [c, r.s]) }))
      : [],
  })) });
});

// GET /shop/products?category=&sub=&q=&sort=pop|price_asc|price_desc&max=&page=1  → 20 per page
app.get('/shop/products', (req, res) => {
  if (!cat()) return res.json({ items: [], hasMore: false });
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const where = ["(f.status IS NULL OR f.status = 'ok')", `p.item_id NOT IN (${SHOP_HIDDEN_ITEMS.join(',') || 0})`], args = [];
  if (req.query.category) { where.push('p.categorie = ?'); args.push(String(req.query.category)); }
  if (req.query.sub && hasSubs()) { where.push('p.sous_categorie = ?'); args.push(String(req.query.sub)); }
  const max = Math.min(parseFloat(req.query.max) || SHOP_PRICE_MAX, SHOP_PRICE_MAX);
  if (req.query.max) { where.push(`${SHOP_PRICE} <= ?`); args.push(max); }   // client's own filter: everywhere
  else { where.push(`(p.categorie IN (${SHOP_NO_CAP.map(() => '?').join(',')}) OR ${SHOP_PRICE} <= ?)`); args.push(...SHOP_NO_CAP, max); }
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q) {
    for (const w of q.split(/\s+/).slice(0, 5)) {
      where.push('(p.titre_fr LIKE ? OR p.titre_en LIKE ?)'); args.push(`%${w}%`, `%${w}%`);
    }
  }
  const order = hasSubs() ? (SHOP_SORTS[req.query.sort] || SHOP_SORTS.pop) : 'p.rowid';
  const rows = cat().prepare(`SELECT p.*, f.prix_des_usd AS f_des, f.prix_max_usd AS f_max, f.lot AS lot
                              FROM produits p LEFT JOIN o.shop_fiches f ON f.item_id = p.item_id
                              WHERE ${where.join(' AND ')}
                              ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, SHOP_PAGE + 1, (page - 1) * SHOP_PAGE);
  res.json({ items: rows.slice(0, SHOP_PAGE).map(productCard), hasMore: rows.length > SHOP_PAGE, page });
});

// GET /shop/products/:id → full sheet with every variant and its price
// (vitrine products: the sheet is bought from TMAPI on first open, 2-3 s)
app.get('/shop/products/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  let p = productRow(id);
  if (!p) return res.status(404).json({ error: 'Produit introuvable' });
  if (p.estime && !sheetIsFresh(p.fiche)) {
    try {
      await buySheet(id, req.headers['x-real-ip'] || req.socket.remoteAddress, p.categorie, p.sous_categorie);
      p = productRow(id);
    } catch (e) {
      if (p.fiche?.status !== 'ok') return res.status(e.status || 503).json({ error: e.message });
      // A stale sheet is still better than nothing.
    }
  }
  if (p.estime && p.fiche?.status !== 'ok') {
    return res.status(410).json({ error: "Ce modèle n'est plus disponible" });
  }
  const variants = JSON.parse(p.variantes_prix || '[]').filter(v => v.stock > 0).map(v => ({
    name: v.nom, props: Object.fromEntries(Object.entries(parseVariant(v.nom)).map(([k, x]) => [k, relabel(x)])),
    priceUsd: v.prix_client_usd, stock: v.stock,
  }));
  res.json({ ...productCard(p), images: JSON.parse(p.images || '[]'), video: p.video,
             weightKg: p.poids_kg, titleEn: relabel(p.titre_en),
             options: Object.fromEntries(Object.entries(JSON.parse(p.variantes || '{}')).map(([k, l]) => [k, l.map(relabel)])),
             variants });
});

function priceVariant(p, variantName) {
  const v = JSON.parse(p.variantes_prix || '[]').find(x => x.nom === variantName);
  if (!v || !(v.stock > 0)) return null;
  return { unitCents: Math.round(v.prix_client_usd * 100), costCents: Math.round(v.revient_usd * 100), lot: v.lot || 1,
           skuId: v.sku || null, propsIds: v.ids || null };
}

// POST /shop/orders { items:[{productId, variant, qty}], delivery:{fullName, phone, wilaya, commune?, address?},
//                     idempotencyKey }  (client session) → pays with the wallet
app.post('/shop/orders', requireClient, (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 30) : [];
  const d = req.body?.delivery || {};
  const idem = String(req.body?.idempotencyKey || '').trim();
  if (!items.length) return res.status(400).json({ error: 'Panier vide' });
  if (idem.length < 8) return res.status(400).json({ error: 'idempotencyKey requis' });
  const fullName = String(d.fullName || '').trim(), wilaya = String(d.wilaya || '').trim();
  const contact = String(d.phone || '').trim();
  if (!fullName || !wilaya || !contact) {
    return res.status(400).json({ error: 'Nom, téléphone et wilaya de livraison requis' });
  }
  const lines = [];
  for (const it of items) {
    const qty = parseInt(it.qty, 10);
    if (!(qty >= 1 && qty <= SHOP_MAX_QTY)) return res.status(400).json({ error: `Quantité 1 à ${SHOP_MAX_QTY}` });
    const p = productRow(parseInt(it.productId, 10));
    const pr = p && priceVariant(p, String(it.variant || ''));
    if (!pr) return res.status(409).json({ error: 'Un article n\'est plus disponible', productId: it.productId });
    lines.push({ p, variant: String(it.variant), qty, ...pr });
  }
  const total = lines.reduce((s, l) => s + l.unitCents * l.qty, 0);
  const already = db.prepare('SELECT id FROM shop_orders WHERE idem_key = ?').get(`order:${req.clientPhone}:${idem}`);
  if (already) return res.json({ ok: true, replay: true, orderId: already.id });
  try {
    const orderId = db.transaction(() => {
      const info = db.prepare(`INSERT INTO shop_orders (phone, total_cents, full_name, contact_phone, wilaya, commune,
                                 address, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(req.clientPhone, total, fullName.slice(0, 80), contact.slice(0, 30), wilaya.slice(0, 40),
             String(d.commune || '').slice(0, 60) || null, String(d.address || '').slice(0, 200) || null,
             `order:${req.clientPhone}:${idem}`);
      const oid = info.lastInsertRowid;
      const ins = db.prepare(`INSERT INTO shop_order_items (order_id, item_id, title, image, variant, qty, unit_cents,
                                cost_cents, url_1688, sku_id, props_ids, lot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const l of lines) {
        ins.run(oid, l.p.item_id, productTitle(l.p), JSON.parse(l.p.images || '[]')[0] || null, l.variant, l.qty,
                l.unitCents, l.costCents * l.qty, l.p.url, l.skuId, l.propsIds, l.lot > 1 ? l.lot : null);
      }
      // Throws INSUFFICIENT_FUNDS -> the whole order rolls back.
      walletApply({ phone: req.clientPhone, deltaCents: -total, kind: 'purchase', ref: `commande #${oid}`,
                    idemKey: `purchase:${oid}` });
      return oid;
    })();
    console.log(`[shop] commande #${orderId} ${req.clientPhone} ${fromCents(total)} $`);
    res.json({ ok: true, orderId, totalUsd: fromCents(total), balanceUsd: fromCents(walletBalance(req.clientPhone)) });
  } catch (e) {
    if (e.code === 'INSUFFICIENT_FUNDS') {
      return res.status(402).json({ error: 'Solde insuffisant', totalUsd: fromCents(total),
                                    balanceUsd: fromCents(walletBalance(req.clientPhone)) });
    }
    console.error('[shop] order:', e.message);
    res.status(500).json({ error: 'Erreur interne' });
  }
});

function orderView(o) {
  const items = db.prepare('SELECT * FROM shop_order_items WHERE order_id = ?').all(o.id);
  return { id: o.id, status: o.status, totalUsd: fromCents(o.total_cents), createdAt: o.created_at,
           updatedAt: o.updated_at, tracking: o.tracking, wilaya: o.wilaya,
           items: items.map(i => ({ productId: i.item_id, title: i.title, image: i.image, variant: i.variant,
                                    props: parseVariant(i.variant), qty: i.qty, unitUsd: fromCents(i.unit_cents) })) };
}

// GET /shop/orders (client session) → my orders
app.get('/shop/orders', requireClient, (req, res) => {
  const rows = db.prepare('SELECT * FROM shop_orders WHERE phone = ? ORDER BY id DESC LIMIT 50').all(req.clientPhone);
  res.json({ orders: rows.map(orderView) });
});

// GET /admin/shop/orders?status= → orders to buy, with 1688 links and our cost
app.get('/admin/shop/orders', (req, res) => {
  const st = req.query.status ? String(req.query.status) : null;
  const rows = db.prepare(`SELECT * FROM shop_orders ${st ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 200`)
                 .all(...(st ? [st] : []));
  res.json({ orders: rows.map(o => {
    const items = db.prepare('SELECT * FROM shop_order_items WHERE order_id = ?').all(o.id);
    const cost = items.reduce((s, i) => s + (i.cost_cents || 0), 0);
    return { ...orderView(o), phone: o.phone, fullName: o.full_name, contactPhone: o.contact_phone,
             commune: o.commune, address: o.address, adminNote: o.admin_note,
             costUsd: fromCents(cost), marginUsd: fromCents(o.total_cents - cost),
             links1688: items.map(i => ({ url: i.url_1688, variant: i.variant, qty: i.qty })) };
  }) });
});

// POST /admin/shop/orders/:id/status { status, tracking?, note? } — 'annulee' refunds the wallet
app.post('/admin/shop/orders/:id/status', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const status = String(req.body?.status || '');
  if (!SHOP_STATUSES.includes(status)) return res.status(400).json({ error: 'status: ' + SHOP_STATUSES.join(' | ') });
  const o = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id);
  if (!o) return res.status(404).json({ error: 'Commande introuvable' });
  if (o.status === 'annulee') return res.status(409).json({ error: 'Commande déjà annulée et remboursée' });
  db.transaction(() => {
    db.prepare(`UPDATE shop_orders SET status = ?, tracking = COALESCE(?, tracking), admin_note = COALESCE(?, admin_note),
                updated_at = datetime('now') WHERE id = ?`)
      .run(status, req.body?.tracking ? String(req.body.tracking).slice(0, 80) : null,
           req.body?.note ? String(req.body.note).slice(0, 200) : null, id);
    if (status === 'annulee') {
      walletApply({ phone: o.phone, deltaCents: o.total_cents, kind: 'refund', ref: `commande #${id}`,
                    idemKey: `refund:${id}` });
    }
  })();
  res.json({ ok: true, order: orderView(db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id)) });
});

// ---------------------------------------------------------------------------
// LENS — recherche par photo (2026-12-08). The client sends a screenshot (Instagram/TikTok reseller ad…),
// we look for the same product on 1688 (TMAPI image search) and return it with our price.
// TMAPI only takes an image by public URL (its direct upload was "under maintenance"), so the photo is
// served for a few seconds at /shop/lens-img/<random> on api.tchipa.co.uk (TMAPI refuses plain http)
// and forgotten as soon as convert_url has fetched it. Results go to lens_produits and behave exactly
// like vitrine products (estime = 1): "≈" price from a prudent weight, exact sheet bought on open,
// same sheet / cart / order code. Tested 2026-12-08 on real DZ Insta screenshots: a reposted 1688
// photo or a Shein dress is found (several sellers of the same item); a custom logo only gives lookalikes.
// ---------------------------------------------------------------------------
const LENS_TMAPI = 'http://api.tmapi.top/1688';
const LENS_PUBLIC_BASE = 'https://api.tchipa.co.uk';
const LENS_IMG_MAX = 300 * 1024;       // TMAPI convert_url refuses bigger images
const LENS_RESULTS = 12;
const LENS_POIDS_KG = 1.0;             // prudent weight for the "≈" price (the search page gives none)
const LENS_IP_HOURLY = 15;             // photo searches per IP per hour (~40 TMAPI credits each)
const LENS_DAILY_MAX = 400;
const LENS_CATEGORIE = 'Photo';
// iPhone has no floating bubble: an Apple Shortcut (back tap → screenshot → POST /shop/lens) opens
// this page with the search id; the PWA (same lib/main.dart) shows the results (GET /shop/lens/:id).
const LENS_PWA_URL = 'https://tarik9991.github.io/tchipa-pwa/?photo=';
const LENS_KEEP_DAYS = 30;

db.exec(`
  CREATE TABLE IF NOT EXISTS lens_produits (
    item_id      INTEGER PRIMARY KEY,
    titre_cn     TEXT,
    images       TEXT,
    url          TEXT,
    prix_des_usd REAL,
    prix_max_usd REAL,
    ventes_n     INTEGER,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS lens_recherches (
    id         TEXT PRIMARY KEY,           -- random, in the link opened by the iPhone shortcut
    item_ids   TEXT NOT NULL,              -- JSON array, best match first
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
if (!db.prepare('PRAGMA table_info(lens_recherches)').all().some(c => c.name === 'erreur')) {
  db.exec('ALTER TABLE lens_recherches ADD COLUMN erreur TEXT');   // failed shortcut search: message for the PWA
}
db.prepare(`DELETE FROM lens_recherches WHERE created_at < datetime('now', ?)`).run(`-${LENS_KEEP_DAYS} days`);

function lensRow(id) {
  const l = db.prepare('SELECT * FROM lens_produits WHERE item_id = ?').get(id);
  return l && { ...l, estime: 1, categorie: LENS_CATEGORIE, sous_categorie: null, titre_fr: null, titre_en: null };
}

const lensImgs = new Map();            // random token -> JPEG/PNG buffer, lives only during convert_url
const lensIpHits = new Map();
let lensDay = '', lensDayCount = 0;

app.get('/shop/lens-img/:tok', (req, res) => {
  const e = lensImgs.get(String(req.params.tok));
  if (!e) return res.sendStatus(404);
  res.type(e.type).set('Cache-Control', 'no-store').send(e.buf);
});

async function lensTmapi(path, opts = {}) {
  return tmapiSlot(async () => {
    const r = await fetch(`${LENS_TMAPI}${path}`, { ...opts,
      headers: { apikey: process.env.TMAPI_KEY, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(40_000) });
    return r.json();
  });
}

// Photo → raw 1688 offers, filtered → { status, body: { error } } or { status: 200, raw: [TMAPI items] }.
// Shared with SnapFox (snapfox.js /sf/lens), which prices them itself.
async function lensFind(buf, ip) {
  if (!process.env.TMAPI_KEY) return { status: 503, body: { error: 'Recherche photo indisponible pour le moment' } };
  const type = buf && buf[0] === 0xff && buf[1] === 0xd8 ? 'jpeg'
             : buf && buf[0] === 0x89 && buf[1] === 0x50 ? 'png' : null;
  if (!type) return { status: 400, body: { error: 'Image JPEG ou PNG requise' } };
  if (buf.length > LENS_IMG_MAX) return { status: 413, body: { error: 'Image trop lourde (300 Ko max)' } };
  const day = new Date().toISOString().slice(0, 10);
  if (day !== lensDay) { lensDay = day; lensDayCount = 0; }
  const hits = (lensIpHits.get(ip) || []).filter(t => Date.now() - t < 3600_000);
  if (lensDayCount >= LENS_DAILY_MAX || hits.length >= LENS_IP_HOURLY) {
    return { status: 429, body: { error: 'Trop de recherches photo, réessaie dans un moment' } };
  }
  lensDayCount++;
  lensIpHits.set(ip, [...hits, Date.now()]);

  const tok = randomBytes(18).toString('hex');
  lensImgs.set(tok, { buf, type });
  let conv;
  try {
    conv = await lensTmapi('/tools/image/convert_url',
                           { method: 'POST', body: JSON.stringify({ url: `${LENS_PUBLIC_BASE}/shop/lens-img/${tok}` }) });
  } catch (e) { conv = { msg: e.message }; }
  finally { lensImgs.delete(tok); }
  if (conv?.code !== 200 || !conv.data?.image_url) {
    console.error('[lens] convert', conv?.code, conv?.msg || conv?.message);
    return { status: 503, body: { error: 'Recherche photo indisponible, réessaie dans un instant' } };
  }
  const page = await lensPage(conv.data.image_url, 1);
  if (!page) return { status: 503, body: { error: 'Recherche photo indisponible, réessaie dans un instant' } };
  const keep = page.items.slice(0, LENS_RESULTS);
  console.log(`[lens] ${ip} : ${page.found} résultats 1688, ${keep.length} gardés`);
  return { status: 200, raw: keep, img: conv.data.image_url };   // img: the photo's path for TMAPI (next pages)
}

// One page (20 offers) of 1688's image search for an already converted photo, in 1688's order → { found,
// items } or null. Sponsored offers, lots above SHOP_LOT_MAX and bait prices (0.23 ¥ hooks, 2.65 ¥ keyrings
// using a stolen product photo) are dropped: bait = under a third of the median price of the page.
// Shared with SnapFox (/sf/s/:id, the full list).
async function lensPage(imgUrl, page) {
  let found;
  try {
    found = await lensTmapi('/search/image?' + new URLSearchParams({ img_url: imgUrl, page: String(page) }));
  } catch (e) { found = { msg: e.message }; }
  if (found?.code !== 200) {
    console.error('[lens] search', found?.code, found?.msg || found?.message);
    return null;
  }
  const raw = (found.data?.items || []).filter(i => !i.is_ad && !SHOP_HIDDEN_ITEMS.includes(i.item_id)
    && Math.max(1, parseInt(i.moq, 10) || 1, parseInt(i.quantity_begin, 10) || 1) <= SHOP_LOT_MAX
    && parseFloat(i.price) > 0);
  const prices = raw.map(i => parseFloat(i.price)).sort((a, b) => a - b);
  const med = prices[Math.floor(prices.length / 2)] || 0;
  return { found: found.data?.items?.length || 0, items: raw.filter(i => parseFloat(i.price) >= med / 3) };
}

// Photo → 1688 search → { status, body } (body = { id, url, items } or { error }).
async function lensSearch(buf, ip) {
  const f = await lensFind(buf, ip);
  if (f.status !== 200) return f;
  const keep = f.raw;
  const fx = await cnyToUsd();
  const up = db.prepare(`INSERT INTO lens_produits (item_id, titre_cn, images, url, prix_des_usd, prix_max_usd, ventes_n)
                         VALUES (@id, @t, @img, @url, @px, @px, @n)
                         ON CONFLICT(item_id) DO UPDATE SET titre_cn = @t, images = @img, url = @url,
                           prix_des_usd = @px, prix_max_usd = @px, ventes_n = @n`);
  db.transaction(() => {
    for (const i of keep) {
      const lot = Math.max(1, parseInt(i.moq, 10) || 1, parseInt(i.quantity_begin, 10) || 1);
      up.run({ id: i.item_id, t: String(i.title || '').slice(0, 200), img: JSON.stringify([i.img].filter(Boolean)),
               url: url1688(i.item_id), n: i.sale_info?.sale_quantity_int || 0,
               px: shopPrice(lot * parseFloat(i.price), 0, lot * LENS_POIDS_KG, fx).prix_client_usd });
    }
  })();
  const items = lensItems(keep.map(i => i.item_id));
  const sid = randomBytes(9).toString('base64url');
  db.prepare('INSERT INTO lens_recherches (id, item_ids) VALUES (?, ?)').run(sid, JSON.stringify(items.map(i => i.id)));
  console.log(`[lens] ${ip} : recherche ${sid}, ${items.length} fiches`);
  return { status: 200, body: { id: sid, url: LENS_PWA_URL + sid, items } };
}

const lensIp = req => req.headers['x-real-ip'] || req.socket.remoteAddress;

// POST /shop/lens { image: base64 JPEG/PNG <= 300 KB } → { id, url, items: [productCard…] }   (app / PWA)
app.post('/shop/lens', async (req, res) => {
  let buf;
  try { buf = Buffer.from(String(req.body?.image || '').replace(/^data:[^,]*,/, ''), 'base64'); } catch { buf = null; }
  const r = await lensSearch(buf, lensIp(req));
  res.status(r.status).json(r.body);
});

// POST /shop/lens/photo  body = the image file itself → text/plain: the link to open (iPhone shortcut:
// screenshot → resize → "Obtenir le contenu de l'URL" with a File body → "Ouvrir les URL"). Always 200 with
// a link, so the shortcut never stops on an error: a failure opens the PWA page that shows the message.
app.post('/shop/lens/photo', express.raw({ type: () => true, limit: '10mb' }), async (req, res) => {
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  const r = await lensSearch(buf, lensIp(req));
  let sid = r.body.id;
  if (!sid) {
    sid = randomBytes(9).toString('base64url');
    db.prepare('INSERT INTO lens_recherches (id, item_ids, erreur) VALUES (?, ?, ?)').run(sid, '[]', r.body.error || 'Erreur');
  }
  res.type('text/plain').send(LENS_PWA_URL + sid);
});

function lensItems(ids) {
  return ids.map(productRow)
    .filter(p => p && p.fiche?.status !== 'indispo')
    .map(p => ({ ...productCard(p), title: p.titre_en || p.titre_fr ? productTitle(p) : 'Modèle trouvé · voir la fiche' }));
}

// GET /shop/lens/:id → the results of an earlier photo search (current prices: exact once a sheet was opened)
app.get('/shop/lens/:id', (req, res) => {
  const r = db.prepare(`SELECT item_ids, erreur FROM lens_recherches WHERE id = ? AND created_at >= datetime('now', ?)`)
    .get(String(req.params.id), `-${LENS_KEEP_DAYS} days`);
  if (!r) return res.status(404).json({ error: 'Recherche expirée, refais une capture' });
  if (r.erreur) return res.status(422).json({ error: r.erreur });
  res.json({ items: lensItems(JSON.parse(r.item_ids)) });
});

// ---------------------------------------------------------------------------
// Sourcing pages (2026-11-06). Tarik talks to the China agent on WhatsApp only, so there is no
// login: each page is reached by a secret link signed with ADMIN_TOKEN.
//   /achats/<sig>          Tarik (FR): every order, client details, margin, "send to the agent on WhatsApp"
//   /achat/<id>/<sig>      China agent (ZH + FR): what to buy on 1688 for one order, NO client details,
//                          button 已购买 (bought) -> status 'achetee' + 1688 order number in admin_note.
// Tarik's link: on the VPS `node backend/lien_achats.js` (cd /var/www/tchipa-api && node lien_achats.js).
// The Chinese variant is fetched from TMAPI once per ordered line (sku_id / props_ids are the same in
// both languages); older lines without sku_id are matched on the English variant name first.
// ---------------------------------------------------------------------------
const ACHAT_BASE = 'https://api.tchipa.co.uk';
const { createHmac } = require('crypto');

function achatSig(what) {
  return createHmac('sha256', ADMIN_TOKEN).update('achat:' + what).digest('base64url').slice(0, 22);
}
function achatSigOk(what, given) {
  if (ADMIN_TOKEN.length < 24) return false;
  const want = achatSig(what), g = String(given || '');
  return g.length === want.length && timingSafeEqual(Buffer.from(g), Buffer.from(want));
}
const achatUrl = id => `${ACHAT_BASE}/achat/${id}/${achatSig('commande:' + id)}`;
const url1688 = itemId => `https://detail.1688.com/offer/${itemId}.html`;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function tmapiDetail(itemId, lang) {
  if (!process.env.TMAPI_KEY) throw new Error('TMAPI_KEY absent');
  const qs = new URLSearchParams({ item_id: String(itemId), ...(lang ? { language: lang } : {}) });
  return tmapiSlot(async () => {
    const r = await fetch(`${TMAPI_ITEM_URL}?${qs}`, { headers: { apikey: process.env.TMAPI_KEY },
                                                      signal: AbortSignal.timeout(40_000) });
    const j = await r.json();
    if (j?.code !== 200 || !j.data) throw new Error(`TMAPI ${j?.code} ${j?.msg || ''}`);
    return j.data;
  });
}

const achatInflight = new Map();       // shop_order_items.id -> Promise
function enrichLine(it) {
  if (it.variant_cn || achatInflight.has(it.id)) return achatInflight.get(it.id) || Promise.resolve();
  const job = (async () => {
    let sku = it.sku_id, ids = it.props_ids;
    if (!sku && !ids) {                 // ordered before 2026-11-06: find the variant in the English sheet
      const en = await tmapiDetail(it.item_id, 'en');
      const s = (en.skus || []).find(x => x.props_names === it.variant);
      if (!s) throw new Error('variante anglaise introuvable');
      sku = s.skuid; ids = s.props_ids;
    }
    const cn = await tmapiDetail(it.item_id);
    const s = (cn.skus || []).find(x => sku && x.skuid === sku) || (cn.skus || []).find(x => ids && x.props_ids === ids);
    if (!s) throw new Error('variante chinoise introuvable');
    let image = null;                   // the photo of the colour (sku_props value with an imageUrl)
    for (const pair of String(s.props_ids || '').split(';')) {
      const [pid, vid] = pair.split(':');
      const v = (cn.sku_props || []).find(p => String(p.pid) === pid)?.values?.find(x => String(x.vid) === vid);
      if (v?.imageUrl) { image = v.imageUrl; break; }
    }
    db.prepare(`UPDATE shop_order_items SET sku_id = ?, props_ids = ?, title_cn = ?, variant_cn = ?, sku_image = ?,
                price_cny = ? WHERE id = ?`)
      .run(sku || s.skuid, s.props_ids, cn.title || null, s.props_names, image, parseFloat(s.sale_price) || null, it.id);
  })().catch(e => console.error(`[achats] ligne ${it.id} (offre ${it.item_id}):`, e.message))
      .finally(() => achatInflight.delete(it.id));
  achatInflight.set(it.id, job);
  return job;
}

async function achatLines(orderId) {
  const q = () => db.prepare('SELECT * FROM shop_order_items WHERE order_id = ? ORDER BY id').all(orderId);
  await Promise.all(q().map(enrichLine));
  return q();
}

// Pieces the China agent must buy: a "lot de 2" line with qty 3 = 6 pieces.
const pieces = l => l.lot > 1 ? `${l.qty * l.lot}（${l.qty} × ${l.lot}件 / ${l.qty} lot(s) de ${l.lot}）` : String(l.qty);

function whatsappText(o, lines) {
  const parts = [`Tchipa 订单 #${o.id} — 请在1688购买 / à acheter sur 1688 :`];
  lines.forEach((l, i) => {
    parts.push(`\n${i + 1}) ${l.title_cn || l.title}`,
               `链接 : ${url1688(l.item_id)}`,
               `规格 : ${(l.variant_cn || l.variant).replace(/;/g, ' / ')}`,
               `数量 : ${pieces(l)}${l.price_cny ? `   单价 : ¥${l.price_cny}` : ''}`);
  });
  parts.push(`\n图片和"已购买"按钮 / photos + bouton « acheté » :\n${achatUrl(o.id)}`);
  return parts.join('\n');
}

const ACHAT_CSS = `
  *{box-sizing:border-box} body{margin:0;font:15px/1.45 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  background:#F6F6F6;color:#1A1A1A} main{max-width:760px;margin:0 auto;padding:16px}
  h1{font-size:20px;margin:4px 0 14px} .card{background:#fff;border:1px solid #E5E5E5;border-radius:14px;padding:14px;margin-bottom:14px}
  .line{display:flex;gap:12px;padding:10px 0;border-top:1px solid #EEE} .line:first-of-type{border-top:0}
  .line img{width:96px;height:96px;object-fit:cover;border-radius:10px;flex:none;background:#EEE}
  .muted{color:#6B6B6B;font-size:13px} .big{font-size:17px;font-weight:700} a{color:#E85A00}
  .btn{display:inline-block;border:0;border-radius:10px;padding:11px 16px;font:inherit;font-weight:700;cursor:pointer;
  text-decoration:none;color:#fff;background:linear-gradient(90deg,#FF6A00,#FF3D1F)} .btn.wa{background:#1FA855}
  .btn.ghost{background:#fff;color:#1A1A1A;border:1px solid #CCC} .tag{display:inline-block;padding:2px 9px;border-radius:99px;
  font-size:12px;font-weight:700;background:#FFF1E6;color:#B84300} .tag.ok{background:#E7F7EC;color:#167A3A}
  input{font:inherit;padding:10px;border:1px solid #CCC;border-radius:10px;width:100%;margin:8px 0}
  .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}`;
const STATUT_FR = { payee: 'Payée — à acheter', achetee: 'Achetée', entrepot: 'À l’entrepôt', expediee: 'Expédiée',
                    livree: 'Livrée', annulee: 'Annulée' };
const STATUT_ZH = { payee: '待购买', achetee: '已购买', entrepot: '已到仓库', expediee: '已发货', livree: '已送达', annulee: '已取消' };

function page(title, body) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${ACHAT_CSS}</style></head><body><main>${body}</main></body></html>`;
}

function lineHtml(l, withFr) {
  const img = l.sku_image || l.image;
  return `<div class="line">${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ''}<div>
    <div class="big">${esc(l.title_cn || l.title)}</div>
    <div class="muted">Réf. ${esc(l.item_id)}</div>
    ${withFr || !l.title_cn ? `<div class="muted">${esc(l.title)}</div>` : ''}
    <div>规格 / variante : <b>${esc((l.variant_cn || l.variant).replace(/;/g, ' / '))}</b></div>
    ${l.variant_cn ? `<div class="muted">${esc(l.variant.replace(/;/g, ' / '))}</div>` : '<div class="muted">（中文规格暂不可用，请按图片选择）</div>'}
    <div>数量 / quantité : <b>${esc(pieces(l))}</b>${l.price_cny ? ` · 单价 / prix : <b>¥${l.price_cny}</b>` : ''}</div>
    <div><a href="${esc(url1688(l.item_id))}" target="_blank" rel="noopener">在1688打开 / ouvrir sur 1688 ↗</a></div>
  </div></div>`;
}

// China agent: one order, no client details.
app.get('/achat/:id/:sig', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!achatSigOk('commande:' + id, req.params.sig)) return res.status(404).send('Not found');
  const o = db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id);
  if (!o) return res.status(404).send('Not found');
  const lines = await achatLines(id);
  const done = o.status !== 'payee';
  res.set('Cache-Control', 'no-store').send(page(`订单 #${id}`, `
    <h1>Tchipa 订单 #${id} <span class="tag ${done ? 'ok' : ''}">${esc(STATUT_ZH[o.status] || o.status)} · ${esc(STATUT_FR[o.status] || o.status)}</span></h1>
    <div class="card">${lines.map(l => lineHtml(l, false)).join('')}</div>
    <div class="card">${done
      ? `<div class="big">✅ 已购买 / déjà acheté</div>${o.admin_note ? `<div class="muted">${esc(o.admin_note)}</div>` : ''}`
      : `<div class="big">购买后请点击 / après l'achat, appuyez :</div>
         <input id="ref" placeholder="1688订单号（可选）/ n° de commande 1688 (facultatif)" maxlength="60">
         <button class="btn" id="ok">已购买 / Acheté</button> <span id="msg" class="muted"></span>
         <script>
           document.getElementById('ok').onclick = async (e) => {
             e.target.disabled = true;
             const r = await fetch(location.pathname + '/achetee', { method: 'POST', headers: { 'Content-Type': 'application/json' },
               body: JSON.stringify({ ref: document.getElementById('ref').value }) });
             if (r.ok) location.reload(); else { e.target.disabled = false; document.getElementById('msg').textContent = '错误 / erreur ' + r.status; }
           };
         </script>`}</div>`));
});

app.post('/achat/:id/:sig/achetee', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!achatSigOk('commande:' + id, req.params.sig)) return res.status(404).json({ error: 'Not found' });
  const ref = String(req.body?.ref || '').trim().slice(0, 60);
  const r = db.prepare(`UPDATE shop_orders SET status = 'achetee', admin_note = ?, updated_at = datetime('now')
                        WHERE id = ? AND status = 'payee'`)
    .run(`Acheté par l'agent Chine${ref ? ' — commande 1688 n° ' + ref : ''}`, id);
  if (!r.changes) return res.status(409).json({ error: 'Commande pas à acheter (déjà achetée ou annulée)' });
  console.log(`[achats] commande #${id} achetée par l'agent Chine${ref ? ' (1688 ' + ref + ')' : ''}`);
  res.json({ ok: true });
});

// Tarik: every order + the WhatsApp message for the agent.
// ── Carts mirrored from the app (2026-11-10) ─────────────────────────────
// The cart lives on the phone; the app (>= this version) pushes a copy on every
// change so Tarik sees on /achats what people are about to buy. Anonymous
// (deviceId), the phone/name come from the session when logged in, otherwise
// from the profile the app sends (unverified, display only). Empty cart = row
// deleted (also after checkout, the app clears its cart).
db.exec(`CREATE TABLE IF NOT EXISTS shop_carts (
  device_id   TEXT PRIMARY KEY,
  phone       TEXT,
  verified    INTEGER NOT NULL DEFAULT 0,
  name        TEXT,
  items       TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
)`);
{ // Tchipa 2 carts (2026-11-10): same table, app = 'tchipa2'; sent_at = order handed to the agent
  const have = new Set(db.prepare('PRAGMA table_info(shop_carts)').all().map(c => c.name));
  if (!have.has('app')) db.exec("ALTER TABLE shop_carts ADD COLUMN app TEXT NOT NULL DEFAULT 'tchipa'");
  if (!have.has('sent_at')) db.exec('ALTER TABLE shop_carts ADD COLUMN sent_at TEXT');
}
const CART_DAYS = 14;                  // carts untouched for longer are hidden and purged
const cartHits = new Map();            // ip -> recent timestamps (60 pushes / 10 min)
// /achats only shows the carts of these phones (Tarik, 2026-11-28: « laisse juste ALFA »).
// Empty list = every cart. Other carts are still stored, just not displayed.
const ACHATS_PHONES = ['+21356093021'];

app.post('/shop/cart', (req, res) => {
  const deviceId = String(req.body?.deviceId ?? '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(deviceId)) return res.status(400).json({ error: 'deviceId' });
  const ip = req.headers['x-real-ip'] || req.socket.remoteAddress || '';   // behind nginx
  const now = Date.now();
  const hits = (cartHits.get(ip) || []).filter(t => now - t < 600000);
  if (hits.length >= 60) return res.status(429).json({ error: 'Trop de requêtes' });
  hits.push(now); cartHits.set(ip, hits);

  const raw = Array.isArray(req.body?.items) ? req.body.items : [];
  const items = [];
  for (const it of raw) {
    const productId = Number(it?.productId);
    const qty = Math.max(1, Math.min(10, parseInt(it?.qty, 10) || 1));
    const unitUsd = Math.max(0, Math.min(10000, Number(it?.unitUsd) || 0));
    if (!Number.isSafeInteger(productId) || productId <= 0) continue;
    const url = String(it?.url ?? '');
    items.push({ productId, qty, unitUsd, url: /^https:\/\/[\w.-]+\.yupoo\.com\//.test(url) ? url.slice(0, 300) : '',
                 title: String(it?.title ?? '').slice(0, 200), image: String(it?.image ?? '').slice(0, 500),
                 variant: String(it?.variant ?? '').slice(0, 300) });
  }
  const appName = req.body?.app === 'tchipa2' ? 'tchipa2' : 'tchipa';
  const sent = req.body?.sent === true;
  if (!items.length) {
    db.prepare('DELETE FROM shop_carts WHERE device_id = ?').run(deviceId);
    return res.json({ ok: true });
  }
  const t = bearer(req);
  const sess = t && db.prepare(`SELECT phone FROM wallet_sessions
                                WHERE token_hash = ? AND expires_at > datetime('now')`).get(sha256(t));
  const phone = sess ? sess.phone : (normalizePhone(req.body?.phone) || null);
  const total = Math.round(items.reduce((s, i) => s + i.unitUsd * i.qty, 0) * 100);
  // sent_at is set when the client hands the order to the agent, cleared when the cart changes.
  db.prepare(`INSERT INTO shop_carts (device_id, app, phone, verified, name, items, total_cents, sent_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ${sent ? "datetime('now')" : 'NULL'}, datetime('now'))
              ON CONFLICT(device_id) DO UPDATE SET app = excluded.app, phone = excluded.phone,
                verified = excluded.verified, name = excluded.name, items = excluded.items,
                total_cents = excluded.total_cents, sent_at = excluded.sent_at, updated_at = excluded.updated_at`)
    .run(deviceId, appName, phone, sess ? 1 : 0, String(req.body?.name ?? '').slice(0, 80) || null,
         JSON.stringify(items), total);
  res.json({ ok: true });
});

function cartsHtml(appName) {
  db.prepare(`DELETE FROM shop_carts WHERE updated_at < datetime('now', ?)`).run(`-${CART_DAYS} days`);
  const carts = db.prepare('SELECT * FROM shop_carts WHERE app = ? ORDER BY updated_at DESC LIMIT 100').all(appName)
    .filter(c => !ACHATS_PHONES.length || ACHATS_PHONES.includes(c.phone));
  if (!carts.length) return '<div class="card">Aucun achat.</div>';
  return carts.map(c => {
    let items = [];
    try { items = JSON.parse(c.items); } catch { /* ignore */ }
    const who = [c.name, c.phone].filter(Boolean).map(esc).join(' · ')
      || (c.app === 'tchipa2' ? 'Client Tchipa 2 (anonyme)' : 'Client anonyme (pas de profil)');
    return `<div class="card">
      <div class="big">🛒 ${who}${c.phone ? ` <span class="tag ${c.verified ? 'ok' : ''}">${c.verified ? 'connecté' : 'non vérifié'}</span>` : ''}${c.sent_at ? ` <span class="tag ok">commande envoyée à l'agent ${esc(c.sent_at)} UTC</span>` : ''}</div>
      <div class="muted">mis à jour ${esc(c.updated_at)} UTC · ${items.reduce((s, i) => s + i.qty, 0)} article(s) · ${fromCents(c.total_cents)} $</div>
      ${items.map(i => `<div class="line">${i.image ? `<img src="${esc(i.image)}" alt="" referrerpolicy="no-referrer">` : ''}<div>
        <div class="big">${esc(i.title)}</div>
        <div class="muted">Réf. ${esc(i.productId)}</div>
        <div>variante : <b>${esc(i.variant.replace(/;/g, ' / '))}</b></div>
        <div>quantité : <b>${esc(i.qty)}</b> · ${esc(i.unitUsd)} $ / pièce</div>
        <div>${c.app === 'tchipa2'
          ? (i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noopener">ouvrir l'album Yupoo ↗</a>` : '')
          : `<a href="${esc(url1688(i.productId))}" target="_blank" rel="noopener">ouvrir sur 1688 ↗</a>`}</div>
      </div></div>`).join('')}
    </div>`;
  }).join('');
}

app.get('/achats/:sig', async (req, res) => {
  if (!achatSigOk('liste', req.params.sig)) return res.status(404).send('Not found');
  const tous = req.query.tous === '1';
  const orders = db.prepare(`SELECT * FROM shop_orders ${tous ? '' : "WHERE status NOT IN ('livree','annulee')"}
                             ORDER BY id DESC LIMIT 100`).all();
  const blocks = [];
  for (const o of orders) {
    const lines = o.status === 'payee' ? await achatLines(o.id)
      : db.prepare('SELECT * FROM shop_order_items WHERE order_id = ? ORDER BY id').all(o.id);
    const cost = lines.reduce((s, l) => s + (l.cost_cents || 0), 0);
    const wa = whatsappText(o, lines);
    blocks.push(`<div class="card">
      <div class="big">Commande #${o.id} <span class="tag ${o.status === 'payee' ? '' : 'ok'}">${esc(STATUT_FR[o.status] || o.status)}</span></div>
      <div class="muted">${esc(o.created_at)} UTC · payé ${fromCents(o.total_cents)} $ · coût ${fromCents(cost)} $ · marge ${fromCents(o.total_cents - cost)} $</div>
      <div>👤 ${esc(o.full_name)} · ${esc(o.contact_phone)} · ${esc(o.wilaya)}${o.commune ? ', ' + esc(o.commune) : ''}${o.address ? ' — ' + esc(o.address) : ''}</div>
      ${o.admin_note ? `<div class="muted">📝 ${esc(o.admin_note)}</div>` : ''}
      ${lines.map(l => lineHtml(l, true)).join('')}
      <div class="row">
        <a class="btn wa" href="https://wa.me/?text=${encodeURIComponent(wa)}" target="_blank" rel="noopener">Envoyer à l'agent sur WhatsApp</a>
        <button class="btn ghost" data-copy="${esc(wa)}">Copier le message</button>
        <a class="btn ghost" href="${esc(achatUrl(o.id))}" target="_blank" rel="noopener">Page de l'agent</a>
      </div></div>`);
  }
  res.set('Cache-Control', 'no-store').send(page('Achats Tchipa', `
    <h1>Commandes boutique — achats 1688</h1>
    <p class="muted">${tous ? `<a href="?">Masquer livrées / annulées</a>` : `<a href="?tous=1">Voir aussi les livrées / annulées</a>`}
      · <a href="#paniers">Achats ↓</a>
      · Garde ce lien pour toi : il donne accès aux adresses des clients.</p>
    ${blocks.join('') || '<div class="card">Aucune commande.</div>'}
    <h1 id="paniers">Achats</h1>
    ${cartsHtml('tchipa')}
    <script>
      document.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => {
        await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copié ✓';
      });
    </script>`));
});

// One-time (idempotent) rewrite of every stored phone to normalizePhone()'s
// current output, run after all tables exist. Rows keyed by phone that now
// collide are the same person registered under two formats (same email_hash
// in prod): for user_pins keep the verified row, then the most recent; other
// phone-keyed tables are left untouched on collision and logged.
(function migratePhones() {
  const tx = db.transaction(() => {
    let changed = 0;
    // user_pins: merge duplicates first.
    const groups = new Map();
    for (const r of db.prepare('SELECT phone, verified, updated_at FROM user_pins').all()) {
      const k = normalizePhone(r.phone);
      if (k) (groups.get(k) || groups.set(k, []).get(k)).push(r);
    }
    for (const [k, rows] of groups) {
      if (rows.length === 1 && rows[0].phone === k) continue;
      rows.sort((a, b) => (b.verified - a.verified) || String(b.updated_at).localeCompare(String(a.updated_at)));
      const [keep, ...drop] = rows;
      for (const r of drop) {
        db.prepare('DELETE FROM user_pins WHERE phone = ?').run(r.phone);
        console.log(`[migration] user_pins: ${r.phone} merged into ${k} (kept ${keep.phone})`);
      }
      if (keep.phone !== k) { db.prepare('UPDATE user_pins SET phone = ? WHERE phone = ?').run(k, keep.phone); changed++; }
    }
    // Every other phone column.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name);
    for (const t of tables) {
      if (t === 'user_pins') continue;
      for (const c of db.prepare(`PRAGMA table_info(${t})`).all().filter(c => /phone/.test(c.name))) {
        for (const { v } of db.prepare(`SELECT DISTINCT ${c.name} AS v FROM ${t} WHERE ${c.name} IS NOT NULL`).all()) {
          const k = normalizePhone(v);
          if (!k || k === v) continue;
          try { changed += db.prepare(`UPDATE ${t} SET ${c.name} = ? WHERE ${c.name} = ?`).run(k, v).changes; }
          catch (e) { console.error(`[migration] ${t}.${c.name} ${v} -> ${k} skipped: ${e.message}`); }
        }
      }
    }
    if (changed) console.log(`[migration] phones normalized: ${changed} row(s)`);
  });
  try { tx(); } catch (e) { console.error('[migration] phones:', e.message); }
})();

// SnapFox (UK/EU customers, 1688 → Guangzhou operators → international), see snapfox.js.
// /admin/snapfox/* is behind the x-admin-token middleware above; /sf/op/* uses operator tokens.
require('./snapfox').mount(app, db, { lensFind, lensPage, lensIp, tmapiItem });

app.listen(PORT, () => {
  console.log(`Tchipa API actif sur http://localhost:${PORT}`);
});
