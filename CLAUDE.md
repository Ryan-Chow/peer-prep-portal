# Peer Prep Academy — working notes

Static site on GitHub Pages (no build step, no bundler) talking to Supabase.
Everything must keep working as plain files served from the repo root.

## Schema changes

Two places, every time:

1. **`migrations/NNN_name.sql`** — the permanent, numbered history.
   `001_import.sql`, `002_error_log.sql`, and so on. Never edit a migration
   that has already been applied; add the next number instead.
2. **`migration.sql` at the repo root** — overwritten each change to hold
   **only the SQL from that change**, so it can be pasted into the Supabase
   SQL editor in one go without hunting through the folder.

The root file is a copy of the newest numbered migration, not a running total.

`schema.sql` is the from-scratch definition for a fresh project. Do not edit it
for incremental changes — it stays as the baseline the migrations build on.

Write migrations to be re-runnable: `if not exists`, `create or replace`,
`drop policy if exists` before `create policy`.

## Script cache versions

`index.html` loads the local scripts with `?v=N`. Bump **all six together**
(`config.js`, `supabaseClient.js`, `importer.js`, `db.js`, `finance.js`,
`guest-book.js`)
whenever any one of them changes. There is no build step to fingerprint them, and a returning tab
that pairs a fresh `index.html` with a cached `db.js` calls functions that are
not there yet.

## Layout

- `index.html` — the whole UI: a dc-runtime template (`<x-dc>`) plus one
  `Component extends DCLogic` class in `<script type="text/x-dc">`.
- `db.js` — Supabase data layer. Presents a **synchronous** cache to the UI
  (the UI was written against a mock); mutations are optimistic and roll back.
- `importer.js` — shared JSON import engine (browser + Node CLI).
- `finance.js` — the admin Finance tab: one React component, `PpaFinance`,
  built with `createElement` and rendered into the `{{financeEl}}` hole. Its
  view state lives in hooks; its data is `db.finance`.
- `guest-book.js` — the public drop-in widget (`PpaGuestBook.mount`), plain DOM,
  no framework. The portal's signed-out `#book` and
  peerprepacademy.com/book (`marketing/book/index.html`) both load it.
- `supabaseClient.js` — the single Supabase client. Guard against double
  evaluation: dc-runtime re-injects `<helmet>` scripts into `<head>`.
- `supabase/functions/` — Edge Functions, each holding the service-role key
  the browser must never see. The admin ones are `create-user` (create, setup
  links), `update-user` (edit, deactivate, reactivate), `delete-user` and
  `cache-image`. All four share the admin check in `_shared/admin.ts`. Every
  one refuses a non-admin, a deactivated admin, the caller's own account, and
  any admin account. Deploy each with `supabase functions deploy <name>`.
  These are not admin-only:
  - `send-reminders`, `session-action`, `notification-prefs` (see Reminders)
  - `send-session-invite`, `inbound-rsvp` (see Invites)
  - `complete-setup` (see Account setup)

  `impersonate` is admin-only (see View as).

  Drop-ins: `guest-book`, `guest-cancel`, `guest-checkout` and
  `stripe-webhook` take no JWT (see Drop-ins); `claim-booking` takes one.

  SETUP.md has the deploy flags and secrets.

## Sidebar

The left sidebar replaced the top nav for every role. `renderSidebar()` builds
it with `createElement` (inline SVG icons from `Component.ICONS`, CSS
tooltips from `data-tip`), into the `{{sidebarEl}}` hole. Its state is mirrored
onto `<html>` by `syncShell()` as `ppa-sb` (signed in), `ppa-sb-collapsed`, and
`ppa-nav-open` (phone drawer). The CSS turns those into `--sb-w`: 240, 56, or 0
below 800px and while signed out. `.app-main`, `.calc-launch` and `calcGeom()`
all read `--sb-w`, so the calculator never sits under the sidebar. Collapsed
is saved in `localStorage` (`ppa-sidebar-v1`). The active item scales only
its inner row, from the left, so it cannot clip. A new tab is one entry in
`linkDefs`: `[label, route, icon, badgeCount]`.

## Problem images

`problems.image_url` / `image_alt` / `image_position` (`above` | `below`) and
`choice_images` (null, or exactly four URLs-or-nulls), from migration 010.
`problems_public` and `error_log_view` carry them too.

