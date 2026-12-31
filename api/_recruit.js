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

/** Production URL used for links in Discord alerts when SITE_URL is unset. */
const DEFAULT_SITE_URL = 'https://xivcommunity-site.vercel.app';

/** Configuration warnings are logged once per cold start, not per request. */
const warnedKeys = new Set();

/**
 * Log a configuration warning only once per serverless instance.
 * @param {string} key
 * @param {string} message
 */
function warnOnce(key, message) {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(message);
}

/**
 * Fetch with an abort timeout so a slow third-party never stalls a request.
 * @param {string} url
 * @param {object} [options]
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalise the public site URL used in alert links, falling back to the
 * production URL when it is missing or malformed.
 * @param {unknown} value
 * @returns {string}
 */
function resolveSiteUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return DEFAULT_SITE_URL;

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('unsupported-protocol');
    return parsed.origin;
  } catch {
    warnOnce(
      'site-url',
      '[recruit] SITE_URL is not a valid http(s) URL; using the default site URL for alert links.'
    );
    return DEFAULT_SITE_URL;
  }
}

/**
 * Read the Supabase/Turnstile/Discord configuration from the environment.
 * @returns {object|null} null when Supabase is not configured yet.
 */
function getEnv() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');

  if (!url || !serviceKey) return null;

  const turnstileSecret = String(process.env.TURNSTILE_SECRET || '').trim();
  const turnstileSiteKey = String(process.env.TURNSTILE_SITE_KEY || '').trim();

  if (Boolean(turnstileSecret) !== Boolean(turnstileSiteKey)) {
    warnOnce(
      'turnstile-config',
      '[recruit] Turnstile needs both TURNSTILE_SITE_KEY and TURNSTILE_SECRET; verification stays off until both are set.'
    );
  }

  return {
    url,
    serviceKey,
    anonKey: String(process.env.SUPABASE_ANON_KEY || '').trim(),
    turnstileSecret,
    turnstileSiteKey,
    discordWebhookUrl: String(process.env.DISCORD_WEBHOOK_URL || '').trim(),
    siteUrl: resolveSiteUrl(process.env.SITE_URL),
  };
}

/**
 * Turnstile is only active when both the site key and secret are configured.
 * Avoids a half-configured state where the widget never renders but the
 * server rejects every submission for a missing token.
 * @param {object|null} env
 * @returns {string}
 */
