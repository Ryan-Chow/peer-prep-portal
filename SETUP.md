# Setup: invites, confirmations, RSVPs and account setup

This covers migrations 014 and 015 and the Edge Functions that go with them.
Run the steps in order.

## 1. Run the migrations

In the Supabase SQL editor, run `migrations/014_session_invites_and_confirmations.sql`,
then `migrations/015_account_setup.sql`. The root `migration.sql` holds only
015, so do not use it in place of 014.

Both are safe to run again. 015 marks every existing account `pin_set = true`,
so nobody who signs in today is sent to the setup screen.

014 posts session changes to `send-session-invite` through pg_net, using the
same Vault secrets as 013 (`project_url`, `service_role_key`). If 013's
reminders work, these already exist.

## 2. Secrets

```sh
supabase secrets set \
  INVITE_ORGANIZER=sessions@mail.peerprepacademy.com \
  RESEND_INBOUND_SECRET=whsec_... \
  ADMIN_ALERT_EMAIL=you@example.com
```

| Secret | Used by | Notes |
| --- | --- | --- |
| `INVITE_ORGANIZER` | send-session-invite, inbound-rsvp | ORGANIZER and Reply-To on every invite. Must be an address Resend **receives** (step 4). Default `sessions@peerprepacademy.com`. |
| `RESEND_INBOUND_SECRET` | inbound-rsvp | The signing secret of the Resend webhook (`whsec_…`). |
| `ADMIN_ALERT_EMAIL` | escalations, reschedule requests, declines, forwarded replies | Optional. Comma-separated. Without it, every active admin's contact email gets them. |

These are already set from 013 and are used again: `RESEND_API_KEY`,
`REMINDER_SIGNING_SECRET`, `PORTAL_URL` (`https://portal.peerprepacademy.com`),
`REMINDER_FROM`, `REMINDER_TIMEZONE`, `TUTOR_EMAIL_DOMAIN` and `ALLOWED_ORIGIN`.

## 3. Deploy the functions

```sh
supabase functions deploy send-session-invite --no-verify-jwt
supabase functions deploy inbound-rsvp        --no-verify-jwt
supabase functions deploy complete-setup      --no-verify-jwt
supabase functions deploy send-reminders      --no-verify-jwt
supabase functions deploy session-action      --no-verify-jwt
supabase functions deploy create-user
supabase functions deploy update-user
```

`--no-verify-jwt` is needed because each of those functions is called with
something other than a user's JWT, and checks the caller itself:

- `send-session-invite` and `send-reminders` are called with the secret key.
- `inbound-rsvp` is called by Resend.
- `complete-setup` is called by someone who is not signed in yet.
- `session-action` is opened from emailed links.

## 4. Receiving calendar replies (Resend Inbound + GoDaddy)

When someone clicks Yes/No/Maybe in Gmail, Outlook or Apple Calendar, their
calendar emails a reply to the ORGANIZER address. Resend receives it, calls
`inbound-rsvp`, and the reply shows on the calendar.

**Use a subdomain.** Receiving needs an MX record. If
`peerprepacademy.com` already gets email (Google Workspace, GoDaddy email and
so on), changing the root domain's MX would break that inbox. So receive on
`mail.peerprepacademy.com` and set `INVITE_ORGANIZER=sessions@mail.peerprepacademy.com`.
Use the root domain only if it has no MX records today.

1. **Resend → Domains → Add domain**: `mail.peerprepacademy.com`. Turn on
   **Receiving**. Resend lists the records to add.
2. **GoDaddy → My Products → the domain → DNS → Add new record**, for each
   one Resend lists:
   - **MX**: Name `mail`, Value as Resend gives it (e.g.
     `inbound-smtp.us-east-1.amazonaws.com`), Priority `10`.
   - **TXT** (SPF / DKIM) and any **CNAME**: Name as Resend gives it, minus the
     trailing `.peerprepacademy.com` (GoDaddy adds that part itself).
   - TTL: the default (1 hour) is fine.