- **Links only, never markup.** A URL reaches nothing but an `<img src>`.
  `ppaImport.cleanImageUrl()` and SQL `is_image_url()` are the same rule
  (plain `https://`, no spaces, quotes, angle brackets or credentials). Keep
  them in step.
- **Rendering:** every figure goes through `PpaImage` (defined above
  `Component`) via `pic()` in `renderVals()`. It handles lazy loading, no
  referrer, the 420px cap (160px for a choice), click-to-enlarge, and the
  "Image unavailable" box on error. The lightbox is the `{{lightboxLayer}}`
  hole, outside every screen.
- **Storage:** public bucket `problem-images`, objects named
  `img/<sha256>.<ext>`. The editor's Upload, the `cache-image` function and
  `scripts/import.js --cache-images` all use that name, so the same picture
  is stored once. PNG, JPEG, GIF and WebP only; SVG is refused because, opened
  directly from the bucket, it would run script in the storage origin.
- **Re-imports** carry an image field the file leaves out over from the stored
  row (`imageColumns()` in `importer.js`), so a figure attached in the editor
  survives. An explicit `null` clears it.
- Saving a flagged problem with an image unflags it. `flag_missing_figures()`
  skips rows that have one.

## Accounts: deactivate, edit, delete

- `profiles.active` (010). Deactivating goes through `update-user`, which bans
  the account in auth (no sign-in, no refresh) and sets the flag. For the
  access token still alive, every table has a RESTRICTIVE `<table>_active_only`
  policy on `am_active()`. The views and the tutee RPCs check `am_active()`
  themselves, because they run as owner and bypass RLS. **A new table needs
  its own `_active_only` policy, and a new SECURITY DEFINER function a tutee
  can call needs the check.**
- Deactivated users get a grey badge, are left out of every picker that
  creates work (assign, calendar form, tutor links), and stay in the filters
  and history views.
- Permanent delete is `delete-user` → `auth.admin.deleteUser`, which cascades.
  `session_logs.tutor_id` is SET NULL and `tutor_name` (a trigger keeps it
  current, and `delete-user` refreshes it first) keeps the author's name.
  `user_delete_counts()` feeds the confirmation dialog.
- Self-service is a tutor's or parent's own `display_name` and nothing else.
  The `profiles` UPDATE policy covers those two roles, `authenticated` has a
  column grant on `display_name` alone, and `profiles_parent_guard` stops a
  parent setting a meeting link. Admins write other columns through the Edge
  Functions.

## Module / problem viewer modes

The tutee's module list and problem screen (`route.name` of `module` /
`problem`) are the one viewer for everybody. `route.mode` picks the behaviour:

- `live` — the tutee working an assignment. Answers go through
  `db.submitAnswer()`; the error-log offer appears on a wrong answer.
- `preview` — a tutor or admin seeing exactly what a tutee sees. Answers are
  graded in the browser with `db.gradeAnswer()` (the same comparison as the
  `submit_answer()` RPC) and kept in `state.viewer`; nothing is written. The
  banner's "Show answers" toggle reveals the key for every problem.
- `review` — a tutor or admin reading a tutee's submitted answers. Read-only,
  key always shown, error-log status shown per problem.

`viewerContext(route, me)` is the only place that resolves the route: it forces
`live` for a tutee whatever the route says, refuses `live` for staff, and
refuses a tutor any assignment whose tutee is not in `tutor_tutees` (RLS
already keeps such rows out of the cache; the screen refuses for the same
reason). A preview is over an `assignmentId`, a `moduleId` (all non-flagged
problems), or a `moduleId` plus a `spec` (the assign screen's filter, resolved
by `db.previewAssignment()` — the same resolver `db.assignModule()` uses).
`route.from` names the screen the viewer was opened from, for the back link and
the nav highlight. Every way in goes through `openViewer()`, which clears the
scratch answers of the last preview.

Tutees must never see a Preview button or the Show-answers toggle: both are
rendered only from staff screens or when `mode !== 'live'`.

## Session calendar

`sessions` (migration 009) holds one row per tutoring session. The browser
works in its own zone and stores UTC. `db.atLocal(date, 'HH:MM', plusDays)` is
the one place local wall-clock times become instants, so a weekly 4pm stays
4pm across a DST change.

