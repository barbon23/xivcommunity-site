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

Row Level Security is enabled with no policies, so the public anon key can read
and write nothing. Only the service role (used server-side) has access.

## 3. Create the officer account

1. Open **Authentication → Users → Add user → Create new user**.
2. Enter the officer email and a strong password.
3. Tick **Auto Confirm User** so the account can sign in immediately.
4. Open **Authentication → Sign In / Providers → Email** and turn off
   **Allow new users to sign up**.
5. Optionally set `ADMIN_EMAILS` in Vercel to the officer email(s), comma
   separated. When set, the inbox rejects every other Supabase account even if
   one is created by mistake.

## 4. Add Vercel environment variables

Open the Vercel project → **Settings → Environment Variables** and add these for
Production (and Preview if you test there):

| Variable | Required | Where to find it |
|---|---|---|
| `SUPABASE_URL` | Yes | Supabase → **Project Settings → API → Project URL** |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Same page → **Project API keys → service_role** (click reveal) |
| `SUPABASE_ANON_KEY` | Yes | Same page → **anon public**; used only for Auth calls on the server |
| `IP_HASH_SALT` | Recommended | Any long random string; keeps stored IP hashes unique to this site |
| `ADMIN_EMAILS` | Optional | Comma-separated officer emails allowed to open `/inbox.html` |
| `TURNSTILE_SITE_KEY` | Optional | Cloudflare Turnstile widget site key |
| `TURNSTILE_SECRET` | Optional | Cloudflare Turnstile secret key |

Mark the service role key and Turnstile secret as **Sensitive**. Then trigger a
redeploy (push a commit or use **Deployments → Redeploy**) so the functions pick
up the new values.

## 5. Try it

1. Open `/recruit.html`, submit a test application and save the reference code.
2. Open `/inbox.html`, sign in with the officer account, open the application
   and send a reply.
3. Return to `/recruit.html?ref=YOUR-CODE`; the reply appears within ~15 seconds
   (the page polls). Send a follow-up from the same page and confirm it shows up
   in the inbox.
4. Go back to `/recruit.html` without the `?ref=` parameter. The **Welcome back**
   card should show the last application on that device, and the **Already
   applied?** box should open any thread from its code.

If the form says it is not connected, `SUPABASE_URL` or
`SUPABASE_SERVICE_ROLE_KEY` is missing or the project was not redeployed.

## 6. Cloudflare Turnstile (optional)

Turnstile is free and only activates when **both** Turnstile variables are set.
If `TURNSTILE_SECRET` is empty the server skips verification, so the form works
before you configure it.

1. In the Cloudflare dashboard open **Turnstile → Add site**.
2. Add the production hostname (`xivcommunity.gg`) and any preview hostnames.
3. Copy the site key and secret key into the two Vercel variables and redeploy.

## Limits and behaviour

- **Applications:** 5 per IP per hour, minimum 4 seconds to fill the form.
- **Applicant follow-ups:** 10 per thread per hour; a new message puts the thread
  back in the officer queue (`new`).
- **Live updates:** the applicant thread polls every 15 seconds; the officer list
  polls every 30 seconds; an open officer thread polls every 15 seconds.
- **Resume / unread state:** the last reference and "seen" timestamps live in the
  browser's `localStorage`. They are a convenience, not security: the reference
  code is still the only key to a thread.
- **Inbox search and filters** run in the browser over the latest 100
  applications, so they stay instant and cost no extra Supabase requests.
  Threads are ordered by latest activity, so a reply on an older application
  moves it to the top.
- **Reference codes:** 8 characters (`XXXX-XXXX`), excluding look-alikes such as
  `I`, `O`, `0` and `1`. The code is the key to the thread — share it only with
  the applicant.
- **Raw IP addresses are never stored**, only a salted SHA-256 hash used for the
  rate limit.
- **Free tier:** 500 MB database and 50,000 monthly active auth users, far above
  what a clan inbox needs.

## Recommended next upgrades

These are deliberately not required for the free setup, but they are the
highest-value additions if the clan wants more automation:

1. **Email notifications.** Send the applicant an email when an officer replies
   (Resend free tier: 100 emails/day, or Supabase Edge Functions + SMTP). Add an
   optional email field to the application, store it, and trigger on staff reply.
   This is the single biggest improvement for applicants who close the tab.
2. **Server-side read state.** The inbox currently remembers "seen" timestamps in
   the officer's browser. Add `staff_read_at` to `recruitments` and update it when
   a thread opens to sync unread badges across devices and officers.
3. **Turnstile + disabled signups.** Both are already supported; turn them on in
   production. They are the cheapest protection against spam applications and
   stray admin accounts.
4. **Applicant email on file.** Even without notifications, an email lets officers
   recover a lost reference code or follow up outside the chat.
5. **Pagination / archive.** The inbox loads the latest 100 applications. Add an
   "Archived" filter or cursor pagination once the clan passes that volume.
6. **Custom domain.** Point `xivcommunity.gg` at the Vercel project so shared
   thread links use the branded domain instead of `*.vercel.app`.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Form: "not connected yet" | Supabase env vars missing, or no redeploy after adding them |
| Inbox: wrong email or password | User not created, or email not confirmed (tick Auto Confirm) |
| `401 unauthorized` in the inbox | Session expired and refresh failed; sign out and in again |
| `list-failed` / `save-failed` | SQL schema not run, or wrong service role key |
| Turnstile never appears | `TURNSTILE_SITE_KEY` missing, or hostname not allowed in Cloudflare |
| "Welcome back" card missing | `localStorage` cleared, private browsing, or a different device/browser |
| Unread dots do not match another officer | Seen state is per browser; add `staff_read_at` for shared state |
| Inbox opens "Could not open that application" | Stale `#thread=…` link; click **Back to inbox** and reopen it |
