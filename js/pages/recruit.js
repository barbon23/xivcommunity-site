/**
 * recruit.js — Page entry file for recruit.html.
 *
 * Three views on one page:
 *   1. form     — the application form (default)
 *   2. success  — the reference code shown right after submitting
 *   3. thread   — recruit.html?ref=XXXX-XXXX, the two-way chat, polled
 *                 every 15s so the applicant sees officer replies.
 *
 * All traffic goes to /api/recruit; the Supabase keys never reach the browser.
 */

import { escapeHTML, formatRelative } from '../utils/format.js';
import { qs } from '../utils/dom.js';
import CONFIG from '../config.js';

const API = '/api/recruit';
const POLL_MS = 15000;
const BASE_TITLE = document.title;
const STORAGE_REF = 'xiv-recruit-last-reference';
const STORAGE_SEEN = 'xiv-recruit-seen:';

const startedAt = Date.now();

const state = {
  reference: '',
  token: '',
  turnstileReady: false,
  turnstileWidgetId: null,
  pollTimer: null,
  lastSnapshot: '',
  lastChecked: 0,
};

const STATUS_LABELS = {
  new: 'Waiting for a reply',
  replied: 'Officer replied',
  closed: 'Thread closed',
};

/** Read a query-string parameter. */
function getParam(name) {
  return new URLSearchParams(window.location.search).get(name) || '';
}

/** Show one view and hide the other two. */
function showView(name) {
  ['form', 'success', 'thread'].forEach((view) => {
    const el = qs(`#view-${view}`);
    if (el) el.hidden = view !== name;
  });
}

/* ── Remembering the last reference on this device ───────── */

function readStoredReference() {
  try {
    return normalizeReference(localStorage.getItem(STORAGE_REF) || '');
  } catch {
    return '';
  }
}

function storeReference(reference) {
  if (!reference) return;
  try {
    localStorage.setItem(STORAGE_REF, reference);
  } catch {
    // Private mode or storage disabled — the lookup box still works.
  }
}

function readSeen(reference) {
  try {
    return localStorage.getItem(STORAGE_SEEN + reference) || '';
  } catch {
    return '';
  }
}

function markSeen(reference, isoDate) {
  if (!reference || !isoDate) return;
  try {
    localStorage.setItem(STORAGE_SEEN + reference, isoDate);
  } catch {
    // Ignore storage failures.
  }
}

function forgetReference(reference) {
  try {
    localStorage.removeItem(STORAGE_REF);
    if (reference) localStorage.removeItem(STORAGE_SEEN + reference);
  } catch {
    // Ignore storage failures.
  }
}

/** Count officer messages newer than the last time this device opened the thread. */
function countUnread(messages, reference) {
  const seen = readSeen(reference);
  const seenAt = seen ? new Date(seen).getTime() : 0;

  return messages.filter((entry) => {
    if (entry.author !== 'staff') return false;
    const time = new Date(entry.createdAt).getTime();
    return Number.isNaN(time) || !seenAt || time > seenAt;
  }).length;
}

/* ── Errors ─────────────────────────────────────────────── */

function clearErrors() {
  document.querySelectorAll('.field-error').forEach((el) => {
    el.hidden = true;
    el.textContent = '';
  });

  const formError = qs('#form-error');
  if (formError) {
    formError.hidden = true;
    formError.textContent = '';
  }
}

function showFieldError(name, message) {
  const input = qs(`#field-${name}`);
  const error = qs(`#err-${name}`);
  if (error) {
    error.textContent = message;
    error.hidden = false;
  }
  if (input) input.setAttribute('aria-invalid', 'true');
}

function showFormError(message) {
  const el = qs('#form-error');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

const ERROR_MESSAGES = {
  'not-configured': 'This form is not connected yet. Please try again later.',
  'too-fast': 'That was quick — please take a moment and try again.',
  captcha: 'Please complete the verification and try again.',
  'rate-limited': 'Too many attempts from this device. Please try again later.',
  'save-failed': 'We could not save your application. Please try again.',
  'server-error': 'Something went wrong on our side. Please try again.',
  closed: 'This thread is closed. Start a new application if you need to reapply.',
  'not-found': 'No application found for that reference code.',
  network: 'Could not reach the server. Check your connection and try again.',
};

/* ── Cloudflare Turnstile ───────────────────────────────── */

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => resolve(window.turnstile);
    script.onerror = () => reject(new Error('turnstile-load-failed'));
    document.head.append(script);
  });
}

