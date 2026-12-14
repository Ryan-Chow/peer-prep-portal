// send-reminders — queues and sends session reminders.
//
// Called three ways:
//   * by the scheduler every five minutes (pg_cron with the secret key as the
//     bearer, or the GitHub Actions fallback with x-cron-secret): queue the
//     next 48 hours, send whatever is due, escalate unconfirmed sessions to
//     the coordinator, retry calendar invites that failed or never went, and
//     record the run;
//   * by an admin: { action: 'run' } does the same now, { action: 'resend',
//     reminder_id } sends one row again;
//   * by anyone signed in: { action: 'test' } sends the caller a sample on
//     the channels they have turned on, and writes no reminder row.
//
// Deploy:  supabase functions deploy send-reminders --no-verify-jwt
//          (a secret key is not a JWT, so the gateway check has to be off;
//          this function checks every caller itself)
// Secrets: RESEND_API_KEY, REMINDER_SIGNING_SECRET, CRON_SECRET (fallback
//          only), TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM
//          (optional), PORTAL_URL, REMINDER_TIMEZONE, ALLOWED_ORIGIN,
//          INVITE_ORGANIZER, ADMIN_ALERT_EMAIL (optional)

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { cors, json, VIEW_AS_REFUSAL, viewAsClaim } from '../_shared/admin.ts';
import {
  actionLink, emailAdmins, esc, fmtDay, fmtShort, fmtTime, isE164, isLink, isSyntheticEmail, PORTAL_URL, relDay,
  renderReminder, sameSecret, secretKeys, sendEmail, serviceClient, signToken, smsProvider,
} from '../_shared/reminders.ts';
import { ensureNonce, ORGANIZER, profileNames, reconcile, SESSION_COLS, SessionRow, tuteeLabel, uidsFor } from '../_shared/invites.ts';
import { Booking, loadBooking, notifyTutors, sendAllSet, sendExpired, tellTutor, whenShort, whenText } from '../_shared/guest.ts';

interface Reminder {
  id: string;
  session_id: string;
  recipient_id: string;
  channel: 'email' | 'sms' | 'push';
  kind: 'reminder' | 'tutor_reminder' | 'confirm';
  lead_min: number;
  scheduled_for: string;
  session_starts_at: string;
  attempts: number;
}
type Session = SessionRow;
interface Person { id: string; display_name: string | null; username: string | null; role: string; active: boolean; record_only?: boolean }
interface Prefs {
  profile_id: string; contact_email: string | null; contact_email_verified_at: string | null; phone: string | null;
  reminder_email: boolean; reminder_sms: boolean; reminder_lead_min: number; last_test_at: string | null;
}
interface Outcome { status: 'sent' | 'failed' | 'skipped'; error: string | null; provider_id?: string | null }

const DEFAULT_PREFS = { reminder_email: true, reminder_sms: false, reminder_lead_min: 60 };
const nameOf = (p?: Person) => (p && (p.display_name || p.username)) || 'there';
const SIX_HOURS = 6 * 3600;

// ---- one row ---------------------------------------------------------------

// The lead the subject states: the scheduled one, unless the session was
// booked inside it, when it is the time actually left (to 5 minutes).
function leadFor(r: Reminder, s: Session, now: Date): number {
  const nominal = Math.round((Date.parse(r.session_starts_at) - Date.parse(r.scheduled_for)) / 60000);
  const left = (Date.parse(s.starts_at) - now.getTime()) / 60000;
  return left < nominal - 10 ? Math.max(5, Math.round(left / 5) * 5) : nominal;
}

