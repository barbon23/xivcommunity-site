/**
 * inbox.js — Officer inbox for recruitment applications.
 *
 * Standalone page (no site navbar): sign in with the Supabase admin account,
 * list applications, open a thread and reply. The visitor sees replies on
 * recruit.html?ref=… within one poll.
 */

import { escapeHTML } from '../utils/format.js';
import { qs } from '../utils/dom.js';

const STORAGE_KEY = 'xiv-recruit-session';
const LIST_REFRESH_MS = 30000;

const STATUS_LABELS = {
  new: 'New',
  replied: 'Replied',
  closed: 'Closed',
};

let session = null;
let currentId = '';
let currentFilter = '';

/* ── Session storage ────────────────────────────────────── */

function loadSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSession(next) {
  session = next;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
}

function clearSession() {
  session = null;
  localStorage.removeItem(STORAGE_KEY);
}

/* ── UI helpers ─────────────────────────────────────────── */

function showView(name) {
  ['login', 'inbox', 'thread'].forEach((view) => {
    const el = qs(`#view-${view}`);
    if (el) el.hidden = view !== name;
  });

  qs('#logout')?.toggleAttribute('hidden', name === 'login');
}

function setGlobalError(message) {
  const el = qs('#global-error');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

function formatStamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function statusPill(status) {
  return `<span class="status-pill" data-status="${escapeHTML(status)}">${
    escapeHTML(STATUS_LABELS[status] || status)
  }</span>`;
}

/* ── API access ─────────────────────────────────────────── */

async function refreshSession() {
  if (!session?.refreshToken) return false;

  try {
    const response = await fetch('/api/recruit-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'refresh', refreshToken: session.refreshToken }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) return false;

    saveSession(data.session);
    return true;
  } catch {
    return false;
  }
}

async function authFetch(path, options = {}, retry = true) {
  const headers = { ...(options.headers || {}) };
  if (session?.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
  if (options.body) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, { ...options, headers });

  if (response.status === 401 && retry) {
    const refreshed = await refreshSession();
    if (refreshed) return authFetch(path, options, false);
    logout('Your session expired. Please sign in again.');
    throw new Error('unauthorized');
  }

  return response;
}

/* ── Login ──────────────────────────────────────────────── */

function initLogin() {
  const form = qs('#login-form');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const error = qs('#login-error');
    const button = qs('#login-submit');
    const email = qs('#login-email')?.value.trim() || '';
    const password = qs('#login-password')?.value || '';

    if (error) error.hidden = true;

    if (!email || !password) {
      if (error) { error.textContent = 'Enter your email and password.'; error.hidden = false; }
      return;
    }

    if (button) { button.disabled = true; button.textContent = 'Signing in…'; }

    try {
      const response = await fetch('/api/recruit-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'login', email, password }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        if (error) {
          error.textContent = data.error === 'not-configured'
            ? 'The backend is not configured yet. Add the Supabase environment variables in Vercel.'
            : 'Wrong email or password.';
          error.hidden = false;
        }
        return;
      }

      saveSession(data.session);
      qs('#login-password').value = '';
      openInbox();
    } catch {
      if (error) { error.textContent = 'Could not reach the server. Try again.'; error.hidden = false; }
    } finally {
      if (button) { button.disabled = false; button.textContent = 'Sign in'; }
    }
  });
}

function logout(message = '') {
  clearSession();
  showView('login');
  if (message) setGlobalError(message);
}

/* ── Inbox list ─────────────────────────────────────────── */

function renderList(applications) {
  const list = qs('#inbox-list');
  const empty = qs('#inbox-empty');
  if (!list) return;

  list.innerHTML = applications.map((app) => `
    <button class="inbox-row" type="button" data-id="${escapeHTML(app.id)}">
      <span class="inbox-row__main">
        <span class="inbox-row__name">${escapeHTML(app.name)}</span>
        <span class="inbox-row__ign">${escapeHTML(app.ign)}</span>
        <span class="inbox-row__meta">${escapeHTML(app.discord)} · ${app.replyCount} ${
          app.replyCount === 1 ? 'reply' : 'replies'
        } · ${escapeHTML(formatStamp(app.createdAt))}</span>
      </span>
      ${statusPill(app.status)}
    </button>
  `).join('');

  if (empty) empty.hidden = applications.length > 0;
  setGlobalError('');
}

async function loadList(status = currentFilter) {
  const list = qs('#inbox-list');
  if (list) list.setAttribute('aria-busy', 'true');

  try {
    const response = await authFetch(
      `/api/recruit-admin?view=list${status ? `&status=${encodeURIComponent(status)}` : ''}`
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
      setGlobalError(data.error === 'not-configured'
        ? 'The backend is not configured yet. Add the Supabase environment variables in Vercel.'
        : 'Could not load applications.');
      return;
    }

    renderList(data.applications || []);
  } catch {
    // authFetch already redirected on 401; anything else is a network issue.
    setGlobalError('Could not reach the server.');
  } finally {
    if (list) list.removeAttribute('aria-busy');
  }
}