3. Wait until Resend shows the domain **Verified**. This usually takes minutes,
   and can take up to 48 hours.
4. **Resend → Webhooks → Add endpoint**:
   - URL: `https://<project-ref>.supabase.co/functions/v1/inbound-rsvp`
   - Event: `email.received`

   Copy the signing secret into `RESEND_INBOUND_SECRET`.
5. **Test it.** Book a session for yourself and accept the invite in your
   calendar. The event's popover should show "Tutor: Accepted" within a minute.
   If it doesn't, check `supabase functions logs inbound-rsvp`.

How replies are handled:

- **A tutor's Accepted** counts as confirming the session.
- **A tutee's Declined** emails the admins.
- **A reply with no calendar part** (someone answered in words) is forwarded to
  the admins, which is why the invite says "Reply to this email to reschedule."

The signed Confirm button in the tutor's email works without any of this. If
Inbound is not set up, confirmations still work. Only the RSVP chips are
missing.

## 5. Schedule

These defaults are set in Calendar → Reliability → Confirmation schedule:

- Tutors are asked to confirm **24 hours** before each session.
- Tutors get a plain reminder with the join link **3 hours** before.
- You are alerted if a session is still unconfirmed **20 hours** after the
  request. You are also alerted if it is unconfirmed 2 hours before the start,
  for sessions booked too late for the usual timing.

Tutees keep their own reminder time from Notifications.

## 6. What changes for people

- **New accounts.** The admin never sets a PIN. A new tutee's welcome email
  goes to their sign-in email. For a new tutor, enter a contact email to have
  the welcome emailed. If you leave it blank, use **Copy setup link** and send
  the link however you reach them. Setup links last 7 days.
- **Setup.** Everyone chooses a 6-digit PIN. Tutors also give a contact email
  (confirmed by a one-tap link) and can add a phone number and their Zoom or
  Meet room.
- **Forgot PIN.** "Forgot PIN?" on the sign-in card, or **Reset PIN** on the
  Users tab, sends a link that lasts 24 hours. The old PIN works until the new
  one is set.
- **Existing tutors** should set their meeting room under Profile. The Users
  tab marks tutors without one with a red **No link**.

# View as (migration 016)

1. In the SQL editor, run `migrations/016_view_as.sql`. The root
   `migration.sql` is a copy of it.
2. Copy the legacy JWT secret: Dashboard → Project Settings → JWT Keys →
   **Legacy JWT Secret**. Then run
   `npx supabase secrets set IMPERSONATION_JWT_SECRET=<that secret>`.
   View-as tokens are signed with it. They only work while that legacy secret
   is still accepted, so don't revoke it.
3. Run `npx supabase functions deploy impersonate`.
4. Redeploy these functions so they refuse View-as tokens:
   `create-user`, `update-user`, `delete-user`, `cache-image` and
   `send-session-invite` (all through the shared admin check), plus
   `notification-prefs`, `send-reminders` and `complete-setup`.

# Parents (017) and self-service booking (018)

1. In the SQL editor, run `migrations/017_parent_role.sql`, then
   `migrations/018_self_service_booking.sql`. The root `migration.sql` holds
   only 018, so run 017 from the folder first. Both are safe to run again.
   - 017 marks every session log dated before **Sept 23, 2026** as hidden
     from parents, and every later one visible.
   - 018 marks existing sessions with a place and no link as in person.
2. No new secrets. Booking mail and links use the ones from 013/014
   (`RESEND_API_KEY`, `REMINDER_SIGNING_SECRET`, `PORTAL_URL`, …).
3. Redeploy every function that shares code with these changes:

   ```sh
   npx supabase functions deploy send-session-invite --no-verify-jwt
   npx supabase functions deploy send-reminders      --no-verify-jwt
   npx supabase functions deploy session-action      --no-verify-jwt
   npx supabase functions deploy inbound-rsvp        --no-verify-jwt
   npx supabase functions deploy complete-setup      --no-verify-jwt
   npx supabase functions deploy create-user
   npx supabase functions deploy update-user
   npx supabase functions deploy impersonate
   npx supabase functions deploy notification-prefs
   ```