async function deliverOne(admin: SupabaseClient, r: Reminder, s: Session | undefined, members: Session[], people: Map<string, Person>, prefsOf: Map<string, Prefs>, now: Date): Promise<Outcome> {
  const skip = (error: string): Outcome => ({ status: 'skipped', error });
  if (!s) return skip('Session deleted');
  if (s.status !== 'scheduled') return skip(s.status === 'cancelled' ? 'Session cancelled' : 'Session no longer scheduled');
  if (Date.parse(s.starts_at) <= now.getTime()) return skip('Session started before the reminder went out');

  const who = people.get(r.recipient_id);
  if (!who || !who.active) return skip('Recipient deactivated');
  // reminders_sync queues none for them; this is for a row queued before the
  // account was made record-only.
  if (who.record_only) return skip('Record-only student');
  const p = prefsOf.get(r.recipient_id);
  const prefs = { ...DEFAULT_PREFS, ...(p ?? {}) };
  const forTutor = r.recipient_id === s.tutor_id;

  const coming = members.filter((m) => m.status === 'scheduled');
  const confirmed = members.some((m) => !!m.confirmed_at);
  if (r.kind === 'confirm') {
    if (r.channel !== 'email') return skip('Confirmation requests go by email');
    if (confirmed) return skip('Already confirmed');
  }
  const join = s.meeting_link && isLink(s.meeting_link) ? s.meeting_link : '';
  const facts = {
    forTutor,
    recipientName: nameOf(who),
    tutorName: nameOf(people.get(s.tutor_id)),
    tuteeNames: forTutor ? (coming.length ? coming : [s]).map((m) => tuteeLabel(m, people)) : [nameOf(who.role === 'parent' ? people.get(s.tutee_id) : who)],
    forChild: who.role === 'parent' ? nameOf(people.get(s.tutee_id)) : undefined,
    startsAt: s.starts_at, endsAt: s.ends_at, location: join || (s.location ?? ''),
    joinLink: join || undefined,
    leadMin: leadFor(r, s, now),
  } as Parameters<typeof renderReminder>[0];

  // A session booked late has its 24-hour request and its 3-hour reminder due
  // at once. The request carries the join link and the buttons, so the plain
  // reminder would only say the same thing twice.
  if (r.kind === 'tutor_reminder' && r.channel === 'email' && !confirmed) {
    const { data: req } = await admin.from('session_reminders').select('status, sent_at, scheduled_for')
      .eq('session_id', r.session_id).eq('recipient_id', r.recipient_id).eq('kind', 'confirm').eq('channel', 'email').maybeSingle();
    const due = req && Date.parse(req.scheduled_for) <= now.getTime();
    const recent = req && req.status === 'sent' && req.sent_at && now.getTime() - Date.parse(req.sent_at) < 30 * 60000;
    if (due && (req.status === 'pending' || recent)) return skip('Covered by the confirmation request sent at the same time');
  }

  // The confirmation request, and the tutor's later reminder while they still
  // have not confirmed, carry Confirm / Need to reschedule. The links expire
  // when the session starts and stop working once it moves.
  if (forTutor && !confirmed && s.status === 'scheduled' && r.channel === 'email') {
    const nonce = await ensureNonce(admin, coming.length ? coming : [s]);
    const e = Math.floor(Date.parse(s.starts_at) / 1000);
    const [c, rs] = nonce ? await Promise.all([
      signToken({ a: 'confirm', s: s.id, r: r.recipient_id, n: nonce, e }),
      signToken({ a: 'reschedule', s: s.id, r: r.recipient_id, n: nonce, e }),
    ]) : [null, null];
    if (c) facts.confirmLink = actionLink(c);
    if (rs) facts.rescheduleLink = actionLink(rs);
    if (r.kind === 'confirm' && !c) return { status: 'failed', error: 'Signed links are not configured: REMINDER_SIGNING_SECRET is not set.' };
  }

  if (r.channel === 'email') {
    if (!prefs.reminder_email) return skip('Email reminders turned off');
    const to = (p?.contact_email ?? '').trim();
    if (!to) return skip('No contact email');
    if (!p?.contact_email_verified_at) return skip('Contact email not verified');
    if (isSyntheticEmail(to)) return skip('No contact email');
    if (r.kind === 'confirm') {
      const m = renderConfirmRequest(facts);
      const res = await sendEmail(to, m.subject, m.html, m.text, { replyTo: ORGANIZER });
      if (res.skipped) return skip(res.error ?? 'Not sent');
      if (!res.ok) return { status: 'failed', error: res.error ?? 'Send failed' };
      await admin.from('sessions').update({ confirm_requested_at: new Date().toISOString() })
        .in('id', members.map((x) => x.id)).is('confirm_requested_at', null);
      return { status: 'sent', error: null, provider_id: res.id ?? null };
    }
    if (forTutor) {
      facts.logLink = PORTAL_URL + '/#log=' + s.id;
      const token = await signToken({ a: 'complete', s: s.id, r: r.recipient_id, e: Math.floor(now.getTime() / 1000) + SIX_HOURS });
      if (token) facts.completeLink = actionLink(token);
    }
    const m = renderReminder(facts);
    const res = await sendEmail(to, m.subject, m.html, m.text);
    if (res.skipped) return skip(res.error ?? 'Not sent');
    return res.ok ? { status: 'sent', error: null, provider_id: res.id ?? null } : { status: 'failed', error: res.error ?? 'Send failed' };
  }

  if (r.channel === 'sms') {
    if (!prefs.reminder_sms) return skip('SMS reminders turned off');
    const phone = (p?.phone ?? '').trim();
    if (!phone || !isE164(phone)) return skip('No phone number');
    const { provider, reason } = smsProvider();
    if (!provider) return skip(reason);
    const res = await provider.send(phone, renderReminder(facts).sms);
    return res.ok ? { status: 'sent', error: null, provider_id: res.id ?? null } : { status: 'failed', error: res.error ?? 'Send failed' };
  }

  return skip('Push reminders are not available yet');
}