function turnstileSiteKeyFor(env) {
  if (!env?.turnstileSiteKey || !env?.turnstileSecret) return '';
  return env.turnstileSiteKey;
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

  const response = await fetchWithTimeout(
    `${env.url}${path}`,
    {
      method,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    8000
  );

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
  if (!env?.turnstileSecret || !env?.turnstileSiteKey) return { ok: true, skipped: true };
  if (!token) return { ok: false, reason: 'missing-captcha' };

  const body = new URLSearchParams({
    secret: env.turnstileSecret,
    response: String(token),
    remoteip: ip,
  });

  try {
    const response = await fetchWithTimeout(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      { method: 'POST', body },
      8000
    );

    if (!response.ok) {
      console.error('[recruit] turnstile siteverify failed', response.status);
      return { ok: false, reason: 'captcha-unavailable' };
    }

    const result = await response.json().catch(() => ({}));
    if (result.success) return { ok: true };

    return { ok: false, reason: String(result['error-codes']?.[0] || 'captcha-failed') };
  } catch (error) {
    console.error('[recruit] turnstile verification error', error?.name || error?.message || 'error');
    return { ok: false, reason: 'captcha-unavailable' };
  }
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
 * Parse the optional officer allowlist from ADMIN_EMAILS.
 * @returns {string[]} lowercase email addresses; empty when not configured.
 */
function getAllowedAdminEmails() {
  return String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Check an authenticated email against the optional ADMIN_EMAILS allowlist.
 * When ADMIN_EMAILS is unset, every Supabase Auth account is allowed (with a
 * one-time warning) so the site keeps working before the env var is added.
 * @param {string} email
 * @returns {boolean}
 */
function isAllowedAdminEmail(email) {
  const allowed = getAllowedAdminEmails();

  if (!allowed.length) {
    warnOnce(
      'admin-emails',
      '[recruit] ADMIN_EMAILS is not set; any Supabase Auth account can access the officer inbox. Set ADMIN_EMAILS in Vercel.'
    );
    return true;
  }

  return allowed.includes(String(email || '').trim().toLowerCase());
}

/**
 * Verify an admin session by calling Supabase Auth with the caller's token.
 * When ADMIN_EMAILS is set (comma-separated), only those accounts are allowed,
 * so a stray Supabase signup cannot read the inbox.
 * @param {object} env
 * @param {object} req
 * @returns {Promise<{ ok: boolean, user?: object, reason?: string }>}
 */
async function verifyAdmin(env, req) {
  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const token = String(header).startsWith('Bearer ') ? String(header).slice(7) : '';
  if (!token) return { ok: false };

  let response;
  try {
    response = await fetchWithTimeout(
      `${env.url}/auth/v1/user`,
      {
        headers: {
          apikey: env.anonKey || env.serviceKey,
          Authorization: `Bearer ${token}`,
        },
      },
      8000
    );
  } catch {
    return { ok: false };
  }

  if (!response.ok) return { ok: false };

  const user = await response.json().catch(() => null);
  if (!user) return { ok: false };

  if (!isAllowedAdminEmail(user.email)) {
    return { ok: false, reason: 'forbidden' };
  }

  return { ok: true, user };
}

/* Discord officer alerts ... */

/**
 * Validate that a configured webhook points at Discord over HTTPS.
 * Prevents an accidental/malicious env value from turning alerts into SSRF.
 * @param {string} value
 * @returns {boolean}
 */
function isDiscordWebhookUrl(value) {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/i.test(parsed.hostname) &&
      /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+/.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Strip control characters, collapse whitespace, truncate, and escape Discord
 * markdown so applicant text cannot ping or inject formatting into alerts.
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeDiscordText(value, maxLength = 280) {
  const clean = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const clipped = clean.length > maxLength
    ? `${clean.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
    : clean;

  const escaped = clipped.replace(/([\\*_~`|>\[\]])/g, '\\$1');
  return escaped || '-';
}

/** Public inbox URL that opens a specific thread when an id is available. */
function inboxThreadUrl(env, id) {
  const base = `${(env?.siteUrl || DEFAULT_SITE_URL).replace(/\/+$/, '')}/inbox`;
  return id ? `${base}#thread=${encodeURIComponent(id)}` : base;
}

/**
 * Build the Discord embed for a new application.
 * @param {object} env
 * @param {object} application
 * @returns {object}
 */
function buildApplicationAlert(env, application) {
  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: 'New recruitment application',
        url: inboxThreadUrl(env, application.id),
        color: 0x16a34a,
        fields: [
          { name: 'Reference', value: sanitizeDiscordText(application.reference, 32), inline: true },
          { name: 'IGN', value: sanitizeDiscordText(application.ign, 60), inline: true },
          { name: 'CODM UID', value: sanitizeDiscordText(application.uid, 32), inline: true },
          { name: 'Name', value: sanitizeDiscordText(application.name, 60), inline: true },
          { name: 'Discord', value: sanitizeDiscordText(application.discord, 60), inline: true },
          { name: 'Message', value: sanitizeDiscordText(application.message, 300), inline: false },
        ],
        footer: { text: 'XIVCOMMUNITY - Recruitment' },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/**
 * Build the Discord embed for an applicant follow-up.
 * @param {object} env
 * @param {object} reply
 * @returns {object}
 */
function buildApplicantReplyAlert(env, reply) {
  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: 'Applicant replied to their thread',
        url: inboxThreadUrl(env, reply.id),
        color: 0xf59e0b,
        fields: [
          { name: 'Reference', value: sanitizeDiscordText(reply.reference, 32), inline: true },
          { name: 'IGN', value: sanitizeDiscordText(reply.ign, 60), inline: true },
          { name: 'Name', value: sanitizeDiscordText(reply.name, 60), inline: true },
          { name: 'Reply', value: sanitizeDiscordText(reply.message, 300), inline: false },
        ],
        footer: { text: 'XIVCOMMUNITY - Recruitment' },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/**
 * POST a payload to the configured Discord webhook. Never throws: alert
 * failures must never fail an application or reply save.
 * @param {object} env
 * @param {object} payload
 * @returns {Promise<boolean>}
 */
async function sendDiscordWebhook(env, payload) {
  const url = String(env?.discordWebhookUrl || '').trim();
  if (!url) return false;

  if (!isDiscordWebhookUrl(url)) {
    warnOnce(
      'discord-url',
      '[recruit] DISCORD_WEBHOOK_URL is not a valid Discord webhook URL; alerts are disabled.'
    );
    return false;
  }

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      3000
    );

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.error('[recruit] discord webhook failed', response.status, detail.slice(0, 200));
      return false;
    }

    return true;
  } catch (error) {
    console.error('[recruit] discord webhook error', error?.name || error?.message || 'error');
    return false;
  }
}

/**
 * Send a new-application alert. Missing config and failures are silent no-ops
 * apart from a server log, so the application response is never blocked.
 * @param {object} env
 * @param {object} application
 * @returns {Promise<boolean>}
 */
async function notifyNewApplication(env, application) {
  if (!env?.discordWebhookUrl) return false;

  try {
    return await sendDiscordWebhook(env, buildApplicationAlert(env, application));
  } catch (error) {
    console.error('[recruit] discord alert failed', error?.message || 'error');
    return false;
  }
}

/**
 * Send an applicant-reply alert without ever failing the reply request.
 * @param {object} env
 * @param {object} reply
 * @returns {Promise<boolean>}
 */
async function notifyApplicantReply(env, reply) {
  if (!env?.discordWebhookUrl) return false;

  try {
    return await sendDiscordWebhook(env, buildApplicantReplyAlert(env, reply));
  } catch (error) {
    console.error('[recruit] discord alert failed', error?.message || 'error');
    return false;
  }
}

module.exports = {
  REF_ALPHABET,
  MIN_SUBMIT_MS,
  RATE_LIMIT_PER_HOUR,
  REPLY_LIMIT_PER_HOUR,
  DEFAULT_SITE_URL,
  resolveSiteUrl,
  getEnv,
  fetchWithTimeout,
  turnstileSiteKeyFor,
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
  getAllowedAdminEmails,
  isAllowedAdminEmail,
  verifyAdmin,
  isDiscordWebhookUrl,
  sanitizeDiscordText,
  inboxThreadUrl,
  buildApplicationAlert,
  buildApplicantReplyAlert,
  sendDiscordWebhook,
  notifyNewApplication,
  notifyApplicantReply,
};
