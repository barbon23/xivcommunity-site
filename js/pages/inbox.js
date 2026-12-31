/**
 * inbox.js — Officer inbox for recruitment applications.
 *
 * Standalone page (no site navbar): sign in with the Supabase admin account,
 * list applications, open a thread and reply. The visitor sees replies on
 * recruit.html?ref=… within one poll.
 */

import { escapeHTML, formatRelative } from '../utils/format.js';
import { qs } from '../utils/dom.js';

const STORAGE_KEY = 'xiv-recruit-session';
const SEEN_KEY = 'xiv-recruit-inbox-seen';
const BASE_TITLE = document.title;
const LIST_REFRESH_MS = 30000;
const THREAD_REFRESH_MS = 15000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_LABELS = {
  new: 'New',
  replied: 'Replied',
  closed: 'Closed',
};

const TEMPLATES = {
  greeting:
    'Hi {name}, thanks for applying to XIVCOMMUNITY! I am one of the officers reviewing your application. Do you have a few minutes to chat about your experience and availability?',
  'need-info':
    'Thanks for your application, {name}. Before we decide, could you tell us a little more about your availability, your current rank, and what you are looking for in a clan?',
  accepted:
    'Welcome to XIVCOMMUNITY, {name}! Your application has been accepted. Please join our Discord at https://discord.gg/xivcommunity and an officer will get you set up.',
  declined:
    'Hi {name}, thank you for taking the time to apply to XIVCOMMUNITY. We are not able to offer you a spot right now, but you are welcome to apply again in the future.',
  closing:
    'Thanks for chatting with us, {name}. I will close this thread now. If anything changes, you can start a new application anytime.',
};

let session = null;
let applications = [];
let currentId = '';
let currentApp = null;
let currentFilter = '';
let currentSearch = '';
let sending = false;
let threadTimer = null;
let lastThreadSnapshot = '';
let searchTimer = null;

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

/* ── Seen state (per officer device, no schema change) ──── */

function loadSeen() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveSeen(map) {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(map));
  } catch {
    // Private mode or storage disabled — the status pills still work.
  }
}

function markSeen(app) {
  if (!app?.id) return;

  const map = loadSeen();
  const lastReply = Array.isArray(app.replies) ? app.replies[app.replies.length - 1] : null;
  map[app.id] = lastReply?.createdAt || app.lastActivityAt || app.createdAt || new Date().toISOString();

  const keys = Object.keys(map);
  if (keys.length > 300) {
    for (const key of keys.slice(0, keys.length - 300)) delete map[key];
  }

  saveSeen(map);
}

/**
 * Store the read timestamp on the application so every officer's unread badge
 * clears, not just this browser. Older projects without the column keep using
 * the local seen map and simply ignore the failed write.
 */
async function markSharedRead(app) {
  if (!app?.id) return;

  const readAt = new Date().toISOString();
  app.staffReadAt = readAt;

  const local = applications.find((item) => item.id === app.id);
  if (local) local.staffReadAt = readAt;

  try {
    await authFetch('/api/recruit-admin', {
      method: 'POST',
      body: JSON.stringify({ action: 'read', id: app.id }),
    });
  } catch {
    // The local timestamp still clears the badge until the next refresh.
  }

  updateTitle(applications.filter((item) => isUnread(item, loadSeen())).length);
}