// Every row on its own: one bad address or a provider outage marks that row
// failed and the rest still go.
async function deliver(admin: SupabaseClient, list: Reminder[], now: Date) {
  const tally = { sent: 0, failed: 0, skipped: 0 };
  if (!list.length) return { tally, outcomes: new Map<string, Outcome>() };

  const sessionIds = [...new Set(list.map((r) => r.session_id))];
  const { data: sRows, error: sErr } = await admin.from('sessions').select(SESSION_COLS).in('id', sessionIds);
  if (sErr) throw new Error('reading sessions: ' + sErr.message);
  const sessions = new Map((sRows ?? []).map((s: Session) => [s.id, s]));

  const groupIds = [...new Set([...sessions.values()].map((s) => s.group_id).filter(Boolean))] as string[];
  const groups = new Map<string, Session[]>();
  if (groupIds.length) {
    const { data, error } = await admin.from('sessions').select(SESSION_COLS).in('group_id', groupIds);
    if (error) throw new Error('reading groups: ' + error.message);
    for (const g of (data ?? []) as Session[]) groups.set(g.group_id!, [...(groups.get(g.group_id!) ?? []), g]);
  }

  const personIds = new Set<string>(list.map((r) => r.recipient_id));
  for (const s of sessions.values()) { personIds.add(s.tutor_id); if (s.tutee_id) personIds.add(s.tutee_id); }
  for (const g of groups.values()) for (const m of g) if (m.tutee_id) personIds.add(m.tutee_id);
  const [{ data: pRows, error: pErr }, { data: nRows, error: nErr }] = await Promise.all([
    admin.from('profiles').select('id, display_name, username, role, active, record_only').in('id', [...personIds]),
    admin.from('notification_prefs').select('*').in('profile_id', [...new Set(list.map((r) => r.recipient_id))]),
  ]);
  if (pErr) throw new Error('reading profiles: ' + pErr.message);
  if (nErr) throw new Error('reading preferences: ' + nErr.message);
  const people = new Map((pRows ?? []).map((p: Person) => [p.id, p]));
  const prefsOf = new Map((nRows ?? []).map((p: Prefs) => [p.profile_id, p]));

  const outcomes = new Map<string, Outcome>();
  for (const r of list) {
    const s = sessions.get(r.session_id);
    let out: Outcome;
    try {
      out = await deliverOne(admin, r, s, s?.group_id ? groups.get(s.group_id) ?? [s] : s ? [s] : [], people, prefsOf, now);
    } catch (e) {
      out = { status: 'failed', error: e instanceof Error ? e.message : String(e) };
    }
    outcomes.set(r.id, out);
    tally[out.status]++;
    const patch: Record<string, unknown> = { status: out.status, error: out.error };
    if (out.status === 'sent') { patch.sent_at = new Date().toISOString(); patch.provider_id = out.provider_id ?? null; }
    const { error } = await admin.from('session_reminders').update(patch).eq('id', r.id);
    if (error) console.error('[send-reminders] could not record', r.id, error.message);
  }
  return { tally, outcomes };
}