async function initTurnstile(siteKey) {
  if (!siteKey) return;

  const mount = qs('#turnstile');
  if (!mount) return;

  try {
    const turnstile = await loadTurnstileScript();
    mount.hidden = false;

    state.turnstileWidgetId = turnstile.render(mount, {
      sitekey: siteKey,
      theme: 'light',
      callback: (token) => { state.token = token; },
      'expired-callback': () => { state.token = ''; },
      'error-callback': () => { state.token = ''; },
    });

    state.turnstileReady = true;
  } catch {
    // Verification is skipped server-side when no secret is configured, so a
    // blocked widget script must not block the form.
    mount.hidden = true;
  }
}

/** Give the next submit a fresh one-time Turnstile token after a failure. */
function resetTurnstile() {
  state.token = '';
  if (!state.turnstileReady || state.turnstileWidgetId === null) return;
  try {
    window.turnstile?.reset(state.turnstileWidgetId);
  } catch {
    // The widget will report its own error callback if it cannot reset.
  }
}

/* ── Form ───────────────────────────────────────────────── */

function initForm() {
  const form = qs('#recruit-form');
  const message = qs('#field-message');
  const counter = qs('#message-count');
  const uid = qs('#field-uid');

  if (message && counter) {
    const update = () => { counter.textContent = `${message.value.length} / 2000`; };
    message.addEventListener('input', update);
    update();
  }

  // CODM UIDs are numeric. Strip anything else as it is typed or pasted.
  uid?.addEventListener('input', () => {
    const digits = uid.value.replace(/\D/g, '').slice(0, 25);
    if (uid.value !== digits) uid.value = digits;
  });

  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors();

    const payload = {
      name: qs('#field-name')?.value || '',
      ign: qs('#field-ign')?.value || '',
      uid: qs('#field-uid')?.value || '',
      discord: qs('#field-discord')?.value || '',
      message: qs('#field-message')?.value || '',
      website: qs('#field-website')?.value || '',
      startedAt,
      token: state.token,
    };

    const localErrors = validateLocally(payload);
    if (Object.keys(localErrors).length) {
      Object.entries(localErrors).forEach(([field, text]) => showFieldError(field, text));
      return;
    }

    const button = qs('#recruit-submit');
    if (button) {
      button.disabled = true;
      button.textContent = 'Sending…';
    }

    try {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        if (data.fields) {
          Object.entries(data.fields).forEach(([field, text]) => showFieldError(field, text));
        } else if (data.error === 'captcha') {
          showFormError(
            data.reason === 'captcha-unavailable'
              ? 'Verification is temporarily unavailable. Please try again in a moment.'
              : ERROR_MESSAGES.captcha
          );
        } else {
          showFormError(ERROR_MESSAGES[data.error] || ERROR_MESSAGES['server-error']);
        }
        resetTurnstile();
        return;
      }

      showSuccess(data.reference);
    } catch {
      resetTurnstile();
      showFormError(ERROR_MESSAGES.network);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = 'Send application';
      }
    }
  });
}

function validateLocally(payload) {
  const errors = {};
  const check = (field, value, { min = 1, max = 40, label } = {}) => {
    const text = String(value || '').trim();
    if (!text) errors[field] = `${label} is required.`;
    else if (text.length < min) errors[field] = `${label} needs at least ${min} characters.`;
    else if (text.length > max) errors[field] = `${label} must be under ${max} characters.`;
  };

  check('name', payload.name, { label: 'Your name' });
  check('ign', payload.ign, { label: 'In-game name' });
  check('uid', payload.uid, { min: 6, max: 25, label: 'CODM UID' });
  check('discord', payload.discord, { label: 'Discord tag' });
  check('message', payload.message, { min: 20, max: 2000, label: 'Your message' });

  if (!errors.uid && !/^\d{6,25}$/.test(String(payload.uid || '').trim())) {
    errors.uid = 'Enter the numeric UID from your CODM profile.';
  }

  return errors;
}

/* ── Lookup form (check an existing application) ────────── */

function normalizeReference(value) {
  const digits = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (digits.length !== 8) return '';
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}

function initLookup() {
  const form = qs('#lookup-form');
  if (!form) return;

  const input = qs('#lookup-code');
  const error = qs('#lookup-error');

  input?.addEventListener('input', () => {
    const caret = input.selectionStart;
    input.value = input.value.toUpperCase();
    if (caret !== null) input.setSelectionRange(caret, caret);
    if (error) error.hidden = true;
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (error) error.hidden = true;

    const reference = normalizeReference(input?.value);

    if (!reference) {
      if (error) {
        error.textContent = 'Enter the 8-character code from your application.';
        error.hidden = false;
      }
      input?.focus();
      return;
    }

    window.location.href = `?ref=${encodeURIComponent(reference)}`;
  });
}

/* ── Resume card (last application on this device) ───────── */

