# Recruitment chat — setup

The recruitment feature needs one free Supabase project. The site itself stays
static: the browser calls `/api/recruit*`, and those Vercel functions use the
service role key to talk to Supabase. No Supabase key is ever sent to the
browser, and the database tables deny all public access.

| Page | Who uses it |
|---|---|
| `/recruit.html` | Applicants: submit an application, check it by code, then chat in `?ref=XXXX-XXXX` |
| `/inbox.html` | Officers: search applications, read threads live, reply with templates, close threads |

---

## 1. Create the Supabase project

1. Sign in at <https://supabase.com> and create a project on the **Free** plan.
2. Pick a region close to your applicants and save the database password
   somewhere safe (the site does not use it).

## 2. Create the tables

1. In the Supabase dashboard, open **SQL Editor → New query**.
2. Paste the whole of [`schema.sql`](./schema.sql) and click **Run**.
3. Confirm that `recruitments` and `replies` appear in **Table Editor**.

If the project already existed before **2026-12-01**, also run
[`migrations/2026-12-01-recruit-uid-read-state.sql`](./migrations/2026-12-01-recruit-uid-read-state.sql)
once. It adds the CODM UID column and shared officer read state, and backfills
any UID captured by the old fallback. The site keeps working if you skip it,
but UIDs are then stored inside the first message and unread badges stay local
to each browser.

Row Level Security is enabled with no policies, so the public anon key can read
and write nothing. Only the service role (used server-side) has access.

## 3. Create the officer account

1. Open **Authentication → Users → Add user → Create new user**.
2. Enter the officer email and a strong password.
3. Tick **Auto Confirm User** so the account can sign in immediately.
4. Open **Authentication → Sign In / Providers → Email** and turn off
   **Allow new users to sign up**. This is the account-creation lockdown: with
   it off, nobody can create a new Supabase Auth account using the public anon
   key.
5. Set `ADMIN_EMAILS` in Vercel to the officer email(s), comma separated. When
   set, sign-in is rejected for every other Supabase account and the inbox API
   checks the same allowlist on every request. Without it, any Supabase Auth
   account could sign in (a one-time warning is written to the function logs).

## 4. Add Vercel environment variables

A blank template with the same names is in
[`.env.recruit.example`](../.env.recruit.example) (never commit real values).

Open the Vercel project → **Settings → Environment Variables** and add these for
Production (and Preview if you test there):

| Variable | Required | Where to find it |
|---|---|---|
| `SUPABASE_URL` | Yes | Supabase → **Project Settings → API → Project URL** |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Same page → **Project API keys → service_role** (click reveal) |
| `SUPABASE_ANON_KEY` | Yes | Same page → **anon public**; used only for Auth calls on the server |
| `IP_HASH_SALT` | Recommended | Any long random string; keeps stored IP hashes unique to this site |
| `ADMIN_EMAILS` | Recommended | Comma-separated officer emails allowed to sign in and open `/inbox.html` |
| `TURNSTILE_SITE_KEY` | Optional | Cloudflare Turnstile widget site key (set with the secret to enable) |
| `TURNSTILE_SECRET` | Optional | Cloudflare Turnstile secret key (set with the site key to enable) |
| `DISCORD_WEBHOOK_URL` | Optional | Discord webhook URL for officer alerts (see section 7) |
| `SITE_URL` | Optional | Public site URL for links in Discord alerts; defaults to `https://xivcommunity-site.vercel.app` |

Mark the service role key and Turnstile secret as **Sensitive**. Then trigger a
redeploy (push a commit or use **Deployments → Redeploy**) so the functions pick
up the new values.

## 5. Try it

1. Open `/recruit.html`, submit a test application with your CODM UID and save
   the reference code.
2. Open `/inbox.html`, sign in with the officer account, open the application
   and send a reply. The UID appears in the list and the thread details.
3. Return to `/recruit.html?ref=YOUR-CODE`; the reply appears within ~15 seconds
   (the page polls). Send a follow-up from the same page and confirm it shows up
   in the inbox.
4. Go back to `/recruit.html` without the `?ref=` parameter. The **Welcome back**
   card should show the last application on that device, and the **Already
   applied?** box should open any thread from its code.
5. Open the same thread in two officer browsers. Reading it in one should clear
   the unread dot in the other within 30 seconds (after the migration is run).

If the form says it is not connected, `SUPABASE_URL` or
`SUPABASE_SERVICE_ROLE_KEY` is missing or the project was not redeployed.

## 6. Cloudflare Turnstile (optional)

Turnstile is free and only activates when **both** `TURNSTILE_SITE_KEY` and
`TURNSTILE_SECRET` are set. If either is missing, verification is skipped and
the form keeps working; a half-configured setup logs a warning instead of
silently blocking every submission.

1. In the Cloudflare dashboard open **Turnstile → Add site**.
2. Add the production hostname (`xivcommunity-site.vercel.app`) and any preview
   hostnames (or your custom domain later).