// ---- the confirmation request -------------------------------------------

function renderConfirmRequest(f: Parameters<typeof renderReminder>[0]) {
  const who = f.tuteeNames.length > 1 ? 'your group session (' + f.tuteeNames.join(', ') + ')' : 'your session with ' + (f.tuteeNames[0] ?? 'your tutee');
  const day = relDay(f.startsAt);
  const subject = 'Please confirm your session ' + day + ': ' +
    (f.tuteeNames.length > 1 ? 'group' : f.tuteeNames[0] ?? 'tutee') + ' at ' + fmtTime(f.startsAt);
  const btn = (href: string, label: string, primary: boolean) =>
    '<a href="' + esc(href) + '" style="display:inline-block;margin:4px 8px 4px 0;padding:12px 18px;text-decoration:none;border-radius:4px;font-weight:bold;' +
    (primary ? 'background:#1b4a80;color:#fff' : 'border:1px solid #8c1d18;color:#8c1d18') + '">' + esc(label) + '</a>';
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1a1a1a;max-width:520px">' +
    '<p>Hi ' + esc(f.recipientName) + ',</p>' +
    '<p>Please confirm ' + esc(who) + ' ' + esc(day) + ', ' + esc(fmtDay(f.startsAt)) + ' at ' + esc(fmtTime(f.startsAt)) + '.</p>' +
    (f.joinLink ? '<p>Join link: <a href="' + esc(f.joinLink) + '">' + esc(f.joinLink) + '</a></p>' : f.location ? '<p>Where: ' + esc(f.location) + '</p>' : '') +
    '<p>' + (f.confirmLink ? btn(f.confirmLink, 'Confirm', true) : '') + (f.rescheduleLink ? btn(f.rescheduleLink, 'Need to reschedule', false) : '') + '</p>' +
    '<p style="font-size:12px;color:#666">Each button opens the portal and asks once more before it changes anything. They work until the session starts.</p>' +
    '<p style="font-size:12px;color:#666">' + esc(PORTAL_URL) + '</p></div>';
  const text = ['Hi ' + f.recipientName + ',', '', 'Please confirm ' + who + ' ' + day + ', ' + fmtDay(f.startsAt) + ' at ' + fmtTime(f.startsAt) + '.', '']
    .concat(f.joinLink ? ['Join link: ' + f.joinLink, ''] : [])
    .concat(f.confirmLink ? ['Confirm: ' + f.confirmLink] : [])
    .concat(f.rescheduleLink ? ['Need to reschedule: ' + f.rescheduleLink] : [])
    .join('\n');
  return { subject, html, text };
}

// ---- escalation ------------------------------------------------------------