async function initResume() {
  const card = qs('#resume-card');
  if (!card) return;

  // The thread view already shows everything; don't fetch twice.
  if (getParam('ref')) {
    card.hidden = true;
    return;
  }

  const reference = readStoredReference();
  if (!reference) {
    card.hidden = true;
    return;
  }

  const code = qs('#resume-reference');
  if (code) code.textContent = reference;

  const open = qs('#resume-open');
  if (open) open.href = `?ref=${encodeURIComponent(reference)}`;

  const status = qs('#resume-status');
  if (status) {
    status.textContent = 'Checking your latest update…';
    delete status.dataset.tone;
  }

  card.hidden = false;

  qs('#resume-forget')?.addEventListener('click', () => {
    forgetReference(reference);
    card.hidden = true;
  });

  try {
    const response = await fetch(`${API}?ref=${encodeURIComponent(reference)}`);
    const data = await response.json().catch(() => ({}));

    if (response.status === 404) {
      forgetReference(reference);
      card.hidden = true;
      return;
    }

    if (!response.ok || !data.ok) {
      if (status) status.textContent = 'Your last application is saved on this device.';
      return;
    }

    const messages = Array.isArray(data.messages) ? data.messages : [];
    const unread = countUnread(messages, reference);
    const last = messages[messages.length - 1];

    if (status) {
      if (unread) {
        status.textContent = unread === 1
          ? 'You have a new reply from an officer.'
          : `You have ${unread} new replies from an officer.`;
        status.dataset.tone = 'unread';
      } else {
        const label = STATUS_LABELS[data.status] || STATUS_LABELS.new;
        status.textContent = last
          ? `${label} · last update ${formatRelative(last.createdAt)}`
          : label;
        status.dataset.tone = data.status;
      }
    }
  } catch {
    if (status) status.textContent = 'Your last application is saved on this device.';
  }
}

/* ── Success view ───────────────────────────────────────── */

function showSuccess(reference) {
  state.reference = reference;
  storeReference(reference);

  const code = qs('#success-reference');
  if (code) code.textContent = reference;

  // Keep the thread reachable across refreshes and shares.
  window.history.replaceState({}, '', `?ref=${encodeURIComponent(reference)}`);

  showView('success');
  qs('#view-success')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function initSuccessActions() {
  qs('#copy-reference')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;

    try {
      await navigator.clipboard.writeText(state.reference || getParam('ref'));
      button.textContent = 'Copied';
      window.setTimeout(() => { button.textContent = 'Copy code'; }, 2000);
    } catch {
      button.textContent = 'Copy failed';
    }
  });

  qs('#open-thread')?.addEventListener('click', () => {
    window.location.href = `?ref=${encodeURIComponent(state.reference)}`;
  });
}

/* ── Thread view ────────────────────────────────────────── */

function formatStamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function updatePollNote(status) {
  const poll = qs('#thread-poll');
  if (!poll) return;

  if (status === 'closed') {
    poll.textContent = 'This thread is closed. Start a new application if you need to reapply.';
    return;
  }

  const checked = state.lastChecked
    ? new Date(state.lastChecked).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : '';

  poll.textContent = checked
    ? `Checking for replies every 15 seconds · last checked ${checked}`
    : 'Checking for replies every 15 seconds…';
}