function initInbox() {
  qs('#inbox-list')?.addEventListener('click', (event) => {
    const row = event.target.closest('.inbox-row');
    if (row) openThread(row.dataset.id);
  });

  qs('#inbox-filters')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-status]');
    if (!chip) return;

    currentFilter = chip.dataset.status || '';

    qs('#inbox-filters').querySelectorAll('.filter-chip').forEach((el) => {
      el.classList.toggle('filter-chip--active', el === chip);
    });

    loadList();
  });

  qs('#refresh-list')?.addEventListener('click', () => loadList());

  qs('#back-to-list')?.addEventListener('click', () => {
    showView('inbox');
    loadList();
  });

  qs('#logout')?.addEventListener('click', () => logout());

  window.setInterval(() => {
    if (document.hidden) return;
    if (qs('#view-inbox')?.hidden) return;
    loadList();
  }, LIST_REFRESH_MS);
}

/* ── Thread ─────────────────────────────────────────────── */

function renderThread(app) {
  const name = qs('#thread-name');
  if (name) name.textContent = app.name;

  const meta = qs('#thread-meta');
  if (meta) meta.textContent = `Applied ${formatStamp(app.createdAt)} · Ref ${app.reference}`;

  const status = qs('#thread-status');
  if (status) {
    status.textContent = STATUS_LABELS[app.status] || app.status;
    status.dataset.status = app.status;
  }

  const details = qs('#thread-details');
  if (details) {
    details.innerHTML = `
      <div><dt>In-game name</dt><dd>${escapeHTML(app.ign)}</dd></div>
      <div><dt>Discord</dt><dd>${escapeHTML(app.discord)}</dd></div>
    `;
  }

  const messages = qs('#thread-messages');
  if (messages) {
    messages.innerHTML = `
      <article class="msg msg--applicant">
        <p class="msg__who">Applicant <span class="msg__time">${escapeHTML(formatStamp(app.createdAt))}</span></p>
        <p class="msg__body">${escapeHTML(app.message)}</p>
      </article>
      ${(app.replies || []).map((reply) => {
        const fromApplicant = reply.author === 'applicant';

        return `
        <article class="msg ${fromApplicant ? 'msg--applicant' : 'msg--staff'}">
          <p class="msg__who">${fromApplicant ? escapeHTML(app.ign || 'Applicant') : 'You'} <span class="msg__time">${escapeHTML(formatStamp(reply.createdAt))}</span></p>
          <p class="msg__body">${escapeHTML(reply.body)}</p>
        </article>
      `;
      }).join('')}
    `;
  }

  qs('#close-thread')?.toggleAttribute('hidden', app.status === 'closed');
  qs('#reopen-thread')?.toggleAttribute('hidden', app.status !== 'closed');

  const reply = qs('#reply-body');
  if (reply) reply.disabled = app.status === 'closed';
  const send = qs('#send-reply');
  if (send) send.disabled = app.status === 'closed';
}

async function openThread(id) {
  if (!id) return;

  currentId = id;
  showView('thread');
  setGlobalError('');

  try {
    const response = await authFetch(
      `/api/recruit-admin?view=thread&id=${encodeURIComponent(id)}`
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
      setGlobalError('Could not open that application.');
      showView('inbox');
      return;
    }

    renderThread(data.application);
  } catch {
    setGlobalError('Could not reach the server.');
  }
}

function initThreadActions() {
  const form = qs('#reply-form');
  const body = qs('#reply-body');
  const counter = qs('#reply-count');

  if (body && counter) {
    const update = () => { counter.textContent = `${body.value.length} / 2000`; };
    body.addEventListener('input', update);
    update();
  }

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();

    const error = qs('#reply-error');
    const button = qs('#send-reply');
    const text = body?.value.trim() || '';

    if (error) error.hidden = true;

    if (!text) {
      if (error) { error.textContent = 'Write a reply first.'; error.hidden = false; }
      return;
    }

    if (button) { button.disabled = true; button.textContent = 'Sending…'; }

    try {
      const response = await authFetch('/api/recruit-admin', {
        method: 'POST',
        body: JSON.stringify({ action: 'reply', id: currentId, body: text }),
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        if (error) { error.textContent = 'Could not send the reply. Try again.'; error.hidden = false; }
        return;
      }

      if (body) { body.value = ''; if (counter) counter.textContent = '0 / 2000'; }
      await openThread(currentId);
    } catch {
      if (error) { error.textContent = 'Could not reach the server.'; error.hidden = false; }
    } finally {
      if (button) { button.disabled = false; button.textContent = 'Send reply'; }
    }
  });

  const setStatus = async (status) => {
    try {
      const response = await authFetch('/api/recruit-admin', {
        method: 'POST',
        body: JSON.stringify({ action: 'status', id: currentId, status }),
      });

      if (response.ok) await openThread(currentId);
    } catch {
      setGlobalError('Could not update the status.');
    }
  };

  qs('#close-thread')?.addEventListener('click', () => setStatus('closed'));
  qs('#reopen-thread')?.addEventListener('click', () => setStatus('new'));
}

/* ── Boot ───────────────────────────────────────────────── */

async function openInbox() {
  showView('inbox');

  const user = qs('#inbox-user');
  if (user) user.textContent = session?.email || '';

  await loadList();
}

async function boot() {
  initLogin();
  initInbox();
  initThreadActions();
  showView('login');

  session = loadSession();
  if (!session?.accessToken) return;

  if (Number(session.expiresAt || 0) - 60000 > Date.now()) {
    openInbox();
    return;
  }

  const refreshed = await refreshSession();
  if (refreshed) openInbox();
  else logout();
}

boot();
