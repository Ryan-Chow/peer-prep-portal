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
