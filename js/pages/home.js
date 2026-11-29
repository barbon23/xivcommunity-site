/**
 * home.js — Page entry file for index.html.
 * Wires up: hero avatar rows, member preview, latest posts, schedule,
 * testimonials, birthday celebrants and supporters.
 * All page copy/blocks render in site-content.js / page-content.js (main.js).
 */

import { loadSiteContent, whenSlotsMounted } from '../features/site-content.js';
import { fetchJSON } from '../utils/fetch-json.js';
import { escapeHTML, roleWeight } from '../utils/format.js';
import { renderAvatarRow } from '../components/avatar-row.js';
import { renderMemberCard, initCopyButtons } from '../components/member-card.js';
import { initMemberModal, wireProfilePopups } from '../components/member-modal.js';
import { renderLatestPosts } from '../features/blog-list.js';
import { initSchedule } from '../features/schedule.js';
import { staggerReveal } from '../features/reveal.js';
import { qs } from '../utils/dom.js';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const BIRTHDAY_DEFAULTS = {
  label: 'Month of {month}',
  heading: 'XIV Birthday Celebrants',
  sub: 'Celebrating our members as they mark another year of life and new memories.',
  badge: 'Enjoy your day!',
};

const MANILA_MONTH = new Intl.DateTimeFormat('en-US', {
  month: 'numeric',
  timeZone: 'Asia/Manila',
});

