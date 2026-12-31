/**
 * recruit.js — Public recruitment endpoints.
 *
 *   GET  /api/recruit           → public config (Turnstile site key)
 *   GET  /api/recruit?ref=XXXX  → one applicant's thread (messages + replies)
 *   POST /api/recruit           → submit an application, returns a reference code
 *
 * The browser never sees the Supabase keys: every read and write happens
 * here with the service role key. See supabase/schema.sql for the tables.
 */

const {
  getEnv,
  sendJSON,
  readBody,
  clientIp,
  hashIp,
  makeReference,
  normalizeReference,
  normalizeUid,
  extractUid,
  isMissingColumnError,
  supabaseRequest,
  verifyTurnstile,
  turnstileSiteKeyFor,
  recentSubmissionCount,
  validateApplication,
  notifyNewApplication,
  notifyApplicantReply,
  getQueryParam,
  MIN_SUBMIT_MS,
  RATE_LIMIT_PER_HOUR,
  REPLY_LIMIT_PER_HOUR,
} = require('./_recruit.js');

/** GET: public config when no reference is given, otherwise the thread. */
async function handleGet(req, res) {
  const env = getEnv();
  const ref = normalizeReference(getQueryParam(req, 'ref'));

  if (!ref) {
    sendJSON(res, 200, {
      ok: true,
      configured: Boolean(env),
      turnstileSiteKey: turnstileSiteKeyFor(env),
    });
    return;
  }

  if (!env) {
    sendJSON(res, 503, { error: 'not-configured' });
    return;
  }

  const baseSelect = 'id,reference,name,ign,status,created_at,message,replies(id,body,author,created_at)';
  const uidSelect = baseSelect.replace('ign,', 'ign,uid,');

  let { status, data } = await supabaseRequest(
    env,
    '/rest/v1/recruitments' +
      `?reference=eq.${encodeURIComponent(ref)}` +
      `&select=${uidSelect}` +
      '&limit=1'
  );

  // Deployments can land before the uid migration is run. Retry without the
  // optional column so applications and threads keep working.
  if (isMissingColumnError(status, data, 'uid')) {
    ({ status, data } = await supabaseRequest(
      env,
      '/rest/v1/recruitments' +
        `?reference=eq.${encodeURIComponent(ref)}` +
        `&select=${baseSelect}` +
        '&limit=1'
    ));
  }

  if (status >= 400) {
    console.error('[recruit] thread lookup failed', status, data);
    sendJSON(res, 502, { error: 'lookup-failed' });
    return;
  }

  const row = Array.isArray(data) ? data[0] : null;

  if (!row) {
    sendJSON(res, 404, { error: 'not-found' });
    return;
  }

  const parsed = extractUid(row.uid, row.message);

  const replies = (row.replies || [])
    .slice()
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    .map((reply) => ({
      author: reply.author === 'applicant' ? 'applicant' : 'staff',
      body: reply.body,
      createdAt: reply.created_at,
    }));

  sendJSON(res, 200, {
    ok: true,
    reference: row.reference,
    status: row.status,
    name: row.name,
    ign: row.ign,
    uid: parsed.uid,
    createdAt: row.created_at,
    messages: [
      { author: 'applicant', body: parsed.message, createdAt: row.created_at },
      ...replies.map((reply) => ({ author: 'staff', ...reply })),
    ],
  });
}

/** POST: validate, rate-limit and store a new application. */
async function handleApply(req, res, env, body) {
  // Honeypot: real users never see this field. Answer like a success so the
  // bot does not learn it was filtered.
  if (String(body.website || '').trim()) {
    sendJSON(res, 200, { ok: true, reference: makeReference(), accepted: false });
    return;
  }

  // The form must have been open for a few seconds before submitting.
  const startedAt = Number(body.startedAt || 0);
  if (!startedAt || Date.now() - startedAt < MIN_SUBMIT_MS) {
    sendJSON(res, 400, { error: 'too-fast' });
    return;
  }

  const fields = validateApplication(body);
  if (Object.keys(fields).length) {
    sendJSON(res, 400, { error: 'validation', fields });
    return;
  }

  const ip = clientIp(req);
  const captcha = await verifyTurnstile(env, String(body.token || ''), ip);

  if (!captcha.ok) {
    sendJSON(res, 403, { error: 'captcha', reason: captcha.reason });
    return;
  }

  const ipHash = hashIp(ip);
  const recent = await recentSubmissionCount(env, ipHash);

  if (recent >= RATE_LIMIT_PER_HOUR) {
    sendJSON(res, 429, { error: 'rate-limited' });
    return;
  }

  const application = {
    name: String(body.name).trim(),
    ign: String(body.ign).trim(),
    uid: normalizeUid(body.uid),
    discord: String(body.discord).trim(),
    message: String(body.message).trim(),
  };
  const reference = makeReference();
  let payload = {
    reference,
    ...application,
    status: 'new',
    ip_hash: ipHash,
  };

  const insert = (record) => supabaseRequest(env, '/rest/v1/recruitments', {
    method: 'POST',
    body: record,
    headers: { Prefer: 'return=representation' },
  });

  let result = await insert(payload);

  // If the uid migration has not been run yet, keep the UID in the message so
  // the application still saves. The API splits it back out on read, and the
  // migration can backfill it later.
  if (isMissingColumnError(result.status, result.data, 'uid')) {
    const { uid, ...rest } = payload;
    payload = { ...rest, message: `[uid:${uid}]\n\n${rest.message}` };
    result = await insert(payload);
  }

  // Rare collision on the unique reference code: retry once with a new one.
  if (result.status === 409) {
    const retry = await insert({ ...payload, reference: makeReference() });
    if (retry.status < 400) result = retry;
  }

  if (result.status >= 400) {
    console.error('[recruit] insert failed', result.status, result.data);
    sendJSON(res, 502, { error: 'save-failed' });
    return;
  }

  const saved = Array.isArray(result.data) ? result.data[0] : null;
  const savedReference = saved?.reference || payload.reference;

  // Officer alert is best-effort and awaited with its own timeout; it never
  // throws and never prevents the applicant from getting their reference.
  await notifyNewApplication(env, {
    id: saved?.id || '',
    reference: savedReference,
    ...application,
  });

  sendJSON(res, 200, { ok: true, reference: savedReference });
}

