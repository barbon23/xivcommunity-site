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

import { escapeHTML } from '../utils/format.js';
import { qs } from '../utils/dom.js';

const API = '/api/recruit';
const POLL_MS = 15000;

const startedAt = Date.now();

const state = {
  reference: '',
  token: '',
  turnstileReady: false,
  pollTimer: null,
  lastSnapshot: '',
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

    turnstile.render(mount, {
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

/* ── Form ───────────────────────────────────────────────── */

function initForm() {
  const form = qs('#recruit-form');
  const message = qs('#field-message');
  const counter = qs('#message-count');

  if (message && counter) {
    const update = () => { counter.textContent = `${message.value.length} / 2000`; };
    message.addEventListener('input', update);
    update();
  }

  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors();

    const payload = {
      name: qs('#field-name')?.value || '',
      ign: qs('#field-ign')?.value || '',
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
        } else {
          showFormError(ERROR_MESSAGES[data.error] || ERROR_MESSAGES['server-error']);
        }
        return;
      }

      showSuccess(data.reference);
    } catch {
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
  check('discord', payload.discord, { label: 'Discord tag' });
  check('message', payload.message, { min: 20, max: 2000, label: 'Your message' });

  return errors;
}

/* ── Success view ───────────────────────────────────────── */

function showSuccess(reference) {
  state.reference = reference;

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

function renderThread(data) {
  const snapshot = JSON.stringify(data);
  if (snapshot === state.lastSnapshot) return;
  state.lastSnapshot = snapshot;

  const reference = qs('#thread-reference');
  if (reference) reference.textContent = data.reference;

  const status = qs('#thread-status');
  if (status) {
    status.textContent = STATUS_LABELS[data.status] || STATUS_LABELS.new;
    status.dataset.status = data.status;
  }

  const messages = qs('#thread-messages');
  if (!messages) return;

  messages.innerHTML = (data.messages || []).map((entry) => {
    const staff = entry.author === 'staff';
    return `
      <article class="msg ${staff ? 'msg--staff' : 'msg--applicant'}">
        <p class="msg__who">
          ${staff ? 'XIVCOMMUNITY officer' : 'You'}
          <span class="msg__time">${escapeHTML(formatStamp(entry.createdAt))}</span>
        </p>
        <p class="msg__body">${escapeHTML(entry.body)}</p>
      </article>
    `;
  }).join('');

  const poll = qs('#thread-poll');
  if (poll) {
    poll.textContent = data.status === 'closed'
      ? 'This thread is closed. Start a new application below if you need to reapply.'
      : 'Checking for replies every few seconds…';
  }

  const composer = qs('#thread-reply-form');
  if (composer) composer.hidden = data.status === 'closed';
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

function initThread(reference) {
  showView('thread');
  initThreadReply(reference);
  loadThread(reference);
  startPolling(reference);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.pollTimer) loadThread(reference);
  });
}

/* ── Boot ───────────────────────────────────────────────── */

async function boot() {
  initForm();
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

  try {
    const response = await fetch(API);
    const data = await response.json().catch(() => ({}));
    initTurnstile(data.turnstileSiteKey || '');
  } catch {
    // The form still works when verification is disabled server-side.
  }
}

boot();