4. Push the site (script versions are `?v=18`).

What changes for people:

- **Parents.** Users tab → **New parent**: name, email, and the children
  they may see. They get a setup link, pick a PIN, and sign in on the
  Student tab. They see Home, Calendar, Book, Progress and the tutor's
  "Parent communication" notes, and receive the same invites, confirmations
  and reminders as their child.
- **Booking.** Tutees and parents get **Book a session**. A request holds
  the slot and emails the tutor Accept / Decline links. Nothing is booked,
  and no invite goes out, until the tutor accepts. Unanswered requests are
  cancelled after 48 hours. Per tutor, under Users → Edit tutor → Booking:
  whether they take bookings, minimum notice (24 h), how far ahead (30 days),
  session lengths (60 and 90 min) and weekly hours. Requests waiting on a
  tutor are under Calendar → Requests, where you can answer for them.
- **Prices.** Book shows "Estimated: $X" from the tutee's hourly rate
  (Finance → Rates), or "Rate not set" without one. Finance itself is
  unchanged: the session is priced when it is completed, as before.

# Drop-in booking for guests (019)

Families without an account book a one-off session at
**peerprepacademy.com/book**, or at **portal.peerprepacademy.com/#book** while
signed out. The steps: a request, a tutor claims it, the family pays through
Stripe, and the session goes on the tutor's calendar. Guests never sign in;
every link they get carries a signed token.

1. **Run `migrations/019_guest_bookings.sql`.** The root `migration.sql` is
   the same file, and it is safe to run again. It makes `sessions.tutee_id`
   nullable; a drop-in session has `guest_booking_id` instead.
2. **Stripe** (dashboard, in Test mode first):
   - Developers → API keys: copy the **secret key** (`sk_test_…`, then
     `sk_live_…`). No product is needed: Checkout is created with the price
     inline (slots × the drop-in price).
   - Developers → Webhooks → Add endpoint:
     `https://zyugzsscxhcmzbxpsglv.supabase.co/functions/v1/stripe-webhook`.
     The events are `checkout.session.completed`,
     `checkout.session.async_payment_succeeded` and `charge.refunded`. Copy
     its **signing secret** (`whsec_…`).
   - Live mode has its own keys and its own endpoint, so set both secrets
     again when you switch.
3. **Cloudflare Turnstile** (dash.cloudflare.com → Turnstile → Add widget,
   Managed). Hostnames: `peerprepacademy.com` and `portal.peerprepacademy.com`.
   - The **site key** is public. It goes in `config.js` (`TURNSTILE_SITE_KEY`)
     and in the marketing page (step 6).
   - The **secret key** goes in Supabase. Without it, every request is
     refused.
4. **Secrets.** Run these in Terminal and paste each value yourself:

   ```sh
   npx supabase secrets set STRIPE_SECRET_KEY=...
   npx supabase secrets set STRIPE_WEBHOOK_SECRET=...
   npx supabase secrets set TURNSTILE_SECRET=...
   # optional; these are the defaults
   npx supabase secrets set BOOK_URL=https://peerprepacademy.com/book/
   npx supabase secrets set GUEST_ORIGINS=https://peerprepacademy.com,https://www.peerprepacademy.com,https://portal.peerprepacademy.com
   ```

   `GUEST_REPLY_TO` (optional) sets where guests' replies go. Without it,
   they go to the first admin's contact email.