function renderThread(data) {
  const snapshot = JSON.stringify(data);
  if (snapshot === state.lastSnapshot) {
    state.lastChecked = Date.now();
    updatePollNote(data.status);
    return;
  }

  const firstRender = !state.lastSnapshot;
  const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 200;
  state.lastSnapshot = snapshot;
  state.lastChecked = Date.now();

  const reference = qs('#thread-reference');
  if (reference) reference.textContent = data.reference;

  const uidWrap = qs('#thread-uid-wrap');
  const uid = qs('#thread-uid');
  if (uidWrap && uid) {
    uid.textContent = data.uid || '';
    uidWrap.hidden = !data.uid;
  }

  const status = qs('#thread-status');
  if (status) {
    status.textContent = STATUS_LABELS[data.status] || STATUS_LABELS.new;
    status.dataset.status = data.status;
  }

  const messages = qs('#thread-messages');
  if (!messages) return;

  const entries = Array.isArray(data.messages) ? data.messages : [];

  messages.innerHTML = entries.map((entry) => {
    const staff = entry.author === 'staff';
    const full = formatStamp(entry.createdAt);

    return `
      <article class="msg ${staff ? 'msg--staff' : 'msg--applicant'}">
        <p class="msg__who">
          ${staff ? 'XIVCOMMUNITY officer' : 'You'}
          <span class="msg__time" title="${escapeHTML(full)}">${escapeHTML(formatRelative(entry.createdAt))}</span>
        </p>
        <p class="msg__body">${escapeHTML(entry.body)}</p>
      </article>
    `;
  }).join('');

  const last = entries[entries.length - 1];
  if (last) markSeen(data.reference, last.createdAt);

  updatePollNote(data.status);

  const composer = qs('#thread-reply-form');
  if (composer) composer.hidden = data.status === 'closed';

  // When a new message arrives while the tab is in the background, flag it in
  // the tab title so the applicant notices on return.
  if (!firstRender && last?.author === 'staff' && document.hidden) {
    document.title = 'New officer reply — XIVCOMMUNITY';
  }

  if (!firstRender && last && nearBottom) {
    messages.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

async function loadThread(reference) {
  const errorBox = qs('#thread-error');

  try {
    const response = await fetch(`${API}?ref=${encodeURIComponent(reference)}`);
    const data = await response.json().catch(() => ({}));

    if (response.status === 404) {
      stopPolling();
      if (errorBox) {
        errorBox.textContent = 'No application found for that reference code.';
        errorBox.hidden = false;
      }
      return;
    }

    if (!response.ok) {
      if (errorBox) {
        errorBox.textContent = ERROR_MESSAGES[data.error] || ERROR_MESSAGES['server-error'];
        errorBox.hidden = false;
      }
      return;
    }

    if (errorBox) errorBox.hidden = true;
    renderThread(data);

    if (data.status === 'closed') stopPolling();
  } catch {
    if (errorBox) {
      errorBox.textContent = ERROR_MESSAGES.network;
      errorBox.hidden = false;
    }
  }
}

function startPolling(reference) {
  stopPolling();

  state.pollTimer = window.setInterval(() => {
    if (document.hidden) return; // skip while the tab is in the background
    loadThread(reference);
  }, POLL_MS);
}

function stopPolling() {
  if (state.pollTimer !== null) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function initThreadReply(reference) {
  const form = qs('#thread-reply-form');
  const input = qs('#thread-reply');
  const counter = qs('#thread-reply-count');
  const errorBox = qs('#thread-reply-error');
  const button = qs('#thread-reply-send');

  if (input && counter) {
    const update = () => { counter.textContent = `${input.value.length} / 2000`; };
    input.addEventListener('input', update);
    update();
  }

  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (errorBox) errorBox.hidden = true;

    const text = input?.value.trim() || '';

    if (!text) {
      if (errorBox) {
        errorBox.textContent = 'Write a message first.';
        errorBox.hidden = false;
      }
      return;
    }

    if (button) {
      button.disabled = true;
      button.textContent = 'Sending…';
    }

    try {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reply', ref: reference, message: text }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        if (errorBox) {
          errorBox.textContent = ERROR_MESSAGES[data.error] || ERROR_MESSAGES['server-error'];
          errorBox.hidden = false;
        }
        return;
      }

      if (input) input.value = '';
      if (counter) counter.textContent = '0 / 2000';
      state.lastSnapshot = '';
      await loadThread(reference);
    } catch {
      if (errorBox) {
        errorBox.textContent = ERROR_MESSAGES.network;
        errorBox.hidden = false;
      }
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = 'Send message';
      }
    }
  });
}

function initThreadChrome(reference) {
  qs('#thread-refresh')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = 'Refreshing…';

    await loadThread(reference);

    button.disabled = false;
    button.textContent = 'Refresh';
  });

  qs('#thread-copy-link')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const siteUrl = String(CONFIG.SITE_URL || window.location.origin).replace(/\/+$/, '');
    const link = `${siteUrl}/recruit?ref=${encodeURIComponent(reference)}`;

    try {
      await navigator.clipboard.writeText(link);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copy failed';
    }

    window.setTimeout(() => { button.textContent = 'Copy link'; }, 2000);
  });
}

function initThread(reference) {
  state.reference = reference;
  storeReference(reference);

  showView('thread');
  initThreadReply(reference);
  initThreadChrome(reference);
  loadThread(reference);
  startPolling(reference);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;

    document.title = BASE_TITLE;
    if (state.pollTimer) loadThread(reference);
  });
}

/* ── Boot ───────────────────────────────────────────────── */

async function boot() {
  initForm();
  initLookup();
  initSuccessActions();

  const reference = getParam('ref').trim();

  if (reference) {
    const normalized = reference.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

    if (normalized.length === 8) {
      const formatted = `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
      state.reference = formatted;
      initThread(formatted);
      return;
    }

    showView('form');
    showFormError('That reference code does not look right. Apply again to get a new one.');
    return;
  }

  showView('form');
  initResume();

  try {
    const response = await fetch(API);
    const data = await response.json().catch(() => ({}));
    initTurnstile(data.turnstileSiteKey || '');
  } catch {
    // The form still works when verification is disabled server-side.
  }
}

boot();