async function setting(admin: SupabaseClient, key: string, fallback: number): Promise<number> {
  const { data } = await admin.from('reminder_settings').select('value').eq('key', key).maybeSingle();
  const n = Number(data?.value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Still unconfirmed escalate_after_hours after the request went out, or two
// hours before the start for a session booked too late for that: the
// coordinator gets one email per occurrence, and the event gets its
// "Unconfirmed" badge (escalated_at).
async function escalate(admin: SupabaseClient, now: Date): Promise<number> {
  const hours = await setting(admin, 'escalate_after_hours', 20);
  const cutoff = new Date(now.getTime() - hours * 3600000).toISOString();
  const soon = new Date(now.getTime() + 2 * 3600000).toISOString();
  const { data, error } = await admin.from('sessions').select(SESSION_COLS)
    .eq('status', 'scheduled').is('confirmed_at', null).is('escalated_at', null)
    .not('confirm_requested_at', 'is', null)
    .gt('starts_at', now.toISOString())
    .or('confirm_requested_at.lte.' + cutoff + ',starts_at.lte.' + soon)
    .limit(200);
  if (error) throw new Error('escalation: ' + error.message);
  const occ = new Map<string, Session[]>();
  for (const r of (data ?? []) as Session[]) occ.set(r.group_id ?? r.id, [...(occ.get(r.group_id ?? r.id) ?? []), r]);
  let n = 0;
  for (const rows of occ.values()) {
    const { data: claimed } = await admin.from('sessions').update({ escalated_at: now.toISOString() })
      .in('id', rows.map((r) => r.id)).is('escalated_at', null).is('confirmed_at', null).select('id');
    if (!claimed?.length) continue;
    const s = rows[0];
    const names = await profileNames(admin, [s.tutor_id, ...rows.map((r) => r.tutee_id)]);
    await emailAdmins(admin, 'Unconfirmed: ' + names.get(s.tutor_id) + ' — ' + fmtShort(s.starts_at), [
      names.get(s.tutor_id) + ' has not confirmed their session with ' + rows.map((r) => r.guest_label || names.get(r.tutee_id)).join(', ') +
        ' ' + relDay(s.starts_at, now) + ' at ' + fmtTime(s.starts_at) + '.',
      'The confirmation request went out and nobody has answered. It shows as Unconfirmed on the calendar until they confirm.',
    ], [[PORTAL_URL + '/#log=' + s.id, 'Open it in the portal']]);
    n++;
  }
  return n;
}

// ---- calendar invites the webhook did not deliver ---------------------------

async function inviteSweep(admin: SupabaseClient) {
  const [{ data: failed }, { data: missing, error: missErr }] = await Promise.all([
    admin.from('session_invites').select('ics_uid').eq('status', 'failed').lt('attempts', 3).limit(50),
    admin.rpc('sessions_missing_invites', { p_limit: 25 }),
  ]);
  if (missErr) throw new Error('sessions_missing_invites: ' + missErr.message);
  const uids = new Set<string>((failed ?? []).map((r: { ics_uid: string }) => r.ics_uid));
  const ids = ((missing ?? []) as (string | { sessions_missing_invites: string })[]).map((x) => typeof x === 'string' ? x : x.sessions_missing_invites);
  if (ids.length) for (const u of (await uidsFor(admin, ids.map((id) => ({ id })))).uids) uids.add(u);
  if (!uids.size) return { sent: 0, failed: 0, skipped: 0, unchanged: 0 };
  return reconcile(admin, uids);
}

// ---- the scheduled run ----------------------------------------------------

async function run(admin: SupabaseClient, source: string) {
  const now = new Date();
  const started = now.toISOString();
  // Booking requests nobody answered (018). The webhook emails the booker.
  const expire = await admin.rpc('booking_expire', { p_now: started });
  if (expire.error && !/booking_expire/.test(expire.error.message)) console.error('[booking_expire]', expire.error.message);
  const sync = await admin.rpc('reminders_sync', { p_now: started });
  if (sync.error) throw new Error('reminders_sync: ' + sync.error.message);
  const claim = await admin.rpc('reminders_claim', { p_now: started, p_limit: 100 });
  if (claim.error) throw new Error('reminders_claim: ' + claim.error.message);
  const claimed = (claim.data ?? []) as Reminder[];
  const { tally } = await deliver(admin, claimed, now);
  // Each step on its own: a failure in one is reported, not a reason to skip
  // the rest of the run.
  let escalated = 0, invites: Awaited<ReturnType<typeof inviteSweep>> | null = null;
  const problems: string[] = [];
  try { escalated = await escalate(admin, now); } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); }
  try { invites = await inviteSweep(admin); } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); }
  let dropins: Awaited<ReturnType<typeof guestPass>> | null = null;
  try { dropins = await guestPass(admin, now); } catch (e) { problems.push('drop-ins: ' + (e instanceof Error ? e.message : String(e))); }
  const summary = {
    at: started, finished_at: new Date().toISOString(), source, queued: Number(sync.data) || 0, claimed: claimed.length, ...tally,
    escalated, invites, expired: Number(expire.data) || 0, dropins, problems: problems.length ? problems : undefined,
  };
  const { error } = await admin.from('reminder_settings').upsert({ key: 'last_run', value: summary, updated_at: summary.finished_at });
  if (error) console.error('[send-reminders] could not record the run', error.message);
  return summary;
}