/** Parse the CMS date without letting the browser shift the day by timezone. */
function parseBirthday(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

/** Current month in the site's timezone (Philippine Standard Time). */
function manilaMonthIndex() {
  return Number(MANILA_MONTH.format(new Date())) - 1;
}

/**
 * Pick the month to display. A named month wins when it has birthdays;
 * otherwise Auto shows this month when it has birthdays, or the next month
 * that has one. This avoids hiding the section when the selected month and
 * the saved birth dates do not match.
 */
function chooseBirthdayMonth(celebrants, requestedMonth) {
  const requested = String(requestedMonth || 'Auto').trim().toLowerCase();
  const explicit = MONTH_NAMES.findIndex((month) => month.toLowerCase() === requested);
  if (explicit >= 0 && celebrants.some((entry) => entry.birthday.month === explicit + 1)) {
    return explicit;
  }

  const current = manilaMonthIndex();
  for (let offset = 0; offset < 12; offset += 1) {
    const monthIndex = (current + offset) % 12;
    if (celebrants.some((entry) => entry.birthday.month === monthIndex + 1)) {
      return monthIndex;
    }
  }

  return -1;
}

function birthdayDateText({ month, day, year }, showYear) {
  const monthName = MONTH_NAMES[month - 1] || '';
  return showYear ? `${monthName} ${day}, ${year}` : `${monthName} ${day}`;
}

function birthdayImageSrc(value) {
  const src = String(value || '').trim();
  if (!src) return '';
  if (src.startsWith('/') || /^https?:\/\//i.test(src)) return src;
  if (/^assets\//i.test(src)) return `/${src}`;
  return '';
}

function birthdayInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  const letters = parts
    .slice(0, 2)
    .map((part) => Array.from(part)[0] || '')
    .join('');
  return (letters || 'XIV').toUpperCase();
}

/** Replace a broken banner with the same initials fallback used for empty images. */
function wireBirthdayImageFallbacks(track) {
  const replaceImage = (image) => {
    const media = image.closest('.birthday-card__media');
    if (!media || !image.isConnected) return;

    media.textContent = '';
    const placeholder = document.createElement('div');
    placeholder.className = 'birthday-card__placeholder';
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.textContent = media.dataset.initials || 'XIV';
    media.append(placeholder);
  };

  track.querySelectorAll('.birthday-card__media img').forEach((image) => {
    image.addEventListener('error', () => replaceImage(image), { once: true });
    if (image.complete && image.naturalWidth === 0) replaceImage(image);
  });
}

/** Render avatar row(s) from members data */
async function initAvatarRows(content) {
  const containers = document.querySelectorAll('[data-avatar-row]');
  if (!containers.length) return;

  try {
    const { members } = await fetchJSON('/data/members.json');
    const subLabel = content?.hero?.socialProofSub ?? 'already play with us';

    containers.forEach(container => {
      container.innerHTML = renderAvatarRow({ members, max: 5, subLabel });
    });
  } catch {
    containers.forEach(c => { c.hidden = true; });
  }
}

/** Render 6 leaders/officers preview on home */
async function initMemberPreview() {
  const container = qs('#member-preview');
  if (!container) return;

  try {
    const { members } = await fetchJSON('/data/members.json');
    const priority = members
      .filter(m => ['Founder', 'Community Master', 'Head Admin', 'Event Organizer', 'Moderator'].includes(m.role))
      .sort((a, b) => roleWeight(a.role) - roleWeight(b.role))
      .slice(0, 6);

    if (!priority.length) {
      container.hidden = true;
      return;
    }

    container.innerHTML = priority.map((m) => renderMemberCard(m)).join('');
    staggerReveal(container, 60);
    initCopyButtons(container);
    initMemberModal();
    wireProfilePopups(container, () => priority);
  } catch {
    container.hidden = true;
  }
}

/** Render testimonials wall */
async function initTestimonials() {
  const container = qs('#testimonials-grid');
  if (!container) return;

  try {
    const { testimonials } = await fetchJSON('/data/testimonials.json');
    if (!testimonials.length) { container.closest('section')?.remove(); return; }

    container.innerHTML = testimonials.map(t => `
      <blockquote class="testimonial" data-reveal>
        <p class="testimonial__quote">"${escapeHTML(t.quote)}"</p>
        <footer class="testimonial__author">
          <div>
            <p class="testimonial__author-name">${escapeHTML(t.name)}</p>
            <p class="testimonial__author-source">${escapeHTML(t.source)}</p>
          </div>
        </footer>
      </blockquote>
    `).join('');

    staggerReveal(container, 80);
  } catch {
    container.closest('section')?.remove();
  }
}

/** Render the CMS-managed birthday spotlight. */
async function initBirthdays(content) {
  const section = qs('#birthdays');
  if (!section) return;

  const labelEl = qs('#birthdays-label', section);
  const headingEl = qs('#birthdays-heading', section);
  const subEl = qs('#birthdays-sub', section);
  const badgeEl = qs('#birthdays-badge', section);
  const track = qs('#birthdays-track', section);
  if (!labelEl || !headingEl || !subEl || !badgeEl || !track) return;

  const copy = { ...BIRTHDAY_DEFAULTS, ...(content?.birthdays || {}) };

  try {
    const data = await fetchJSON('/data/birthdays.json');
    const raw = Array.isArray(data?.celebrants) ? data.celebrants : [];
    const celebrants = raw
      .map((entry) => {
        const name = String(entry?.name || '').trim();
        const birthday = parseBirthday(entry?.birthday);
        if (!name || !birthday) return null;
        return {
          name,
          birthday,
          banner: birthdayImageSrc(entry?.banner),
        };
      })
      .filter(Boolean);

    const monthIndex = chooseBirthdayMonth(celebrants, data?.month);
    const visible = monthIndex < 0 ? [] : celebrants
      .filter((entry) => entry.birthday.month === monthIndex + 1)
      .sort((a, b) => a.birthday.day - b.birthday.day || a.name.localeCompare(b.name));

    if (!visible.length) {
      section.hidden = true;
      return;
    }

    const monthName = MONTH_NAMES[monthIndex];
    labelEl.textContent = String(copy.label || BIRTHDAY_DEFAULTS.label)
      .replace(/\{month\}/g, monthName);
    headingEl.textContent = String(copy.heading || BIRTHDAY_DEFAULTS.heading);
    subEl.textContent = String(copy.sub || BIRTHDAY_DEFAULTS.sub);

    const badgeText = String(copy.badge || '').trim();
    badgeEl.hidden = !badgeText;
    if (badgeText) {
      badgeEl.innerHTML = `${escapeHTML(badgeText)}
        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path d="M12 21s-7.5-4.6-9.7-9.1C.8 8.6 2.6 5 6.1 5c2.1 0 3.5 1.2 4.4 2.5C11.4 6.2 12.8 5 14.9 5c3.5 0 5.3 3.6 3.8 6.9C19.5 16.4 12 21 12 21Z"></path>
        </svg>`;
    }

    const showYear = Boolean(data?.showBirthYear);
    track.innerHTML = visible.map((entry, index) => {
      const initials = escapeHTML(birthdayInitials(entry.name));
      const name = escapeHTML(entry.name);
      const date = escapeHTML(birthdayDateText(entry.birthday, showYear));
      const media = entry.banner
        ? `<img src="${escapeHTML(entry.banner)}" alt="Birthday banner for ${name}"
                 width="600" height="600" loading="lazy" decoding="async">`
        : `<div class="birthday-card__placeholder" aria-hidden="true">${initials}</div>`;

      return `
        <article class="birthday-card" role="group" aria-roledescription="slide"
                 aria-label="${index + 1} of ${visible.length}">
          <div class="birthday-card__media" data-initials="${initials}">${media}</div>
          <div class="birthday-card__body">
            <h3 class="birthday-card__name">${name}</h3>
            <p class="birthday-card__date">Born on ${date}</p>
          </div>
        </article>
      `;
    }).join('');

    wireBirthdayImageFallbacks(track);
    section.hidden = false;
    initBirthdayCarousel(section);
  } catch (error) {
    console.info('[xiv birthdays] Could not load birthday celebrants.', error);
    section.hidden = true;
  }
}

/** Wire the birthday carousel after its cards are in the DOM. */
function initBirthdayCarousel(section) {
  const viewport = qs('#birthdays-viewport', section);
  const track = qs('#birthdays-track', section);
  const controls = qs('#birthdays-controls', section);
  const counter = qs('#birthdays-counter', section);
  const prev = qs('[data-birthdays-prev]', section);
  const next = qs('[data-birthdays-next]', section);
  const pause = qs('[data-birthdays-pause]', section);
  if (!viewport || !track || !controls || !counter || !prev || !next || !pause) return;

  const cards = Array.from(track.children);
  if (!cards.length) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let perView = 1;
  let maxIndex = 0;
  let activeIndex = 0;
  let autoTimer = null;
  let hoverPaused = false;
  let focusPaused = false;
  let userPaused = false;
  let inView = true;
  let scrollFrame = 0;
  let measureFrame = 0;

  const gap = () => {
    const styles = window.getComputedStyle(track);
    return Number.parseFloat(styles.columnGap || styles.gap || '0') || 0;
  };

  const step = () => {
    const width = cards[0]?.getBoundingClientRect().width || 0;
    return width + gap();
  };

  const maxScroll = () => Math.max(0, viewport.scrollWidth - viewport.clientWidth);

  const updateCounter = () => {
    counter.textContent = `${Math.min(activeIndex + 1, maxIndex + 1)} / ${maxIndex + 1}`;
  };

  const syncControls = () => {
    const hasPages = maxIndex > 0;
    controls.hidden = !hasPages;
    pause.hidden = !hasPages || reducedMotion.matches;
  };

  const scrollToIndex = (index, behavior = reducedMotion.matches ? 'auto' : 'smooth') => {
    const cardStep = step();
    if (!cardStep) return;
    const target = Math.min(Math.max(index, 0) * cardStep, maxScroll());
    viewport.scrollTo({ left: target, behavior });
  };

  const stopAuto = () => {
    if (autoTimer !== null) {
      window.clearInterval(autoTimer);
      autoTimer = null;
    }
  };

  const startAuto = () => {
    stopAuto();
    if (
      reducedMotion.matches ||
      userPaused ||
      hoverPaused ||
      focusPaused ||
      !inView ||
      document.hidden ||
      maxIndex === 0
    ) {
      return;
    }

    autoTimer = window.setInterval(() => {
      if (!inView || document.hidden || userPaused || hoverPaused || focusPaused) return;
      scrollToIndex(activeIndex >= maxIndex ? 0 : activeIndex + 1);
    }, 6000);
  };

  const syncAuto = () => {
    stopAuto();
    startAuto();
  };

  const measure = () => {
    const cardWidth = cards[0]?.getBoundingClientRect().width || 0;
    if (!cardWidth) return;

    const gapValue = gap();
    perView = Math.max(1, Math.round((viewport.clientWidth + gapValue) / (cardWidth + gapValue)));
    maxIndex = Math.max(0, cards.length - perView);
    activeIndex = Math.min(activeIndex, maxIndex);
    // Center the row whenever the cards fit inside the viewport, so a single
    // card never sits off to one side with dead space beside it.
    track.classList.toggle('birthdays__track--center', cards.length <= perView);
    updateCounter();
    syncControls();
    scrollToIndex(activeIndex, 'auto');
    syncAuto();
  };

  const scheduleMeasure = () => {
    if (measureFrame) window.cancelAnimationFrame(measureFrame);
    measureFrame = window.requestAnimationFrame(() => {
      measureFrame = 0;
      measure();
    });
  };

  const handleScroll = () => {
    if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      const cardStep = step();
      if (!cardStep) return;
      const nextIndex = Math.min(maxIndex, Math.max(0, Math.round(viewport.scrollLeft / cardStep)));
      if (nextIndex !== activeIndex) {
        activeIndex = nextIndex;
        updateCounter();
      }
    });
  };

  prev.addEventListener('click', () => {
    scrollToIndex(activeIndex <= 0 ? maxIndex : activeIndex - 1);
    syncAuto();
  });

  next.addEventListener('click', () => {
    scrollToIndex(activeIndex >= maxIndex ? 0 : activeIndex + 1);
    syncAuto();
  });

  pause.addEventListener('click', () => {
    userPaused = !userPaused;
    pause.dataset.paused = String(userPaused);
    pause.setAttribute('aria-label', userPaused ? 'Play birthday slideshow' : 'Pause birthday slideshow');
    syncAuto();
  });

  viewport.addEventListener('pointerenter', () => {
    hoverPaused = true;
    stopAuto();
  });
  viewport.addEventListener('pointerleave', () => {
    hoverPaused = false;
    syncAuto();
  });
  viewport.addEventListener('focusin', () => {
    focusPaused = true;
    stopAuto();
  });
  viewport.addEventListener('focusout', (event) => {
    if (event.relatedTarget instanceof Node && viewport.contains(event.relatedTarget)) return;
    focusPaused = false;
    syncAuto();
  });
  viewport.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      scrollToIndex(activeIndex <= 0 ? maxIndex : activeIndex - 1);
      syncAuto();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      scrollToIndex(activeIndex >= maxIndex ? 0 : activeIndex + 1);
      syncAuto();
    } else if (event.key === 'Home') {
      event.preventDefault();
      scrollToIndex(0);
      syncAuto();
    } else if (event.key === 'End') {
      event.preventDefault();
      scrollToIndex(maxIndex);
      syncAuto();
    }
  });
  viewport.addEventListener('scroll', handleScroll, { passive: true });

  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(viewport);
    observer.observe(track);
  } else {
    window.addEventListener('resize', scheduleMeasure);
  }

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      inView = entries.some((entry) => entry.isIntersecting);
      syncAuto();
    }, { threshold: 0.15 });
    observer.observe(section);
  }

  document.addEventListener('visibilitychange', syncAuto);
  reducedMotion.addEventListener('change', () => {
    syncControls();
    syncAuto();
  });

  measure();
}

/** Render partner/supporter row */
async function initSupporters() {
  const section   = qs('#partners-section');
  const container = qs('#partners-row');
  if (!section || !container) return;

  try {
    const { supporters } = await fetchJSON('/data/supporters.json');
    if (!supporters.length) {
      section.hidden = true;
      return;
    }

    container.innerHTML = supporters.map(s => `
      <a href="${escapeHTML(s.url)}" class="partners__item"
         target="_blank" rel="noopener noreferrer"
         title="${escapeHTML(s.description)}">
        ${escapeHTML(s.name)}
      </a>
    `).join('');
  } catch {
    section.hidden = true;
  }
}

/** Boot all home features after main.js has mounted the content slots. */
async function boot() {
  // Hero/CTA markup (with the avatar-row containers) is rendered by main.js
  await whenSlotsMounted();
  const content = await loadSiteContent();

  initAvatarRows(content);
  initMemberPreview();
  renderLatestPosts(qs('#posts-preview'));
  initSchedule();
  initTestimonials();
  initBirthdays(content);
  initSupporters();
}

boot();
