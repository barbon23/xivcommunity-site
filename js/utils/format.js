/**
 * format.js — Pure formatting helpers.
 * No DOM access, no side effects. All functions are importable independently.
 */

/**
 * Format an ISO date string to a human-readable date.
 * @param {string} isoDate — e.g. "2026-11-01"
 * @param {object} [opts]  — Intl.DateTimeFormat options
 * @returns {string}       — e.g. "November 1, 2026"
 */
export function formatDate(isoDate, opts = { year: 'numeric', month: 'long', day: 'numeric' }) {
  if (!isoDate) return '';
  try {
    const d = new Date(isoDate + 'T00:00:00');
    return new Intl.DateTimeFormat('en-PH', opts).format(d);
  } catch {
    return isoDate;
  }
}

/**
 * Format a date to a short string.
 * @param {string} isoDate
 * @returns {string} — e.g. "Nov 1, 2026"
 */
export function formatDateShort(isoDate) {
  return formatDate(isoDate, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * Return a reading-time label.
 * @param {number} minutes
 * @returns {string} — e.g. "4 min read"
 */
export function readingTime(minutes) {
  if (!minutes || minutes < 1) return '1 min read';
  return `${Math.round(minutes)} min read`;
}

/**
 * Get initials from an IGN or display name (up to 2 characters).
 * @param {string} name
 * @returns {string} — e.g. "XC"
 */
export function initials(name) {
  if (!name) return '?';
  const parts = name.trim().split(/[\s_\-]+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

/**
 * Slugify a string to a URL-safe identifier.
 * @param {string} str
 * @returns {string}
 */
export function slugify(str) {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Truncate a string to maxLen characters, appending "…".
 * @param {string} str
 * @param {number} maxLen
 * @returns {string}
 */
export function truncate(str, maxLen = 120) {
  if (!str || str.length <= maxLen) return str;
  return str.slice(0, maxLen).trimEnd() + '…';
}

/**
 * Return the URL slug for a blog post, falling back to the slugified title
 * so a post saved without an explicit slug still resolves.
 * @param {object} post
 * @returns {string}
 */
export function postSlug(post) {
  return post?.slug || slugify(post?.title || '');
}

/**
 * Format an ISO timestamp as a short relative time ("just now", "5 min ago").
 * Anything older than a week falls back to a short date.
 * @param {string} isoDate
 * @param {number} [now] — epoch ms, useful for deterministic tests
 * @returns {string}
 */
export function formatRelative(isoDate, now = Date.now()) {
  if (!isoDate) return '';

  const date = new Date(isoDate);
  const time = date.getTime();
  if (Number.isNaN(time)) return '';

  const diff = Math.max(0, now - time);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return 'just now';
  if (diff < hour) return `${Math.floor(diff / minute)} min ago`;
  if (diff < day) return `${Math.floor(diff / hour)} hr ago`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} d ago`;

  return new Intl.DateTimeFormat('en-PH', {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  }).format(date);
}

/**
 * Escape HTML special characters to prevent XSS when using innerHTML.
 * @param {string} str
 * @returns {string}
 */
export function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Map a role to its default category group. Used as the fallback when a
 * member has no category of their own in the data.
 * @param {string} role
 * @returns {"XIV MANAGEMENT"|"X1V EXCLUSIVE"|"XIV MEMBER"}
 */
export function roleCategory(role) {
  const map = {
    // XIV MANAGEMENT (staff)
    'Founder':              'XIV MANAGEMENT',
    'Community Master':     'XIV MANAGEMENT',
    'Head Admin':           'XIV MANAGEMENT',
    'Event Organizer':      'XIV MANAGEMENT',
    'Moderator':            'XIV MANAGEMENT',
    'Internal Affair':      'XIV MANAGEMENT',
    'Tag Checker':          'XIV MANAGEMENT',
    'Discipline & Warning': 'XIV MANAGEMENT',
    'Recruiter':            'XIV MANAGEMENT',
    'Graphics & Content':   'XIV MANAGEMENT',
    'Masterlist':           'XIV MANAGEMENT',
    'Webmaster':            'XIV MANAGEMENT',
    'Leaderboard':          'XIV MANAGEMENT',
    // X1V EXCLUSIVE
    'Sponsor':              'X1V EXCLUSIVE',
    'Streamer':             'X1V EXCLUSIVE',
    'Content Creator':      'X1V EXCLUSIVE',
    // XIV MEMBER
    'Compe':                'XIV MEMBER',
    'Casual':               'XIV MEMBER',
  };
  return map[role] || 'XIV MEMBER';
}

/** The three category groups, in display order. */
export const CATEGORIES = ['XIV MANAGEMENT', 'X1V EXCLUSIVE', 'XIV MEMBER'];

/**
 * A member's category: their own choice from the CMS editor, falling
 * back to the role's default category when the field is missing.
 * @param {object} member
 * @returns {"XIV MANAGEMENT"|"X1V EXCLUSIVE"|"XIV MEMBER"}
 */
export function memberCategory(member) {
  if (member && CATEGORIES.includes(member.category)) return member.category;
  return roleCategory(member?.role);
}

/**
 * Map a category to its CSS tag modifier class.
 * @param {string} category
 * @returns {string}
 */
export function categoryClass(category) {
  if (category === 'XIV MANAGEMENT') return 'tag--x1v-management';
  if (category === 'X1V EXCLUSIVE')  return 'tag--x1v-exclusive';
  return 'tag--x1v-member';
}

/**
 * Tag class for a member — coloured by their own category.
 * @param {object} member
 * @returns {string}
 */
export function memberTagClass(member) {
  return categoryClass(memberCategory(member));
}

/**
 * Return a role sort weight (lower = higher in list). Unknown roles sort last.
 * @param {string} role
 * @returns {number}
 */
export function roleWeight(role) {
  const weights = {
    'Founder':              0,
    'Community Master':     1,
    'Head Admin':           2,
    'Event Organizer':      3,
    'Moderator':            4,
    'Internal Affair':      5,
    'Discipline & Warning': 6,
    'Tag Checker':          7,
    'Recruiter':            8,
    'Graphics & Content':   9,
    'Masterlist':           10,
    'Webmaster':            11,
    'Leaderboard':          12,
    'Sponsor':              13,
    'Streamer':             14,
    'Content Creator':      15,
    'Compe':                16,
    'Casual':               17,
  };
  return weights[role] ?? 99;
}