- **Series** are N concrete rows that share a `recurrence_id`, `repeat_weeks`
  (1 or 2 from the form) apart. There is no RRULE. `db.updateSessions(id, patch, 'one' | 'future')` applies to every
  session in scope only the fields the patch *changes* relative to the session
  it was opened on, so a week that was moved on its own keeps its time when
  only the room changes. The whole scope goes up in one upsert.
- **Group sessions** (migration 011) are one row per tutee sharing a
  `group_id`, same tutor and time. Each tutee keeps their own status and log,
  and RLS still shows a tutee only their own row. `db.collapseSessions()` turns
  rows into one entry per occurrence (with `members`) for every screen that
  draws a session once. Scopes: `'self'` is one tutee's row, `'one'` the whole
  occurrence, `'future'` the rest of the series. A `tuteeIds` patch adds or
  removes tutees across the scope. `db.setSessionStatus(ids, status)` marks
  several rows in one upsert ("Mark everyone completed" skips no-shows).
- **Overlap guard** is the `sessions_no_overlap` exclusion constraint
  (btree_gist, rows of one group exempt from each other via
  `coalesce(group_id, id) with <>`, cancelled rows excluded, `deferrable initially immediate` so a
  series can shift in one statement). `db.js` checks the cache first to name
  the clashing session; a `23P01` from Postgres is still mapped to a readable
  message.
- **RLS:** a tutor *reads* every session with their `tutor_id`, including
  sessions with tutees since reassigned, because the constraint still counts
  those. They *write* only for current tutees. Tutees read their own, parents
  their children's (017). Admins have full access. Tutees and parents write
  only booking requests (see Booking).
- **Availability** (`tutor_availability`, weekday 0 = Sunday, wall-clock
  times) is advice only. It hatches the week grid and greys time options, and
  never blocks a booking.
- **Logs:** `session_logs.session_id` links a sheet to its session.
  `db.getLogForSession()` falls back to an unlinked sheet for the same tutee on
  the same local day.
- The event popover (`state.calPop`) and the create/edit form
  (`state.calForm`) are overlays outside any screen, because My Students opens
  them too. The grid is built with `createElement` in `renderCalGrid()`, the
  same way the calculator layer is.

## Finance (admin only)

Migration 012. Money is **integer cents** everywhere; `db.finance.parseMoney()`
("45", "45.00", "$45", "$1,234.56") and `fmtMoney()` are the only conversions.

- **Tables:** `tutee_rates` / `tutor_rates` (hourly, `effective_from`; a change
  is a new row, never an edit of history), `session_finance` (one row per
  completed session row), `ledger` (income/expense not tied to a session),
  `finance_settings` (`timezone`, `quick_categories`). Every one is admin-only
  plus `_active_only`. No view reads them; the pricing helpers
  (`finance_rate`, `finance_tutor_share`, …) are revoked from every client
  role, and `finance_recalculate()` checks admin itself.
- **Trigger** `sessions_finance_sync` (SECURITY DEFINER, so a tutor marking a
  session completed still creates the row): prices a newly completed session
  at the rates in effect on its local day (`finance_settings.timezone`).
  Leaving completed deletes the row only if it is still unpaid and owed. A
  group pays the tutor once, split across the tutees who came, re-split as
  that set changes, except rows paid out or typed by hand
  (`tutor_pay_locked`). No rate → $0 with `rate_missing`; the Rates tab's
  "Recalculate" reprices those.
- `session_finance.id` is its own key, with `session_id` unique and SET NULL,
  so deleting a calendar entry or an account keeps the money record.
- **Revenue** = billed on unpaid + paid sessions + ledger income, except a
  "Package prepayment" (the sessions it covers are billed and marked paid, so
  counting both would double it). Costs = tutor pay + session extra costs +
  ledger expenses. "Overdue" = unpaid and more than 14 days old; that count is
  the Finance badge.
- Admin session writes call `financeTouched()`, which rereads
  `session_finance`; the tab also reloads on entry, for sessions tutors
  completed elsewhere.
- No tutee, tutor or parent visibility. A booking's `estimated_cents` (018) is
  the only price a family sees, and it is not a finance record.

## Reminders