function isUnread(app, seen) {
  if (app.lastAuthor && app.lastAuthor !== 'applicant') return false;

  // Prefer the shared officer read timestamp, but keep the local one as a
  // fallback for projects that have not run the staff_read_at migration.
  const readAt = [app.staffReadAt, seen[app.id]]
    .map((value) => new Date(value || 0).getTime())
    .filter((time) => Number.isFinite(time) && time > 0)
    .sort((a, b) => b - a)[0] || 0;

  if (!readAt) return app.status === 'new';

  const activity = new Date(app.lastActivityAt || app.createdAt).getTime();
  return Number.isFinite(activity) && activity > readAt;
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

function updateTitle(unread) {
  document.title = unread > 0 ? `(${unread}) Recruitment inbox` : BASE_TITLE;
}

function threadIdFromHash() {
  const match = window.location.hash.match(/^#thread=([0-9a-f-]{36})$/i);
  return match && UUID_RE.test(match[1]) ? match[1] : '';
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
          if (data.error === 'not-configured') {
            error.textContent = 'The backend is not configured yet. Add the Supabase environment variables in Vercel.';
          } else if (data.error === 'forbidden') {
            error.textContent = 'This account is not authorized to access the officer inbox.';
          } else if (data.error === 'server-error') {
            error.textContent = 'Could not sign in right now. Please try again.';
          } else {
            error.textContent = 'Wrong email or password.';
          }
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
  stopThreadPolling();

  currentId = '';
  currentApp = null;
  applications = [];
  lastThreadSnapshot = '';
  currentFilter = '';
  currentSearch = '';
  document.title = BASE_TITLE;

  const search = qs('#inbox-search');
  if (search) search.value = '';
  qs('#inbox-filters')?.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.classList.toggle('filter-chip--active', !chip.dataset.status);
  });

  if (window.location.hash) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  showView('login');
  setGlobalError(message);
}

/* ── Inbox list ─────────────────────────────────────────── */

function visibleApplications() {
  const query = currentSearch.trim().toLowerCase();

  return applications
    .filter((app) => {
      if (currentFilter && app.status !== currentFilter) return false;
      if (!query) return true;

      return [app.name, app.ign, app.uid, app.discord, app.reference, app.preview]
        .some((value) => String(value || '').toLowerCase().includes(query));
    })
    // Most recently active threads first, so a reply on an older application
    // never sits below stale ones just because it was submitted later.
    .sort((a, b) => {
      const aTime = new Date(a.lastActivityAt || a.createdAt).getTime() || 0;
      const bTime = new Date(b.lastActivityAt || b.createdAt).getTime() || 0;
      return bTime - aTime;
    });
}

function updateCounts() {
  const counts = { all: applications.length, new: 0, replied: 0, closed: 0 };

  for (const app of applications) {
    counts[app.status] = (counts[app.status] || 0) + 1;
  }

  document.querySelectorAll('.filter-chip__count').forEach((el) => {
    const value = counts[el.dataset.count] || 0;
    el.textContent = value ? String(value) : '';
  });
}

function renderList() {
  const list = qs('#inbox-list');
  const empty = qs('#inbox-empty');
  if (!list) return;

  const seen = loadSeen();
  const visible = visibleApplications();
  const unreadTotal = applications.filter((app) => isUnread(app, seen)).length;

  list.innerHTML = visible.map((app) => {
    const unread = isUnread(app, seen);
    const replyLabel = `${app.replyCount} ${app.replyCount === 1 ? 'reply' : 'replies'}`;

    return `
    <button class="inbox-row${unread ? ' inbox-row--unread' : ''}" type="button" data-id="${escapeHTML(app.id)}">
      <span class="inbox-row__main">
        <span class="inbox-row__name">
          ${unread ? '<span class="inbox-row__dot" aria-hidden="true"></span>' : ''}
          ${escapeHTML(app.name)}
        </span>
        <span class="inbox-row__ign">${escapeHTML(app.ign)}${app.uid ? ` · UID ${escapeHTML(app.uid)}` : ''}</span>
        <span class="inbox-row__meta">${escapeHTML(app.discord)} · ${replyLabel} · ${escapeHTML(formatRelative(app.lastActivityAt || app.createdAt))}</span>
        ${app.preview ? `<span class="inbox-row__preview">${escapeHTML(app.preview)}</span>` : ''}
      </span>
      ${statusPill(app.status)}
    </button>
  `;
  }).join('');

  if (empty) {
    empty.hidden = visible.length > 0;
    empty.textContent = applications.length === 0
      ? 'No applications yet.'
      : 'No applications match your search or filter.';
  }

  updateCounts();
  updateTitle(unreadTotal);
  setGlobalError('');
}

