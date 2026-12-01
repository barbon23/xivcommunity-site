/**
 * _recruit.js — Shared helpers for the recruitment endpoints
 * (api/recruit.js, api/recruit-auth.js, api/recruit-admin.js).
 *
 * This file starts with `_` so Vercel does not deploy it as an endpoint,
 * matching the convention used by api/_shared.js.
 *
 * Design: the browser never talks to Supabase directly. Every read and
 * write goes through these routes with the service role key, so the anon
 * key is never exposed and RLS can deny everything to the public.
 */

const crypto = require('node:crypto');

/** Characters used for reference codes — no I, L, O, 0, 1 to avoid confusion. */
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Minimum time (ms) between page load and submit, to catch bots. */
const MIN_SUBMIT_MS = 4000;

/** Maximum applications per IP per hour. */
const RATE_LIMIT_PER_HOUR = 5;

/** Maximum applicant follow-up messages per thread per hour. */
const REPLY_LIMIT_PER_HOUR = 10;

/**
 * Read the Supabase/Turnstile configuration from the environment.
 * @returns {object|null} null when Supabase is not configured yet.
 */
function getEnv() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');

  if (!url || !serviceKey) return null;

  return {
    url,
    serviceKey,
    anonKey: String(process.env.SUPABASE_ANON_KEY || ''),
    turnstileSecret: String(process.env.TURNSTILE_SECRET || ''),
    turnstileSiteKey: String(process.env.TURNSTILE_SITE_KEY || ''),
  };
}

/**
 * Send a JSON response.
 * @param {object} res — Node-style response.
 * @param {number} status
 * @param {object} payload
 */