5. **Deploy.** The guest and Stripe functions take no user token:

   ```sh
   npx supabase functions deploy guest-book     --no-verify-jwt
   npx supabase functions deploy guest-cancel   --no-verify-jwt
   npx supabase functions deploy guest-checkout --no-verify-jwt
   npx supabase functions deploy stripe-webhook --no-verify-jwt
   npx supabase functions deploy claim-booking
   ```

   Then redeploy everything that shares the changed code: the same list as
   017/018 above (`send-session-invite`, `send-reminders`, `session-action`,
   `inbound-rsvp`, `complete-setup` with `--no-verify-jwt`; `create-user`,
   `update-user`, `impersonate`, `notification-prefs` normally).
6. **Marketing page.** Copy `marketing/book/index.html` from this repo to
   `book/index.html` in the `ryan-chow.github.io` repo. Replace
   `REPLACE_WITH_TURNSTILE_SITE_KEY` with the site key, then push. It loads
   `guest-book.js` from the portal, so the portal must be pushed first.
7. **Push the portal** (script versions are `?v=19`).

What changes for people:

- **Guests:** they pick 30-minute blocks (one to four) between 9 AM and
  9 PM Pacific, at least 2 hours ahead. They see the price and send the
  request. Three emails follow:
  1. "Request received". Nothing is charged yet.
  2. "You're matched with {tutor}", with the tutor's bio and a Pay button.
  3. "You're all set", with Join, an `.ics` file and a cancel link.

  They also get a reminder an hour before. Cancelling 2 or more hours
  before the start refunds in full; after that there is no refund.
- **Tutors:**
  - Each request is emailed, with Claim and Pass, to every active tutor
    whose weekly hours cover the slot (or who has set none) and who has a
    verified contact email.
  - **Open requests** in the sidebar lists them. The first claim wins.
  - The family then has 24 hours to pay (less if the session is sooner). If
    they don't, the request is offered to everyone again.
  - Once paid, it is on the tutor's calendar as "Drop-in · {student}", with
    the normal invite and reminders.
  - Tutors can mark it completed and write a log, but can't move or cancel it.
- **Admins:** Calendar → **Drop-ins** has:
  - every booking, by status
  - **Assign** to a tutor (skipping the claim)
  - **Cancel & refund**, or **Cancel, no refund**
  - **Email tutors again**
  - the claim log
  - the price per 30 minutes ($29.99; it applies to new requests)

  Users → Edit tutor has a **Bio** that guests see when they are matched.
- **Finance:**
  - A paid drop-in is a session that is already paid, with the tutor's pay
    from their rate.
  - The card payment is also logged as "Drop-in payment" income. Like a
    package prepayment, that income is not counted twice in revenue.
  - A refund is a "Refund" expense. If the tutor's pay was still owed, it
    is set to $0.

# Record-only tutees (020)

Students you only track for sessions and billing. They have no email and no
portal login, and nothing is ever sent to them.

1. **Run `migrations/020_record_only_tutees.sql` first**, before deploying.
   The functions below read the new column. The root `migration.sql` is the
   same file, and it is safe to run again.
2. **Secrets:** none needed. `TUTEE_EMAIL_DOMAIN` is optional and defaults to
   `tutees.peerprepacademy.com`. Never give that domain a real inbox.
3. **Deploy:**

   ```sh
   npx supabase functions deploy create-user
   npx supabase functions deploy update-user
   npx supabase functions deploy notification-prefs
   npx supabase functions deploy send-reminders      --no-verify-jwt
   npx supabase functions deploy send-session-invite --no-verify-jwt
   npx supabase functions deploy session-action      --no-verify-jwt
   npx supabase functions deploy complete-setup      --no-verify-jwt
   ```

   The other functions share these files but behave the same, so they can wait
   for their next deploy.
4. **Push the portal** (script versions are `?v=20`).

How to use it:

- **Add one:** Users → New tutee → tick **Record only**. Only a name is needed.
- **Give them access later:** **Add email to give portal access** on their row.
  Saving emails them a setup link, and everything already logged stays theirs.
- **Make an existing tutee record only:** Edit → tick **Record only**. This
  works until they have set a PIN.
- **Parents** can still be linked, and get their own invites and reminders.