async function loadList() {
  const list = qs('#inbox-list');
  if (list) list.setAttribute('aria-busy', 'true');

  try {
    const response = await authFetch('/api/recruit-admin?view=list');
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
      setGlobalError(
        data.error === 'forbidden'
          ? 'This account is not on the officer allowlist. Ask an admin to add it to ADMIN_EMAILS.'
          : data.error === 'not-configured'
            ? 'The backend is not configured yet. Add the Supabase environment variables in Vercel.'
            : 'Could not load applications.'
      );
      return;
    }

    applications = Array.isArray(data.applications) ? data.applications : [];
    renderList();
  } catch (error) {
    // authFetch already redirected on 401; anything else is a network issue.
    if (error?.message !== 'unauthorized') setGlobalError('Could not reach the server.');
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

    renderList();
  });

  qs('#inbox-search')?.addEventListener('input', (event) => {
    const value = event.target.value;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      currentSearch = value;
      renderList();
    }, 120);
  });

  qs('#refresh-list')?.addEventListener('click', () => loadList());

  qs('#back-to-list')?.addEventListener('click', () => {
    stopThreadPolling();
    currentId = '';
    currentApp = null;
    lastThreadSnapshot = '';

    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    showView('inbox');
    loadList();
  });

  qs('#logout')?.addEventListener('click', () => logout());

  window.setInterval(() => {
    if (document.hidden || !session) return;
    if (qs('#view-inbox')?.hidden) return;
    loadList();
  }, LIST_REFRESH_MS);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !session) return;

    if (!qs('#view-thread')?.hidden && currentId) {
      loadThread(currentId, { silent: true });
    } else if (!qs('#view-inbox')?.hidden) {
      loadList();
    }
  });

  window.addEventListener('hashchange', () => {
    if (!session) return;

    const id = threadIdFromHash();
    if (id && id !== currentId) openThread(id, { updateHash: false });
  });
}

/* ── Thread ─────────────────────────────────────────────── */

function renderThread(app) {
  const snapshot = JSON.stringify(app);
  if (snapshot === lastThreadSnapshot) return;
  lastThreadSnapshot = snapshot;

  currentApp = app;

  const name = qs('#thread-name');
  if (name) name.textContent = app.name;

  const meta = qs('#thread-meta');
  if (meta) meta.textContent = `Applied ${formatStamp(app.createdAt)} · Ref ${app.reference}`;

  const status = qs('#thread-status');
  if (status) {
    status.textContent = STATUS_LABELS[app.status] || app.status;
    status.dataset.status = app.status;
  }

  const preview = qs('#open-applicant-view');
  if (preview) {
    preview.href = `/recruit.html?ref=${encodeURIComponent(app.reference)}`;
  }

  const details = qs('#thread-details');
  if (details) {
    details.innerHTML = `
      <div><dt>In-game name</dt><dd>${escapeHTML(app.ign)}</dd></div>
      ${app.uid ? `<div><dt>CODM UID</dt><dd>${escapeHTML(app.uid)}</dd></div>` : ''}
      <div><dt>Discord</dt><dd>${escapeHTML(app.discord)}</dd></div>
    `;
  }

  const messages = qs('#thread-messages');
  if (messages) {
    messages.innerHTML = `
      <article class="msg msg--applicant">
        <p class="msg__who">Applicant <span class="msg__time" title="${escapeHTML(formatStamp(app.createdAt))}">${escapeHTML(formatRelative(app.createdAt))}</span></p>
        <p class="msg__body">${escapeHTML(app.message)}</p>
      </article>
      ${(app.replies || []).map((reply) => {
        const fromApplicant = reply.author === 'applicant';

        return `
        <article class="msg ${fromApplicant ? 'msg--applicant' : 'msg--staff'}">
          <p class="msg__who">${fromApplicant ? escapeHTML(app.ign || 'Applicant') : 'You'} <span class="msg__time" title="${escapeHTML(formatStamp(reply.createdAt))}">${escapeHTML(formatRelative(reply.createdAt))}</span></p>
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

  const seen = loadSeen();
  const wasUnread = isUnread(app, seen);

  markSeen(app);

  if (wasUnread || !app.staffReadAt) {
    markSharedRead(app);
  } else {
    updateTitle(applications.filter((item) => isUnread(item, seen)).length);
  }
}

async function loadThread(id, { silent = false } = {}) {
  try {
    const response = await authFetch(
      `/api/recruit-admin?view=thread&id=${encodeURIComponent(id)}`
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
      if (!silent) {
        setGlobalError('Could not open that application.');
        showView('inbox');
        if (window.location.hash) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        }
      }
      return false;
    }

    // Ignore a slow response if the officer already opened another thread.
    if (currentId !== id) return false;

    renderThread(data.application);

    const live = qs('#thread-live');
    if (live) {
      const checked = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      live.textContent = `Updates automatically every 15 seconds · last checked ${checked}`;
    }

    return true;
  } catch (error) {
    if (error?.message !== 'unauthorized' && !silent) {
      setGlobalError('Could not reach the server.');
    }
    return false;
  }
}