function sendJSON(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

/**
 * Read and parse a JSON request body. Vercel usually pre-parses it into
 * req.body; the stream fallback keeps the route working under `node` tests
 * and other runtimes.
 * @param {object} req — Node-style request.
 * @returns {Promise<object|null>} null when the body is not valid JSON.
 */
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;

  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Pull a query parameter out of the request URL (works with and without
 * Vercel's pre-parsed req.query).
 * @param {object} req
 * @param {string} key
 * @returns {string}
 */
function getQueryParam(req, key) {
  if (req.query && req.query[key]) return String(req.query[key]);

  try {
    return new URL(req.url, 'http://localhost').searchParams.get(key) || '';
  } catch {
    return '';
  }
}

/**
 * Best-effort client IP (Vercel sets x-forwarded-for).
 * @param {object} req
 * @returns {string}
 */
function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return String(first || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
}

/**
 * Hash the client IP so raw addresses are never stored.
 * Set IP_HASH_SALT in Vercel for a stable, secret salt.
 * @param {string} ip
 * @returns {string}
 */
function hashIp(ip) {
  const salt = process.env.IP_HASH_SALT || 'xivcommunity-ip-salt';
  return crypto.createHash('sha256').update(`${salt}|${ip}`).digest('hex');
}

/**
 * Generate a reference code like 'K7Q2-9XFD'.
 * @returns {string}
 */
function makeReference() {
  const bytes = crypto.randomBytes(8);
  let out = '';

  for (const byte of bytes) out += REF_ALPHABET[byte % REF_ALPHABET.length];

  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/**
 * Normalise a user-supplied reference ('k7q2 9xfd' -> 'K7Q2-9XFD').
 * @param {string} value
 * @returns {string}
 */
function normalizeReference(value) {
  const digits = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (digits.length !== 8) return '';
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}

/**
 * Call the Supabase REST/Auth API.
 * @param {object} env — Result of getEnv().
 * @param {string} path — Path starting with '/', e.g. '/rest/v1/recruitments'.
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {object} [options.body]
 * @param {object} [options.headers]
 * @param {boolean} [options.service] — Use the service role key (default true).
 * @returns {Promise<{ status: number, data: any }>}
 */
async function supabaseRequest(env, path, options = {}) {
  const { method = 'GET', body, headers = {}, service = true } = options;
  const key = service ? env.serviceKey : env.anonKey;

  const response = await fetch(`${env.url}${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let data = null;

  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  return { status: response.status, data };
}

/**
 * Verify a Cloudflare Turnstile token. Skipped when no secret is set, so the
 * site keeps working before Turnstile is configured.
 * @param {object} env
 * @param {string} token
 * @param {string} ip
 * @returns {Promise<{ ok: boolean, skipped?: boolean, reason?: string }>}
 */
async function verifyTurnstile(env, token, ip) {
  if (!env.turnstileSecret) return { ok: true, skipped: true };
  if (!token) return { ok: false, reason: 'missing-captcha' };

  const body = new URLSearchParams({
    secret: env.turnstileSecret,
    response: String(token),
    remoteip: ip,
  });

  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body,
  });

  const result = await response.json().catch(() => ({}));
  if (result.success) return { ok: true };

  return { ok: false, reason: String(result['error-codes']?.[0] || 'captcha-failed') };
}

/**
 * Count recent applications from one IP hash (simple DB-backed rate limit).
 * @param {object} env
 * @param {string} ipHash
 * @returns {Promise<number>}
 */
async function recentSubmissionCount(env, ipHash) {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const path =
    `/rest/v1/recruitments?ip_hash=eq.${encodeURIComponent(ipHash)}` +
    `&created_at=gt.${encodeURIComponent(since)}&select=id&limit=100`;

  const { status, data } = await supabaseRequest(env, path);
  if (status >= 400) return 0; // never block on a failed count

  return Array.isArray(data) ? data.length : 0;
}

/**
 * Normalize a player UID: digits only, ignoring spaces and dashes.
 * CODM UIDs are numeric; keeping this strict makes them searchable.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeUid(value) {
  return String(value ?? '').replace(/[\s-]/g, '').trim();
}

/**
 * Some rows were saved before the uid column existed. In that case the UID was
 * stored as a `[uid:...]` prefix on the first message. Split it back out.
 * @param {string} uid
 * @param {string} message
 * @returns {{ uid: string, message: string }}
 */
function extractUid(uid, message) {
  const text = String(message ?? '');
  const stored = String(uid ?? '').trim();

  // With the real column present, leave the message untouched even if it
  // happens to start with something that looks like the legacy prefix.
  if (stored) return { uid: stored, message: text };

  const match = text.match(/^\[uid:([^\]]+)\]\s*\n+/i);
  if (!match) return { uid: '', message: text };

  return {
    uid: match[1].trim(),
    message: text.slice(match[0].length),
  };
}

/**
 * PostgREST reports a missing column as 42703 or PGRST204. Optional features
 * (uid, staff_read_at) use this to fall back instead of failing the request.
 * @param {number} status
 * @param {any} data
 * @param {string} [column]
 * @returns {boolean}
 */
function isMissingColumnError(status, data, column) {
  if (status < 400) return false;

  const code = String(data?.code || '');
  const message = `${data?.message || ''} ${data?.details || ''}`.toLowerCase();
  const isColumnError = code === '42703' || code === 'PGRST204';

  if (!isColumnError) return false;
  if (!column) return true;

  return message.includes(String(column).toLowerCase());
}

/**
 * Validate the application payload. Returns a field -> message map (empty = valid).
 * @param {object} body
 * @returns {object}
 */
function validateApplication(body) {
  const fields = {};
  const str = (value) => String(value ?? '').trim();

  const name = str(body.name);
  const ign = str(body.ign);
  const uid = normalizeUid(body.uid);
  const discord = str(body.discord);
  const message = str(body.message);

  if (!name) fields.name = 'Please enter your name.';
  else if (name.length > 40) fields.name = 'Keep your name under 40 characters.';

  if (!ign) fields.ign = 'Please enter your in-game name.';
  else if (ign.length > 40) fields.ign = 'Keep your in-game name under 40 characters.';

  if (!uid) fields.uid = 'Please enter your CODM UID.';
  else if (!/^\d{6,25}$/.test(uid)) fields.uid = 'Enter the numeric UID from your CODM profile.';

  if (!discord) fields.discord = 'Please enter your Discord tag.';
  else if (discord.length > 40) fields.discord = 'Keep your Discord tag under 40 characters.';

  if (!message) fields.message = 'Please tell us a bit about yourself.';
  else if (message.length < 20) fields.message = 'Write at least 20 characters.';
  else if (message.length > 2000) fields.message = 'Keep your message under 2000 characters.';

  return fields;
}

/**
 * Verify an admin session by calling Supabase Auth with the caller's token.
 * When ADMIN_EMAILS is set (comma-separated), only those accounts are allowed,
 * so a stray Supabase signup cannot read the inbox.
 * @param {object} env
 * @param {object} req
 * @returns {Promise<{ ok: boolean, user?: object }>}
 */
async function verifyAdmin(env, req) {
  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const token = String(header).startsWith('Bearer ') ? String(header).slice(7) : '';
  if (!token) return { ok: false };

  const response = await fetch(`${env.url}/auth/v1/user`, {
    headers: {
      apikey: env.anonKey || env.serviceKey,
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) return { ok: false };

  const user = await response.json().catch(() => null);
  if (!user) return { ok: false };

  const allowed = String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);

  if (allowed.length && !allowed.includes(String(user.email || '').toLowerCase())) {
    return { ok: false, reason: 'forbidden' };
  }

  return { ok: true, user };
}

module.exports = {
  REF_ALPHABET,
  MIN_SUBMIT_MS,
  RATE_LIMIT_PER_HOUR,
  REPLY_LIMIT_PER_HOUR,
  getEnv,
  sendJSON,
  readBody,
  getQueryParam,
  clientIp,
  hashIp,
  makeReference,
  normalizeReference,
  normalizeUid,
  extractUid,
  isMissingColumnError,
  supabaseRequest,
  verifyTurnstile,
  recentSubmissionCount,
  validateApplication,
  verifyAdmin,
};
