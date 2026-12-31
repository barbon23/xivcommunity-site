/**
 * recruit-auth.js — Admin sign-in for the recruitment inbox.
 *
 *   POST /api/recruit-auth  { action: 'login',   email, password }
 *   POST /api/recruit-auth  { action: 'refresh', refreshToken }
 *
 * Proxies Supabase Auth so the anon key stays in env vars and the browser
 * only ever holds the short-lived access token + refresh token.
 */

const {
  getEnv,
  fetchWithTimeout,
  isAllowedAdminEmail,
  sendJSON,
  readBody,
} = require('./_recruit.js');

/** Ask Supabase Auth for a token pair. */
async function requestToken(env, grantType, body) {
  const response = await fetchWithTimeout(
    `${env.url}/auth/v1/token?grant_type=${grantType}`,
    {
      method: 'POST',
      headers: {
        apikey: env.anonKey || env.serviceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    8000
  );

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    return { status: response.status, error: data?.error_description || data?.msg || 'auth-failed' };
  }

  return {
    status: 200,
    session: {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
      email: data.user?.email || '',
    },
  };
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') {
      sendJSON(res, 405, { error: 'method-not-allowed' });
      return;
    }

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

    const action = String(body.action || 'login');

    if (action === 'login') {
      const email = String(body.email || '').trim();
      const password = String(body.password || '');

      if (!email || !password) {
        sendJSON(res, 400, { error: 'missing-credentials' });
        return;
      }

      const result = await requestToken(env, 'password', { email, password });

      if (result.error) {
        sendJSON(res, 401, { error: result.error });
        return;
      }

      // Reject non-officer accounts before any tokens reach the browser.
      if (!isAllowedAdminEmail(result.session?.email)) {
        sendJSON(res, 403, { error: 'forbidden' });
        return;
      }

      sendJSON(res, 200, { ok: true, session: result.session });
      return;
    }

    if (action === 'refresh') {
      const refreshToken = String(body.refreshToken || '');

      if (!refreshToken) {
        sendJSON(res, 400, { error: 'missing-refresh-token' });
        return;
      }

      const result = await requestToken(env, 'refresh_token', { refresh_token: refreshToken });

      if (result.error) {
        sendJSON(res, 401, { error: result.error });
        return;
      }

      // Re-check the allowlist on refresh in case ADMIN_EMAILS changed.
      if (!isAllowedAdminEmail(result.session?.email)) {
        sendJSON(res, 403, { error: 'forbidden' });
        return;
      }

      sendJSON(res, 200, { ok: true, session: result.session });
      return;
    }

    sendJSON(res, 400, { error: 'unknown-action' });
  } catch (error) {
    console.error('[recruit-auth] unexpected error', error);
    sendJSON(res, 500, { error: 'server-error' });
  }
};