function stopThreadPolling() {
  if (threadTimer !== null) {
    window.clearInterval(threadTimer);
    threadTimer = null;
  }
}

function startThreadPolling() {
  stopThreadPolling();

  threadTimer = window.setInterval(() => {
    if (document.hidden || !currentId || sending) return;
    if (qs('#view-thread')?.hidden) return;
    loadThread(currentId, { silent: true });
  }, THREAD_REFRESH_MS);
}

async function openThread(id, { updateHash = true } = {}) {
  if (!id || !UUID_RE.test(id)) return;

  currentId = id;
  currentApp = null;
  lastThreadSnapshot = '';
  showView('thread');
  setGlobalError('');
  stopThreadPolling();
  window.scrollTo({ top: 0, behavior: 'smooth' });

  if (updateHash) {
    window.history.replaceState(null, '', `#thread=${id}`);
  }

  const ok = await loadThread(id);
  if (ok) startThreadPolling();
}

function applyTemplate(key) {
  const template = TEMPLATES[key];
  if (!template) return;

  const body = qs('#reply-body');
  if (!body) return;

  const name = currentApp?.name || 'there';
  body.value = template.replace(/\{name\}/g, name);
  body.dispatchEvent(new Event('input'));
  body.focus();
  body.setSelectionRange(body.value.length, body.value.length);
}

function initThreadActions() {
  const form = qs('#reply-form');
  const body = qs('#reply-body');
  const counter = qs('#reply-count');
  const template = qs('#reply-template');

  if (body && counter) {
    const update = () => { counter.textContent = `${body.value.length} / 2000`; };
    body.addEventListener('input', update);
    update();
  }

  template?.addEventListener('change', (event) => {
    applyTemplate(event.target.value);
    event.target.value = '';
  });

  body?.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      form?.requestSubmit();
    }
  });

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sending) return;

    const error = qs('#reply-error');
    const button = qs('#send-reply');
    const text = body?.value.trim() || '';

    if (error) error.hidden = true;

    if (!text) {
      if (error) { error.textContent = 'Write a reply first.'; error.hidden = false; }
      return;
    }

    sending = true;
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

      lastThreadSnapshot = '';
      await loadThread(currentId);
      await loadList();
    } catch (err) {
      if (err?.message !== 'unauthorized' && error) {
        error.textContent = 'Could not reach the server.';
        error.hidden = false;
      }
    } finally {
      sending = false;
      if (button) { button.disabled = false; button.textContent = 'Send reply'; }
    }
  });

  const setStatus = async (status) => {
    try {
      const response = await authFetch('/api/recruit-admin', {
        method: 'POST',
        body: JSON.stringify({ action: 'status', id: currentId, status }),
      });

      if (!response.ok) {
        setGlobalError('Could not update the status.');
        return;
      }

      lastThreadSnapshot = '';
      await loadThread(currentId);
      await loadList();
    } catch (err) {
      if (err?.message !== 'unauthorized') setGlobalError('Could not update the status.');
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

  const deepLink = threadIdFromHash();
  if (deepLink) await openThread(deepLink, { updateHash: false });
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
