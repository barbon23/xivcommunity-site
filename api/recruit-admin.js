/**
 * recruit-admin.js — Authenticated recruitment inbox API.
 *
 *   GET  /api/recruit-admin?view=list[&status=new]
 *   GET  /api/recruit-admin?view=thread&id=<uuid>
 *   POST /api/recruit-admin  { action: 'reply',  id, body }
 *   POST /api/recruit-admin  { action: 'status', id, status }
 *
 * Every request must carry `Authorization: Bearer <Supabase access token>`.
 * The token is verified against Supabase Auth, and all database work then
 * uses the service role key.
 */

const {
  getEnv,
  sendJSON,
  readBody,
  getQueryParam,
  extractUid,
  isMissingColumnError,
  supabaseRequest,
  verifyAdmin,
} = require('./_recruit.js');

const STATUSES = ['new', 'replied', 'closed'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Shape a database row for the inbox UI. */
function mapRow(row, latestReply) {
  const replyCount = Array.isArray(row.replies) ? Number(row.replies[0]?.count || 0) : 0;
  const latest = latestReply || null;
  const parsed = extractUid(row.uid, row.message);

  return {
    id: row.id,
    reference: row.reference,
    name: row.name,
    ign: row.ign,
    uid: parsed.uid,
    discord: row.discord,
    status: row.status,
    createdAt: row.created_at,
    staffReadAt: row.staff_read_at || null,
    replyCount,
    lastActivityAt: latest?.created_at || row.created_at,
    lastAuthor: latest?.author === 'staff' ? 'staff' : 'applicant',
    preview: String(latest?.body || parsed.message || '').replace(/\s+/g, ' ').slice(0, 140),
  };
}

/**
 * Select applications while tolerating deployments that land before the
 * optional uid / staff_read_at migration. Missing columns are removed and the
 * request is retried.
 */
async function selectApplications(env, base, suffix = '') {
  let optional = ['uid', 'staff_read_at'];
  let result;

  while (true) {
    const extra = optional.length ? `,${optional.join(',')}` : '';
    result = await supabaseRequest(
      env,
      `/rest/v1/recruitments?select=${base}${extra}${suffix}`
    );

    if (result.status < 400) break;

    const missing = optional.find((column) =>
      isMissingColumnError(result.status, result.data, column)
    );
    if (!missing) break;

    optional = optional.filter((column) => column !== missing);
  }

  return result;
}

/** Latest reply for each application in one query, keyed by recruitment id. */
async function loadLatestReplies(env, ids) {
  const map = new Map();
  if (!ids.length) return map;

  const { status, data } = await supabaseRequest(
    env,
    '/rest/v1/replies?select=recruitment_id,author,body,created_at' +
      `&recruitment_id=in.(${ids.join(',')})&order=created_at.desc&limit=1000`
  );

  if (status >= 400) return map; // previews are a nicety; never fail the list

  for (const reply of Array.isArray(data) ? data : []) {
    if (!map.has(reply.recruitment_id)) map.set(reply.recruitment_id, reply);
  }

  return map;
}

async function handleList(env, req, res) {
  const status = getQueryParam(req, 'status');
  const filter = STATUSES.includes(status) ? `&status=eq.${status}` : '';

  const { status: code, data } = await selectApplications(
    env,
    'id,reference,name,ign,discord,status,created_at,message,replies(count)',
    `&order=created_at.desc&limit=100${filter}`
  );

  if (code >= 400) {
    console.error('[recruit-admin] list failed', code, data);
    sendJSON(res, 502, { error: 'list-failed' });
    return;
  }

  const rows = Array.isArray(data) ? data : [];
  const latest = await loadLatestReplies(env, rows.map((row) => row.id));
  const applications = rows.map((row) => mapRow(row, latest.get(row.id)));

  sendJSON(res, 200, { ok: true, applications });
}

async function handleThread(env, req, res) {
  const id = getQueryParam(req, 'id');

  if (!UUID_RE.test(id)) {
    sendJSON(res, 400, { error: 'invalid-id' });
    return;
  }

  const { status, data } = await selectApplications(
    env,
    'id,reference,name,ign,discord,status,created_at,message',
    `&id=eq.${id}&limit=1`
  );

  if (status >= 400) {
    sendJSON(res, 502, { error: 'lookup-failed' });
    return;
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    sendJSON(res, 404, { error: 'not-found' });
    return;
  }

  const replies = await supabaseRequest(
    env,
    `/rest/v1/replies?select=id,body,author,created_at&recruitment_id=eq.${id}&order=created_at.asc`
  );

  if (replies.status >= 400) {
    sendJSON(res, 502, { error: 'replies-failed' });
    return;
  }

  const parsed = extractUid(row.uid, row.message);

  sendJSON(res, 200, {
    ok: true,
    application: {
      ...mapRow({ ...row, replies: [] }),
      message: parsed.message,
      replies: (replies.data || []).map((reply) => ({
        id: reply.id,
        author: reply.author === 'applicant' ? 'applicant' : 'staff',
        body: reply.body,
        createdAt: reply.created_at,
      })),
    },
  });
}

async function handleReply(env, body, res) {
  const id = String(body.id || '');
  const text = String(body.body || '').trim();

  if (!UUID_RE.test(id)) {
    sendJSON(res, 400, { error: 'invalid-id' });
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

  const inserted = await supabaseRequest(env, '/rest/v1/replies', {
    method: 'POST',
    body: { recruitment_id: id, body: text, author: 'staff' },
    headers: { Prefer: 'return=representation' },
  });

  if (inserted.status >= 400) {
    console.error('[recruit-admin] reply insert failed', inserted.status, inserted.data);
    sendJSON(res, 502, { error: 'reply-failed' });
    return;
  }

  await supabaseRequest(env, `/rest/v1/recruitments?id=eq.${id}`, {
    method: 'PATCH',
    body: { status: 'replied' },
    headers: { Prefer: 'return=minimal' },
  });

  const row = Array.isArray(inserted.data) ? inserted.data[0] : null;
  sendJSON(res, 200, {
    ok: true,
    reply: { id: row?.id, author: 'staff', body: row?.body, createdAt: row?.created_at },
    status: 'replied',
  });
}

async function handleStatus(env, body, res) {
  const id = String(body.id || '');
  const status = String(body.status || '');

  if (!UUID_RE.test(id)) {
    sendJSON(res, 400, { error: 'invalid-id' });
    return;
  }

  if (!STATUSES.includes(status)) {
    sendJSON(res, 400, { error: 'invalid-status' });
    return;
  }

  const { status: code, data } = await supabaseRequest(env, `/rest/v1/recruitments?id=eq.${id}`, {
    method: 'PATCH',
    body: { status },
    headers: { Prefer: 'return=representation' },
  });

  if (code >= 400) {
    console.error('[recruit-admin] status update failed', code, data);
    sendJSON(res, 502, { error: 'status-failed' });
    return;
  }

  sendJSON(res, 200, { ok: true, status });
}

async function handleRead(env, body, res) {
  const id = String(body.id || '');

  if (!UUID_RE.test(id)) {
    sendJSON(res, 400, { error: 'invalid-id' });
    return;
  }

  const readAt = new Date().toISOString();
  const { status, data } = await supabaseRequest(env, `/rest/v1/recruitments?id=eq.${id}`, {
    method: 'PATCH',
    body: { staff_read_at: readAt },
    headers: { Prefer: 'return=representation' },
  });

  // Before the migration, the inbox still uses its local seen timestamps.
  if (isMissingColumnError(status, data, 'staff_read_at')) {
    sendJSON(res, 200, { ok: true, shared: false });
    return;
  }

  if (status >= 400) {
    console.error('[recruit-admin] read update failed', status, data);
    sendJSON(res, 502, { error: 'read-failed' });
    return;
  }

  sendJSON(res, 200, { ok: true, shared: true, readAt });
}

module.exports = async (req, res) => {
  try {
    const env = getEnv();
    if (!env) {
      sendJSON(res, 503, { error: 'not-configured' });
      return;
    }

    const auth = await verifyAdmin(env, req);
    if (!auth.ok) {
      if (auth.reason === 'forbidden') {
        sendJSON(res, 403, { error: 'forbidden' });
        return;
      }

      sendJSON(res, 401, { error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET') {
      const view = getQueryParam(req, 'view') || 'list';

      if (view === 'thread') return await handleThread(env, req, res);
      return await handleList(env, req, res);
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      if (!body) {
        sendJSON(res, 400, { error: 'invalid-json' });
        return;
      }

      const action = String(body.action || '');

      if (action === 'reply') return await handleReply(env, body, res);
      if (action === 'status') return await handleStatus(env, body, res);
      if (action === 'read') return await handleRead(env, body, res);

      sendJSON(res, 400, { error: 'unknown-action' });
      return;
    }

    sendJSON(res, 405, { error: 'method-not-allowed' });
  } catch (error) {
    console.error('[recruit-admin] unexpected error', error);
    sendJSON(res, 500, { error: 'server-error' });
  }
};
