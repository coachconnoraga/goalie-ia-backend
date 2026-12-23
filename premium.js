/**
 * AI Coach Premium, decided from Stripe (for github.com/coachconnoraga/goalie-ia-backend).
 * Drop this file next to server.js. No new packages: it uses Node's built-in fetch and crypto.
 *
 * How it works:
 * - After paying, Stripe sends the buyer back to /ai-agent?premium={CHECKOUT_SESSION_ID}. claim() asks Stripe
 *   about that checkout and, if it bought the AI Coach subscription, returns a signed "Premium pass".
 * - Anyone who logs in on the site with an emailed code: byEmail() finds the active plan for that address. The
 *   site has already checked that the person owns the email, so this route must stay behind SECRET_TOKEN.
 * - restore() (email plus card digits) is the older way and can go once the site's login is live.
 * - Each chat sends the pass. isPremium() checks the signature, then asks Stripe (cached 1 hour) that the
 *   subscription is still active, so a cancelled subscription stops working on its own.
 *
 * Environment (Render): STRIPE_SECRET_KEY (a restricted key with read access to Checkout Sessions, Customers,
 * Subscriptions and Payment Methods is enough), PREMIUM_PRODUCT_ID (prod_VF0zYlcQZxP3F4, "AGA Lacrosse Goalie
 * Coach AI Agent"), PREMIUM_SECRET (any long random value; changing it signs everyone out).
 */
const crypto = require('crypto');

const STRIPE = 'https://api.stripe.com/v1';
const HOUR = 60 * 60 * 1000;
const cache = new Map(); // customer id -> { ok, until }
const attempts = new Map(); // ip -> { n, until }

function cfg() {
  const { STRIPE_SECRET_KEY, PREMIUM_PRODUCT_ID, PREMIUM_SECRET } = process.env;
  return STRIPE_SECRET_KEY && PREMIUM_PRODUCT_ID && PREMIUM_SECRET ? { key: STRIPE_SECRET_KEY, product: PREMIUM_PRODUCT_ID, secret: PREMIUM_SECRET } : null;
}

async function stripe(path, params = {}) {
  const c = cfg();
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${STRIPE}${path}${qs ? `?${qs}` : ''}`, { headers: { authorization: `Bearer ${c.key}` } });
  if (!res.ok) { const e = new Error(`stripe ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

function sign(customer) {
  return crypto.createHmac('sha256', cfg().secret).update(`aga-premium:${customer}`).digest('base64url');
}

function makePass(customer) {
  return `${customer}.${sign(customer)}`;
}

/** The customer id inside a valid pass, or null. */
function readPass(pass) {
  if (!cfg() || typeof pass !== 'string') return null;
  const m = /^(cus_[A-Za-z0-9]{6,40})\.([A-Za-z0-9_-]{43})$/.exec(pass);
  if (!m) return null;
  const a = Buffer.from(m[2]);
  const b = Buffer.from(sign(m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? m[1] : null;
}

/** True when the customer has an active (or trialing) AI Coach subscription. */
async function hasActivePremium(customer) {
  const hit = cache.get(customer);
  if (hit && hit.until > Date.now()) return hit.ok;
  const subs = await stripe('/subscriptions', { customer, status: 'all', limit: '20' });
  const ok = subs.data.some((s) => (s.status === 'active' || s.status === 'trialing')
    && s.items.data.some((i) => (i.price.product.id ?? i.price.product) === cfg().product));
  cache.set(customer, { ok, until: Date.now() + (ok ? HOUR : 5 * 60 * 1000) });
  return ok;
}

/** For /api/chat: premium only with a valid pass and an active subscription. Any error counts as free. */
async function isPremium(pass) {
  const customer = readPass(pass);
  if (!customer) return false;
  try { return await hasActivePremium(customer); } catch (e) { console.error('Premium check failed:', e.message); return false; }
}

/** 5 unlock tries per IP per hour, so emails and card digits can't be guessed. */
function tooManyTries(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.until < now) { attempts.set(ip, { n: 1, until: now + HOUR }); return false; }
  a.n += 1;
  return a.n > 5;
}

/** Right after checkout, for 24 hours. Returns { pass, email }, or null. */
async function claim(sessionId) {
  if (!cfg() || typeof sessionId !== 'string' || !/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sessionId)) return null;
  let session;
  try { session = await stripe(`/checkout/sessions/${sessionId}`); } catch (e) { if (e.status === 404) return null; throw e; }
  const customer = typeof session.customer === 'string' ? session.customer : session.customer?.id;
  if (session.status !== 'complete' || session.mode !== 'subscription' || !customer) return null;
  // The link logs the buyer in, so an old one found in a browser history must not work.
  if (!(Date.now() / 1000 - session.created < 24 * 3600)) return null;
  const email = session.customer_details && session.customer_details.email;
  return (await hasActivePremium(customer)) ? { pass: makePass(customer), email: email || '' } : null;
}

/** On another device: checkout email plus the card's last 4 digits. Returns a pass, or null. */
async function restore(email, last4) {
  if (!cfg() || typeof email !== 'string' || !/^[^\s@'\\\\]{1,64}@[^\s@'\\\\]{1,190}$/.test(email.trim()) || !/^\d{4}$/.test(String(last4))) return null;
  // Customer search ignores capitals (the plain email filter does not). New customers can take about a minute to
  // show up in search, which is fine here: someone unlocking a second device paid earlier.
  const found = (await stripe('/customers/search', { query: `email:'${email.trim()}'`, limit: '10' })).data;
  for (const c of found) {
    if (!(await hasActivePremium(c.id))) continue;
    const cards = await stripe('/payment_methods', { customer: c.id, type: 'card', limit: '10' });
    if (cards.data.some((p) => p.card && p.card.last4 === String(last4))) return makePass(c.id);
  }
  return null;
}

/** Logged in on the site: the pass for an email with an active plan, or null. */
async function byEmail(email) {
  if (!cfg() || typeof email !== 'string' || !/^[^\s@"\\]{1,64}@[^\s@"'\\]{1,190}$/.test(email.trim())) return null;
  const found = (await stripe('/customers/search', { query: `email:'${email.trim().replace(/'/g, "\\'")}'`, limit: '20' })).data;
  for (const c of found) {
    if (String(c.email).toLowerCase() === email.trim().toLowerCase() && (await hasActivePremium(c.id))) return makePass(c.id);
  }
  return null;
}

module.exports = { isPremium, claim, byEmail, restore, tooManyTries, readPass, configured: () => Boolean(cfg()), _cache: cache, _attempts: attempts };