Migration 013. Email (Resend) and SMS (Twilio) a set time before each
scheduled session, to the tutor, the tutee and each linked parent (017: the
tutee-style reminder, about their child, once per occurrence).

- **Where reminders go:** `notification_prefs` (one row per account, made by
  the `profiles_make_prefs` trigger), *not* columns on `profiles`. RLS lets a
  tutee read their tutor's profile and the other way round, and neither should
  get the other's phone or address that way. Only the owner and admins read
  it. The browser writes only `phone`, `reminder_email`, `reminder_sms` and
  `reminder_lead_min` (column grants). `contact_email` changes through
  `notification-prefs` (verification link → `session-action`) or through an
  admin's `create-user` / `update-user`, which counts as vouched for.
- **Never the login address for a tutor.** It is `username@tutors…` and
  reaches nobody. A tutor has no contact email until one is set; a tutee's
  starts as their login address, verified, and follows it when the admin
  changes it, unless the tutee picked a different one. `isSyntheticEmail()`
  refuses that domain at every step.
- **Rows:** `session_reminders`, unique per (session, recipient, channel).
  `send-reminders` runs every 5 minutes. It calls `reminders_sync()` (queue
  pending rows for the next 48h, email always and SMS if it's on) and
  `reminders_claim()` (stamp due rows so overlapping runs can't double-send),
  then sends, and records `sent` / `failed` (retried up to 3 attempts) /
  `skipped` + reason. The preferences are checked when a row is sent, so
  "email off" leaves a skipped row with a reason. A group's tutor gets one
  reminder per occurrence, hung off one member's row.
- **Trigger `sessions_reminders_sync`:** cancelled / completed / no-show →
  pending rows skipped ("Session …"); reopened → back to pending; moved →
  requeued at the same lead. It's SECURITY DEFINER because tutors can't write
  the table.
- **Links:** HMAC tokens (`REMINDER_SIGNING_SECRET`) open the portal at
  `#action=<token>`. The card outside every screen describes the action, and
  the button confirms it, so a mail scanner following links changes nothing.
  "Mark completed" works from the start time and expires 6h after sending;
  verify links last 24h. `#log=<session id>` opens that session's log sheet
  (after sign-in if needed). Supabase serves function HTML as plain text, which
  is why the portal renders these and not the function.
- **Scheduler:** pg_cron + pg_net in 013, posting with the secret key from
  Vault (`project_url`, `service_role_key`). The fallback is
  `.github/workflows/reminders.yml` (its schedule is commented out; it uses an
  `x-cron-secret` header). Each run writes `reminder_settings.last_run`, and the
  admin's Calendar → Reminders tab warns when that is over 15 minutes old.
- **Deploy:** `send-reminders` and `session-action` with `--no-verify-jwt`
  (a secret key is not a JWT; both check callers themselves),
  `notification-prefs` normally. Secrets: `RESEND_API_KEY`,
  `REMINDER_SIGNING_SECRET` (32+ chars, the same value for all three),
  optional `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM` (missing
  → SMS rows skipped, never a crash), `CRON_SECRET` (fallback only),
  `PORTAL_URL`, `REMINDER_TIMEZONE` (default America/Los_Angeles),
  `REMINDER_FROM`.

## Invites, confirmations, RSVPs

Migration 014. Recipients are the tutor, the tutee and (017) the tutee's parents.

- **Meeting link:** `sessions.meeting_link`, plus the tutor's
  `profiles.default_meeting_link`. The `sessions_invite_fields` trigger
  copies the default onto a session saved with neither a link nor a location.
  The form requires a link unless "In person" is ticked, which takes a place
  instead. `is_meeting_link()` in SQL and `isLink()` / `meetingLinkProblem()`
  are the same rule.
- **Calendar invites:** `send-session-invite` is called by statement-level
  webhook triggers on `sessions` (pg_net, one request per write). It
  reconciles what each person should have against `session_invites`, which
  is unique on (uid, recipient) and stores a content hash, so a repeat call
  sends nothing.
  - UIDs: a tutee's copy, and a solo session's tutor copy, use the row's
    `ics_uid`. A group's tutor gets one `grp-<group_id>@peerprepacademy.com`
    event.
  - Each copy lists only its recipient as attendee.
  - A change raises SEQUENCE. Cancelled, or no longer wanted, sends
    METHOD:CANCEL.
  - The `.ics` is an attachment, because Resend cannot add a custom MIME part.
  - `send-reminders` sweeps up failed invites, and sessions that never got one
    (only those created after `invites_since`).
  - The portal's own `.ics` download uses the same UIDs.
- **Confirmation:**
  - `confirm_lead_hours` (24) before a session, a `confirm` row in
    `session_reminders` emails the tutor signed Confirm and Need-to-reschedule
    links. They open the `#action=` card, with HMAC plus a
    `confirmation_token` nonce.
  - `tutor_reminder_hours` (`[24, 3]`) lists the tutor's plain reminders; an
    hour equal to the confirm lead is the request itself.
  - A client can only set `confirmed_at` (the trigger stamps `now()` and the
    caller). Every other confirmation column is server-owned.
  - Moving a session, or changing its tutor, clears the confirmation and its
    RSVPs.
  - `needs_reschedule` is a session status. It skips reminders and alerts the
    admins.
  - If a session is still unconfirmed `escalate_after_hours` after the request
    (or 2 hours before the start), the admins are emailed once
    (`escalated_at`) and the grid shows a red "Unconfirmed".
  - Confirming sends the tutee a "Confirmed: …" email
    (`confirmed_notified_at` claims it).
- **RSVPs:** ORGANIZER and Reply-To are `INVITE_ORGANIZER`, received by Resend
  Inbound. `inbound-rsvp` checks the Svix signature, fetches the raw message,
  matches the UID and the invited address, and upserts `session_rsvps`.
  - A tutor's ACCEPTED confirms.
  - A DECLINED alerts the admins.
  - A plain-text reply is forwarded to the admins.
- **UI:**
  - Admin: Calendar → Reliability tab (invite / confirmed / link / RSVPs,
    Resend invite, the schedule form).
  - Tutor: "Sessions needing confirmation" on My Students.
  - Popover: Confirm and Join.
  - Tutee: a Join button on the next-session banner.

## Account setup

Migration 015. An admin never sets or sees a PIN.

- **Columns:** `profiles.pin_set`, `setup_token` (the SHA-256 of the token
  only, because tutors and tutees can read each other's profiles),
  `setup_token_expires` and `setup_sent_at`.
- **Creating an account:** `create-user` creates it with a random password and
  `pin_set = false`, mints a `#setup=<token>` link, and emails it to:
  - a tutee's sign-in email, or
  - a tutor's verified contact email.

  A tutor's contact email is optional at creation. Without one, the admin
  uses **Copy setup link**. Each new link retires the last one. Welcome links
  last 7 days and reset links 24 hours.
- **`complete-setup`** (no JWT; the token is the authority) runs the setup
  screen:
  - `describe` and `complete` take a PIN entered twice. `pinProblem()` and
    `Component.pinProblem` are the same rule.
  - A tutor also gives a required contact email (verified by a one-tap link
    when new), an optional phone, and an optional meeting link.
  - Then the browser signs in with the PIN.
- **`forgot`** gives the same answer whether or not the account exists, and
  sends at most one link per account a minute. The admin's "Reset PIN" sends
  the same reset link.
- **First-login guard:** someone signed in with `pin_set = false` (not an
  admin) sees only the setup screen. `complete-setup` then trusts their bearer
  token instead of a link.
- `update-user` refuses a `pin`.

## Home

Tutors and tutees land on `route.name = 'home'`, the first sidebar item.
Admins still land on Users. The tutee's old Dashboard is now "My Modules"
(`dash`), and the next-session banner is gone from it.

- **Hero card:** the next scheduled occurrence starting no earlier than 15
  minutes ago. Times are in `Component.HOME_TZ` (America/Los_Angeles), via
  `fmtSessionLA()` and `countdownText()`.
- **Live updates:** `componentDidMount` redraws Home every 30 seconds, so the
  countdown moves and the Join button turns green 15 minutes before the start.
  Tutors can always open their own room; tutees can't until then.
- **Missing link:** a tutor can add one inline on the session, optionally as
  their default. `db.isInPerson()` tells an in-person session (location text)
  apart from an online one without a link.
- **Below the hero:** "Later this week" (the next 5 within 7 days). Tutors get
  "Needs attention" (unconfirmed inside the confirm window, plus logs missing
  from the last 30 days); this replaced the needs-confirmation card on My
  Students. Tutees get "Assigned work" (3 unfinished, soonest due).
- **Setup warnings** sit above the hero and can't be dismissed:
  - no verified contact email: the verification flow
    (`reminders.requestVerification`)
  - a tutor with no default link: `updateMyMeetingLink` plus
    `backfillMeetingLink`, which fills in their upcoming online sessions; the
    webhook re-sends those invites

  The Users tab shows the same email gap as a badge on each row.

## View as (admin)

Migration 016. The Development tab (admin only) lists active tutors and
tutees. "View as" calls `impersonate`, which returns a 30-minute HS256 JWT
signed with the legacy JWT secret (`IMPERSONATION_JWT_SECRET`), carrying
`sub` = the target and `impersonated_by` = the admin. Every issuance is
logged to `impersonation_log`.

- **Client:**
  - The token lives in this tab's sessionStorage (`ppa-view-as`).
  - `supabaseClient.js` builds the client with `accessToken`, plus an `auth`
    stand-in signed in as the target. The admin's own session stays in
    localStorage, so Exit is a reload with no sign-in. Expiry exits on its own.
  - Switch user goes back to the admin and asks again (`ppa-view-as-next`),
    because a View-as token cannot mint another.
  - The UI shows nothing of the admin except the banner.
- **Writes are refused three times:**
  - every RLS table has restrictive `<table>_view_as_ro_{i,u,d}` policies on
    `is_viewing_as()`
  - every table has the `zz_view_as_readonly` statement trigger, which
    catches SECURITY DEFINER RPCs like `submit_answer`
  - db.js swaps every mutation for a rejection

  Buttons whose label writes (`Component.VIEW_AS_WRITE`) are greyed and say
  "Read-only in view-as mode".
- **Functions:** every one that takes a user's own token refuses a View-as
  token (`viewAsClaim()` in `_shared/admin.ts`).
- **A new table needs** both the policies and the trigger: re-run the DO
  block at the end of 016.

## Parents

Migration 017. A parent is linked to one or more tutees in `parent_tutees`
(many-to-many, admin-written). They sign in on the Student tab with email and
PIN, and are created by `create-user` with `kind: 'parent'` and `tutee_ids`
(setup-link flow, like a tutee).

- **Reads:** their children's assignments, submissions, error-log entries,
  sessions and RSVPs, and the titles of modules assigned to them, through
  `is_my_kid()` / `is_my_kid_session()` / `is_kid_module()` policies. Nothing
  from `session_logs`, `student_profiles`, `tutor_tutees`, problems or any
  finance table.
- **Owner views** that filter by role themselves (security_invoker would
  need table access a parent must not have):
  - `parent_people`: names of their children and the children's tutors, and
    nothing else from `profiles`.
  - `parent_assignment_progress`: counts per assignment, no problem content.
  - `parent_session_log_view`: id, tutee_id, tutor_name, session_date,
    parent_communication, progress_rating, for submitted sheets with
    `parent_visible`.
- **`session_logs.parent_visible`:** the trigger keeps it false before
  `2026-09-23` (`Component.PARENT_LOGS_FROM`), true on insert from that date,
  and only an admin may turn a later one off. The log form says so under
  Progress and Parent communication; staff lists show a "Parent visible"
  badge.
- **Portal:** Home (kid switcher when there's more than one child), Calendar
  (read-only), Book, Progress, Sessions. `Component.PARENT_ROUTES` is the
  whole list; anything else lands on Home.
- **Mail:** invites (the child's UID, the parent as sole attendee), the
  "Confirmed" note, cancellations and reminders. `inbound-rsvp` matches a
  parent's reply; a DECLINED alerts the admins. `parentsOfTutees()` in
  `_shared/invites.ts` returns nothing on a project without 017.
- **Users tab:** New parent card, Parents table with Kids chips, Parents
  chips and +Link on tutee rows, and the Link parents dialog.

## Booking

Migration 018. A tutee, or a parent for a child, requests a session with the
tutee's tutor from Book.

- **Statuses:** `requested` → `scheduled` (tutor accepts), `change_requested`
  (tutor proposes `proposed_starts_at`/`_ends_at` + `change_note`; the booker
  accepts, which moves the session, or declines, back to `requested`), or
  `cancelled` (declined, withdrawn, or `change_note = 'expired'`). A request
  holds its slot under the overlap constraint.
- **`sessions_booking_guard`** is the only place transitions are decided. For
  a non-admin client it rejects any other move, copies the old row over
  everything but the status (and the proposal/note where allowed), and on
  insert checks `tutor_booking_settings` (bookable, `min_notice_hours`,
  `max_days_ahead`, `allowed_durations`). It stamps `requested_by`,
  `requested_at`, `awaiting_since` (milliseconds, because signed links carry
  it), computes `estimated_cents` from `tutee_rates`, holds back the meeting
  link until accepted, and fills it from the tutor's default then.
  `can_book()` / `is_my_family()` back the insert and update policies.
- **`booking_options(tutee)`** is everything Book reads: per tutor, the
  settings, weekly availability and busy ranges (no names), and today's
  hourly rate. Availability limits what Book offers, not what the server
  accepts.
- **Nothing is sent while pending:** invites treat both statuses as
  "cancel/not yet" (`NOT_YET`), reminders and confirmations key on
  `scheduled`. The webhook payload carries `status`, `old_status` and `by`,
  and `_shared/booking.ts` sends the request mail (tutor: signed Accept /
  Decline, and `#request=<id>` to propose), the proposal (booker: signed
  Accept / Decline), declined, withdrawn and expired notices.
  `session-action` handles `req_accept`, `req_decline`, `prop_accept`,
  `prop_decline`; each token carries `awaiting_since`, so the first answer
  retires the rest.
- **Expiry:** `booking_expire()`, run by every `send-reminders` pass,
  cancels a request unanswered for 48 hours or past its start.
- **UI:** `renderBooking()` (Book, `#book`), `renderRequestPanel()` (the
  calendar popover, Home's Needs attention, Book's list, the admin's
  Calendar → Requests), `renderBookingSettings()` + `renderAvailEditor()`
  in the Edit tutor dialog. Requests are hatched on the calendar and can't
  be dragged. The tutor's Calendar badge counts open requests.

## Drop-ins (guests, no account)

Migration 019. A family books a one-off session from peerprepacademy.com/book
or the portal's signed-out `#book`. **Guests have no account.** Everything they
do goes through a link holding `guest_bookings.token` (32 random bytes); none
of the new tables or views is readable by `anon`.

- **Statuses:** `requested` → `matched` (a tutor claimed it, with a payment
  hold until `claim_expires_at`) → `paid` → `scheduled` (a session exists) →
  `completed`. `cancelled` and `expired` are the other ends. An unpaid hold
  that runs out goes back to `requested` and is offered again (`released`).
  Paid but not placeable (the tutor became busy) stays `paid` for an admin to
  assign.
- **Server-only SQL:** every transition is a SECURITY DEFINER function
  revoked from clients: `guest_book`, `guest_claim` (an atomic `update … where
  status='requested'`, so the first claim wins), `guest_mark_paid`,
  `guest_place_session`, `guest_cancel` and `guest_expire`. The settings
  (price, hours, lead, caps) live in `dropin_settings`, the audit in
  `booking_claims`, and Stripe idempotency in `stripe_events`.
- **Tutors** read `dropin_requests`, an owner view: requested future
  bookings they haven't passed on, plus their own. It never shows the email,
  token or price, and shows the guest's name only on their own bookings.
- **Sessions:** `sessions.tutee_id` **can be null**; a drop-in session has
  `guest_booking_id` and `guest_label` ("Drop-in · {student}") instead.
  Anything that labels a session must use `guestLabel` when there is no
  tutee (`whoOf()` in the calendar). `sessions_guest_guard` keeps clients from
  creating guest rows, cancelling, moving or re-assigning them. A cancel goes
  through Calendar → Drop-ins, which refunds. `db.setSessionStatus` uses
  `update`, because an upsert would hit the insert checks.
- **Mail:** `_shared/guest.ts` sends the three guest emails (received,
  matched with Pay, all set with Join, `.ics` and cancel), the tutor
  offers (signed `dropin_claim` / `dropin_pass` tokens to the `#action=`
  card), and the admin notices. The invite pipeline has no tutee recipient
  for a drop-in; the tutor's copy is normal. `send-reminders` runs
  `guest_expire` and sends the guest's 1-hour reminder.
- **Guest links** open the Book page with `?b=<token>`, and act only when a
  button is pressed, so mail scanners change nothing. Pay is a GET to
  `guest-checkout`, which redirects to Stripe Checkout.
- **Finance:** priced at payment (`session_finance` already paid, tutor
  share from `tutor_rates`, and `sessions_finance_sync` skips guest rows), plus
  ledger income "Drop-in payment", which `finance.js` excludes from revenue
  like a package prepayment. A refund is a "Refund" expense.
- **UI:** tutor sidebar **Open requests** (`dropins`, `renderTutorDropins`),
  admin Calendar → **Drop-ins** (`renderAdminDropins`), and a tutor **Bio**
  in Edit tutor (`profiles.bio`, shown to the guest when matched).

## Record-only tutees

Migration 020. `profiles.record_only` marks a student kept for scheduling and
billing only. They are never emailed, never sign in, and are in no reminder,
invite or notification path. Sessions, logs, tutor and parent links, rates and
finance treat them as any tutee.

- **The account** is a real auth user plus a `tutee` profile, with a random
  password, `pin_set = false`, no setup link, and a made-up sign-in address,
  `<slug>-<6 chars>@tutees.peerprepacademy.com` (`TUTEE_EMAIL_DOMAIN`;
  `recordOnlyEmail()` in `_shared/setup.ts`). `isSyntheticEmail()` covers this
  domain and the tutors', so `sendEmail()` refuses both. `db.js` gives the UI a
  blank `email` and `recordOnly: true`, so the address never shows.
- **Creating:** `create-user` with `kind: 'tutee', record_only: true`. The
  flag travels in the auth metadata, so `handle_new_user` and
  `profiles_make_prefs` set it and leave `contact_email` null in one
  transaction. `send_setup` and `setup_link` refuse these accounts.
- **Upgrade** (give portal access): `update-user` with `record_only: false`
  and a real `email` in the same call. It sets the sign-in and contact email,
  then mints and mails a welcome setup link. Their upcoming sessions are not
  re-invited until one changes or an admin presses Resend invite; reminders
  start by themselves.
- **Making someone record only** is refused once they have set a PIN.
  Otherwise their email is replaced, the password is scrambled, and their
  setup link, queued reminders and invite rows are removed.
- **Who skips them:**
  - `reminders_sync` never queues one, and `send-reminders` skips any left over
  - `reconcile()` and `sendConfirmedNotices()` in `_shared/invites.ts`, which
    write no `session_invites` row for them
  - `_shared/booking.ts`, `setupAddress()` and `complete-setup`
  - `session-action` does not promise the tutor that the tutee was told
  - `sessions_missing_invites`, so the sweep does not chase a row nobody will
    ever be invited to

  The tutor's invite, confirmation and reminders, and a linked parent's mail,
  go out as usual. **New mail to a tutee must check `record_only` too.**
- **UI:** "Record only" on New tutee and Edit tutee, a grey badge wherever a
  tutee is listed or picked, a filter chip on the Users tab, and "Add email to
  give portal access" in place of Resend invite / Copy setup link / Reset PIN.

## Conventions

- Data-layer scripts belong in the real `<head>`, never in `<helmet>`.
- Template holes are `{{name}}` and must have a matching `v.name` in
  `renderVals()`; an undefined hole logs a runtime warning.
- Events are `sc-camel-on-click`, loops `<sc-for list as>`, conditionals
  `<sc-if value>`. HTML tags inside the template need the `sc-raw-` prefix
  (`sc-raw-table`, `sc-raw-td`, `sc-raw-select`, …).
- Every RLS-enabled table gets a RESTRICTIVE `_active_only` policy (see
  Accounts above), and the View-as read-only policies and trigger (016).
- Answer keys never reach a tutee's browser before they answer. Tutees read
  `problems_public` (no key) and get the key back through `revealed_answers`
  or the `submit_answer()` RPC.
- RLS policies that read other tables go through `SECURITY DEFINER` helpers
  (`get_my_role()`, `is_my_tutee()`, …) so they do not recurse.
- No comments in code unless they explain something non-obvious.