// ---- drop-ins (019) -----------------------------------------------------------

// Requests nobody claimed in time expire (the guest and the admins are told);
// claims nobody paid for go back to every tutor; a paid guest gets EMAIL 3
// again an hour before. A project without 019 skips all of it.
async function guestPass(admin: SupabaseClient, now: Date) {
  const { data, error } = await admin.rpc('guest_expire', { p_now: now.toISOString() });
  if (error) {
    if (/guest_expire/.test(error.message)) return null;
    throw new Error('guest_expire: ' + error.message);
  }
  const out = { expired: 0, released: 0, reminded: 0 };
  for (const id of (data?.expired ?? []) as string[]) {
    const b = await loadBooking(admin, { id });
    if (b && await sendExpired(admin, b)) out.expired++;
  }
  for (const r of (data?.released ?? []) as { id: string; tutor_id: string | null }[]) {
    const b = await loadBooking(admin, { id: r.id });
    if (!b) continue;
    out.released++;
    await tellTutor(admin, r.tutor_id, 'Released: ' + b.subject + ', ' + whenShort(b),
      ['The family didn’t pay in time for the drop-in you claimed (' + whenText(b) + '), so it went back to the open requests. Your time is free again.']);
    await notifyTutors(admin, b, true);
  }
  const { data: soon } = await admin.from('guest_bookings').select('*').eq('status', 'scheduled').is('guest_reminded_at', null)
    .gt('starts_at', now.toISOString()).lte('starts_at', new Date(now.getTime() + 3600e3).toISOString());
  for (const b of (soon ?? []) as Booking[]) {
    const { data: claimed } = await admin.from('guest_bookings').update({ guest_reminded_at: now.toISOString() })
      .eq('id', b.id).is('guest_reminded_at', null).select('id');
    // Paid in the last 45 minutes: the "You're all set" mail just went.
    if (claimed?.length && Date.parse(b.paid_at ?? '') < now.getTime() - 45 * 60e3 && await sendAllSet(admin, b, true)) out.reminded++;
  }
  return out;
}

// ---- callers ---------------------------------------------------------------

function isScheduler(req: Request): boolean {
  const cronSecret = Deno.env.get('CRON_SECRET');
  const header = req.headers.get('x-cron-secret') ?? '';
  if (cronSecret && header && sameSecret(header, cronSecret)) return true;
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  return !!bearer && secretKeys().some((k) => sameSecret(bearer, k));
}