3. Copy the site key and secret key into the two Vercel variables and redeploy.

## 7. Discord officer alerts (optional)

Add `DISCORD_WEBHOOK_URL` in Vercel and redeploy to get a Discord message when
a new application arrives or an applicant sends a follow-up.

1. In Discord open the officer channel → **Edit Channel → Integrations →
   Webhooks → New Webhook**.
2. Copy the webhook URL and add it in Vercel as `DISCORD_WEBHOOK_URL` (mark it
   as **Sensitive** if you like). It must start with
   `https://discord.com/api/webhooks/` (Discord's webhook URL format).
3. Redeploy. Submit a test application and confirm the alert appears with the
   reference, IGN, CODM UID, applicant details, message preview, and a link
   that opens the thread in `/inbox#thread=...`.

Alerts are best-effort: the webhook call has a 3 second timeout, failures are
logged (`[recruit] discord webhook failed`) but never fail or delay an
application/reply beyond that timeout, and `allowed_mentions` is disabled so
applicant-supplied text cannot ping `@everyone` or roles. Staff replies do not
trigger alerts. Set the optional `SITE_URL` variable if you move to a custom
domain so alert links point there.

## Limits and behaviour

- **Applications:** 5 per IP per hour, minimum 4 seconds to fill the form.
- **Applicant follow-ups:** 10 per thread per hour; a new message puts the thread
  back in the officer queue (`new`).
- **Live updates:** the applicant thread polls every 15 seconds; the officer list
  polls every 30 seconds; an open officer thread polls every 15 seconds.
- **Applicant UID:** every application includes the numeric CODM player UID.
  It is shown to the applicant in their thread, and officers see it in the inbox
  list and thread details. Inbox search matches it.
- **Resume / unread state:** the last reference lives in the browser's
  `localStorage`. Unread state is shared through `staff_read_at` once the
  migration is run; without the column it falls back to per-browser timestamps.
  Neither is security: the reference code is still the only key to a thread.
- **Inbox search and filters** run in the browser over the latest 100
  applications, so they stay instant and cost no extra Supabase requests.
  Threads are ordered by latest activity, so a reply on an older application
  moves it to the top.
- **Reference codes:** 8 characters (`XXXX-XXXX`), excluding look-alikes such as
  `I`, `O`, `0` and `1`. The code is the key to the thread — share it only with
  the applicant.
- **Raw IP addresses are never stored**, only a salted SHA-256 hash used for the
  rate limit.
- **Officer alerts:** new applications and applicant follow-ups post to Discord
  when `DISCORD_WEBHOOK_URL` is set; staff replies do not trigger alerts.
- **Login allowlist and signups:** with `ADMIN_EMAILS` set, both sign-in and the
  inbox API reject other Supabase accounts. Keep **Allow new users to sign up**
  disabled in Supabase Auth as the first line of defense.
- **Free tier:** 500 MB database and 50,000 monthly active auth users, far above
  what a clan inbox needs.

## Recommended next upgrades

These are deliberately not required for the free setup, but they are the
highest-value additions if the clan wants more automation:

1. **Email notifications.** Send the applicant an email when an officer replies
   (Resend free tier: 100 emails/day, or Supabase Edge Functions + SMTP). Add an
   optional email field to the application, store it, and trigger on staff reply.
   This is the single biggest improvement for applicants who close the tab.
2. **Turnstile + disabled signups.** Both are supported and documented above;
   finish those dashboard steps in production if they are not enabled yet. They
   are the cheapest protection against spam applications and stray admin accounts.
3. **Applicant email on file.** Even without notifications, an email lets officers
   recover a lost reference code or follow up outside the chat.
4. **Pagination / archive.** The inbox loads the latest 100 applications. Add an
   "Archived" filter or cursor pagination once the clan passes that volume.
5. **Custom domain.** Point a branded domain at the Vercel project and update
   `SITE_URL`, canonical tags, and `admin/config.yml` so shared thread links use
   that domain instead of `*.vercel.app`.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Form: "not connected yet" | Supabase env vars missing, or no redeploy after adding them |
| Inbox: wrong email or password | User not created, or email not confirmed (tick Auto Confirm) |
| Inbox: "This account is not authorized" | Email is not in `ADMIN_EMAILS`; add it comma-separated and redeploy |
| `401 unauthorized` in the inbox | Session expired and refresh failed; sign out and in again |
| `list-failed` / `save-failed` | SQL schema not run, or wrong service role key |
| Turnstile never appears | Both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET` must be set, or the hostname is not allowed in Cloudflare |
| Discord alerts not arriving | `DISCORD_WEBHOOK_URL` missing/invalid, or check function logs for `[recruit] discord webhook` |
| "Welcome back" card missing | `localStorage` cleared, private browsing, or a different device/browser |
| Unread dots do not match another officer | Run the UID/read-state migration so `staff_read_at` is shared; without it seen state is per browser |
| Inbox opens "Could not open that application" | Stale `#thread=…` link; click **Back to inbox** and reopen it |