/**
 * POST action=reply: the applicant sends a follow-up on their own thread.
 * The reference code is the capability: anyone holding it can read and post.
 */
async function handleApplicantReply(req, res, env, body) {
  const ref = normalizeReference(body.ref);
  const text = String(body.message ?? body.body ?? '').trim();

  if (!ref) {
    sendJSON(res, 400, { error: 'invalid-reference' });
    return;
  }

  if (!text) {
    sendJSON(res, 400, { error: 'empty-reply' });
    return;
  }

  if (text.length > 2000) {
    sendJSON(res, 400, { error: 'reply-too-long' });
    return;
  }

  const lookup = await supabaseRequest(
    env,
    `/rest/v1/recruitments?reference=eq.${encodeURIComponent(ref)}&select=id,reference,name,ign,status&limit=1`
  );

  if (lookup.status >= 400) {
    console.error('[recruit] reply lookup failed', lookup.status, lookup.data);
    sendJSON(res, 502, { error: 'lookup-failed' });
    return;
  }

  const row = Array.isArray(lookup.data) ? lookup.data[0] : null;
  if (!row) {
    sendJSON(res, 404, { error: 'not-found' });
    return;
  }

  if (row.status === 'closed') {
    sendJSON(res, 403, { error: 'closed' });
    return;
  }

  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const recent = await supabaseRequest(
    env,
    `/rest/v1/replies?recruitment_id=eq.${row.id}&author=eq.applicant` +
      `&created_at=gt.${encodeURIComponent(since)}&select=id&limit=${REPLY_LIMIT_PER_HOUR}`
  );

  if (recent.status < 400 && Array.isArray(recent.data) && recent.data.length >= REPLY_LIMIT_PER_HOUR) {
    sendJSON(res, 429, { error: 'rate-limited' });
    return;
  }

  const inserted = await supabaseRequest(env, '/rest/v1/replies', {
    method: 'POST',
    body: { recruitment_id: row.id, body: text, author: 'applicant' },
    headers: { Prefer: 'return=representation' },
  });

  if (inserted.status >= 400) {
    console.error('[recruit] reply insert failed', inserted.status, inserted.data);
    sendJSON(res, 502, { error: 'save-failed' });
    return;
  }

  // A new applicant message puts the thread back in the officer queue.
  await supabaseRequest(env, `/rest/v1/recruitments?id=eq.${row.id}`, {
    method: 'PATCH',
    body: { status: 'new' },
    headers: { Prefer: 'return=minimal' },
  });

  const saved = Array.isArray(inserted.data) ? inserted.data[0] : null;
  const replyBody = saved?.body || text;

  await notifyApplicantReply(env, {
    id: row.id,
    reference: row.reference || ref,
    name: row.name || '',
    ign: row.ign || '',
    message: replyBody,
  });

  sendJSON(res, 200, {
    ok: true,
    reply: {
      author: 'applicant',
      body: replyBody,
      createdAt: saved?.created_at || new Date().toISOString(),
    },
  });
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') return await handleGet(req, res);

    if (req.method === 'POST') {
      const env = getEnv();

      if (!env) {
        sendJSON(res, 503, { error: 'not-configured' });
        return;
      }

      const body = await readBody(req);
      if (!body) {
        sendJSON(res, 400, { error: 'invalid-json' });
        return;
      }

      if (String(body.action || 'apply') === 'reply') {
        return await handleApplicantReply(req, res, env, body);
      }

      return await handleApply(req, res, env, body);
    }

    sendJSON(res, 405, { error: 'method-not-allowed' });
  } catch (error) {
    console.error('[recruit] unexpected error', error);
    sendJSON(res, 500, { error: 'server-error' });
  }
};