async function testSend(admin: SupabaseClient, me: Person) {
  const { data: p } = await admin.from('notification_prefs').select('*').eq('profile_id', me.id).maybeSingle();
  const prefs = p as Prefs | null;
  if (prefs?.last_test_at && Date.now() - Date.parse(prefs.last_test_at) < 60000) {
    return json({ error: 'One test a minute — try again shortly.' }, 429);
  }
  await admin.from('notification_prefs').update({ last_test_at: new Date().toISOString() }).eq('profile_id', me.id);

  const forTutor = me.role === 'tutor' || me.role === 'admin';
  const lead = prefs?.reminder_lead_min ?? 60;
  const start = new Date(Date.now() + lead * 60000);
  start.setMinutes(Math.ceil(start.getMinutes() / 15) * 15, 0, 0);
  const m = renderReminder({
    forTutor, test: true, recipientName: nameOf(me),
    tutorName: forTutor ? nameOf(me) : 'your tutor', tuteeNames: forTutor ? ['Example tutee'] : [nameOf(me)],
    startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 3600000).toISOString(),
    location: 'Zoom', leadMin: lead,
  });

  const result: Record<string, { status: string; detail: string }> = {};
  const email = (prefs?.contact_email ?? '').trim();
  if (!(prefs?.reminder_email ?? true)) result.email = { status: 'skipped', detail: 'Email reminders are turned off.' };
  else if (!email || isSyntheticEmail(email)) result.email = { status: 'skipped', detail: 'No contact email yet.' };
  else if (!prefs?.contact_email_verified_at) result.email = { status: 'skipped', detail: 'Your contact email is not verified yet.' };
  else {
    const r = await sendEmail(email, m.subject, m.html, m.text);
    result.email = r.ok ? { status: 'sent', detail: 'Sent to ' + email + '.' } : { status: 'failed', detail: r.error ?? 'Send failed.' };
  }

  if (!prefs?.reminder_sms) result.sms = { status: 'skipped', detail: 'Text reminders are turned off.' };
  else if (!prefs.phone || !isE164(prefs.phone)) result.sms = { status: 'skipped', detail: 'No phone number.' };
  else {
    const { provider, reason } = smsProvider();
    if (!provider) result.sms = { status: 'skipped', detail: reason };
    else {
      const r = await provider.send(prefs.phone, m.sms);
      result.sms = r.ok ? { status: 'sent', detail: 'Sent to ' + prefs.phone + '.' } : { status: 'failed', detail: r.error ?? 'Send failed.' };
    }
  }
  return json(result);
}

async function resend(admin: SupabaseClient, id: unknown) {
  if (typeof id !== 'string' || !id) return json({ error: 'A reminder is required.' }, 400);
  const { data: row, error } = await admin.from('session_reminders').select('*').eq('id', id).maybeSingle();
  if (error) return json({ error: 'Could not read that reminder.' }, 500);
  if (!row) return json({ error: 'No such reminder.' }, 404);
  const now = new Date();
  const { data: s } = await admin.from('sessions').select('status, starts_at').eq('id', row.session_id).maybeSingle();
  if (!s || s.status !== 'scheduled') return json({ error: 'That session is no longer scheduled.' }, 409);
  if (Date.parse(s.starts_at) <= now.getTime()) return json({ error: 'That session has already started.' }, 409);

  const { data: claimed, error: claimErr } = await admin.from('session_reminders')
    .update({ status: 'pending', error: null, claimed_at: now.toISOString(), attempts: (row.attempts ?? 0) + 1 })
    .eq('id', id).select('*').single();
  if (claimErr || !claimed) return json({ error: 'Could not claim that reminder.' }, 500);
  const { outcomes } = await deliver(admin, [claimed as Reminder], now);
  const out = outcomes.get(id)!;
  return json({ id, status: out.status, error: out.error });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const admin = serviceClient();
  if (!admin) return json({ error: 'Function is not configured.' }, 500);

  let body: Record<string, unknown> = {};
  try {
    const raw = await req.text();
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return json({ error: 'Expected a JSON body.' }, 400);
  }

  if (isScheduler(req)) {
    try {
      return json(await run(admin, typeof body.source === 'string' ? body.source.slice(0, 40) : 'scheduler'));
    } catch (e) {
      console.error('[send-reminders]', e);
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  }

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'Missing bearer token.' }, 401);
  if (viewAsClaim(token)) return json({ error: VIEW_AS_REFUSAL }, 403);
  const { data: caller, error: callerErr } = await admin.auth.getUser(token);
  if (callerErr || !caller?.user) return json({ error: 'Invalid or expired session.' }, 401);
  const { data: me } = await admin.from('profiles').select('id, display_name, username, role, active').eq('id', caller.user.id).maybeSingle();
  if (!me || me.active === false) return json({ error: 'This account cannot send reminders.' }, 403);

  if (body.action === 'test') return testSend(admin, me as Person);
  if (me.role !== 'admin') return json({ error: 'Admins only.' }, 403);
  if (body.action === 'resend') return resend(admin, body.reminder_id);
  if (body.action === 'run') {
    try {
      return json(await run(admin, 'admin'));
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  }
  return json({ error: 'Unknown action.' }, 400);
});
