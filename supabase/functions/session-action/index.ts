// session-action — what a signed link in an email does.
//
// The link opens the portal (#action=<token>), which posts the token here
// twice: once without `confirm` to say what the link is for, and again with
// confirm: true when the person presses the button. Nothing happens on the
// first call, so a mail scanner that follows every link changes nothing.
//
//   complete  a tutor's "Mark completed": the session (every tutee of a
//             group still scheduled), once it has started
//   verify    "Confirm this address": the pending contact email becomes the
//             one reminders use
//   confirm   a tutor confirming a session (every row of a group)
//   reschedule  a tutor who cannot make it: the occurrence becomes
//             'needs_reschedule' and the coordinator is told (by the
//             sessions webhook → send-session-invite)
//   req_accept / req_decline    a tutor answering a booking request (018)
//   prop_accept / prop_decline  the booker answering the tutor's new time
//             All four carry the session's awaiting_since, so once anyone
//             has answered, the other links say so and do nothing.
//   dropin_claim / dropin_pass  a tutor taking or passing on a guest's
//             drop-in request (019); the first claim wins
//
// No sign-in: the token is the authority, and it is narrow and short-lived.
//
// Deploy:  supabase functions deploy session-action --no-verify-jwt
// Secrets: REMINDER_SIGNING_SECRET (same value as send-reminders), ALLOWED_ORIGIN

import { cors, json } from '../_shared/admin.ts';
import { fmtDay, fmtTime, serviceClient, verifyToken } from '../_shared/reminders.ts';
import { claimStep, lengthText, loadBooking, whenText } from '../_shared/guest.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const admin = serviceClient();
  if (!admin) return json({ error: 'Function is not configured.' }, 500);

  let body: { token?: unknown; confirm?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Expected a JSON body.' }, 400);
  }
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const confirm = body.confirm === true;
  const p = token ? await verifyToken(token) : null;
  if (p === 'expired') return json({ error: 'This link has expired.' }, 410);
  if (!p) return json({ error: 'This link is not valid.' }, 400);

  if (p.a === 'complete') {
    const { data: s } = await admin.from('sessions').select('id, tutor_id, tutee_id, starts_at, status, group_id').eq('id', p.s).maybeSingle();
    if (!s || s.tutor_id !== p.r) return json({ error: 'That session is no longer on the calendar.' }, 404);
    const { data: tutor } = await admin.from('profiles').select('active').eq('id', p.r).maybeSingle();
    if (!tutor || tutor.active === false) return json({ error: 'This account is deactivated.' }, 403);

    const { data: rows } = s.group_id
      ? await admin.from('sessions').select('id, tutee_id, status').eq('group_id', s.group_id)
      : { data: [{ id: s.id, tutee_id: s.tutee_id, status: s.status }] };
    const members = (rows ?? []) as { id: string; tutee_id: string; status: string }[];
    const { data: names } = await admin.from('profiles').select('id, display_name, username').in('id', members.map((m) => m.tutee_id));
    const nameOf = (id: string) => { const n = (names ?? []).find((x) => x.id === id); return (n && (n.display_name || n.username)) || 'a tutee'; };
    const open = members.filter((m) => m.status === 'scheduled');
    const what = (members.length > 1 ? 'Group session with ' + members.map((m) => nameOf(m.tutee_id)).join(', ') : 'Session with ' + nameOf(s.tutee_id)) +
      ', ' + fmtDay(s.starts_at) + ' at ' + fmtTime(s.starts_at);
    const started = Date.parse(s.starts_at) <= Date.now();
    const state = !open.length ? 'done' : started ? 'ready' : 'early';

    if (!confirm) {
      const message = state === 'done' ? 'Already marked \u2014 nothing left to do.'
        : state === 'early' ? 'This works once the session has started, at ' + fmtTime(s.starts_at) + '. Open the link again then.' : undefined;
      return json({ kind: 'complete', what, state, label: 'Mark completed', message });
    }
    if (state === 'done') return json({ kind: 'complete', what, state, message: 'Already marked — nothing left to do.' });
    if (state === 'early') return json({ error: 'This session has not started yet. The link works from ' + fmtTime(s.starts_at) + '.' }, 409);
    const { error } = await admin.from('sessions').update({ status: 'completed' }).in('id', open.map((m) => m.id)).eq('status', 'scheduled');
    if (error) return json({ error: 'Could not mark it completed: ' + error.message }, 500);
    return json({ kind: 'complete', what, state: 'done', message: open.length > 1 ? 'Marked completed for all ' + open.length + ' tutees.' : 'Marked completed.' });
  }

  if (p.a === 'confirm' || p.a === 'reschedule') {
    const { data: s } = await admin.from('sessions').select('id, tutor_id, tutee_id, starts_at, status, group_id, confirmed_at, confirmation_token').eq('id', p.s).maybeSingle();
    if (!s || s.tutor_id !== p.r) return json({ error: 'That session is no longer on the calendar.' }, 404);
    const { data: tutor } = await admin.from('profiles').select('active').eq('id', p.r).maybeSingle();
    if (!tutor || tutor.active === false) return json({ error: 'This account is deactivated.' }, 403);
    if (s.confirmation_token !== p.n) {
      return json({ error: 'This link is out of date: the session has changed since it was sent. Use the newest email, or the portal.' }, 409);
    }
    const { data: rows } = s.group_id
      ? await admin.from('sessions').select('id, tutee_id, status, confirmed_at').eq('group_id', s.group_id)
      : { data: [{ id: s.id, tutee_id: s.tutee_id, status: s.status, confirmed_at: s.confirmed_at }] };
    const members = (rows ?? []) as { id: string; tutee_id: string; status: string; confirmed_at: string | null }[];
    const { data: names } = await admin.from('profiles').select('id, display_name, username, record_only').in('id', members.map((m) => m.tutee_id));
    const nameOf = (id: string) => { const n = (names ?? []).find((x) => x.id === id); return (n && (n.display_name || n.username)) || 'a tutee'; };
    const what = (members.length > 1 ? 'Group session with ' + members.map((m) => nameOf(m.tutee_id)).join(', ') : 'Session with ' + nameOf(s.tutee_id)) +
      ', ' + fmtDay(s.starts_at) + ' at ' + fmtTime(s.starts_at);
    const open = members.filter((m) => m.status === 'scheduled');
    const confirmed = members.some((m) => m.confirmed_at);
    const kind = p.a;

    if (kind === 'confirm') {
      if (confirmed) return json({ kind, what, state: 'done', message: 'Already confirmed — thank you.' });
      if (!open.length) return json({ error: 'This session is no longer scheduled, so there is nothing to confirm.' }, 409);
      if (!confirm) return json({ kind, what, state: 'ready', label: 'Confirm session' });
      const { error } = await admin.from('sessions').update({ confirmed_at: new Date().toISOString(), confirmed_by: p.r })
        .in('id', open.map((m) => m.id)).eq('status', 'scheduled').is('confirmed_at', null);
      if (error) return json({ error: 'Could not confirm it: ' + error.message }, 500);
      // A record-only tutee gets no note, so none is promised.
      const told = open.filter((m) => !(names ?? []).find((x) => x.id === m.tutee_id)?.record_only).length;
      return json({ kind, what, state: 'done', message: told ? 'Confirmed. Your ' + (told > 1 ? 'tutees get' : 'tutee gets') + ' a note that you will be there.' : 'Confirmed. Thank you.' });
    }

    if (members.some((m) => m.status === 'needs_reschedule')) {
      return json({ kind, what, state: 'done', message: 'Already marked — the coordinator has been told and will be in touch.' });
    }
    if (!open.length) return json({ error: 'This session is no longer scheduled.' }, 409);
    if (!confirm) {
      return json({ kind, what, state: 'ready', label: 'I need to reschedule',
        message: confirmed ? 'You confirmed this session earlier. Rescheduling withdraws that and tells the coordinator.' : undefined });
    }
    const { error } = await admin.from('sessions').update({ status: 'needs_reschedule', confirmed_at: null, confirmed_by: null })
      .in('id', open.map((m) => m.id)).eq('status', 'scheduled');
    if (error) return json({ error: 'Could not mark it: ' + error.message }, 500);
    return json({ kind, what, state: 'done', message: 'Marked as needing a new time. The coordinator has been told and will be in touch.' });
  }

  if (p.a === 'dropin_claim' || p.a === 'dropin_pass') {
    const b = await loadBooking(admin, { id: p.b });
    if (!b) return json({ error: 'That request no longer exists.' }, 404);
    const { data: actor } = await admin.from('profiles').select('active, role').eq('id', p.r).maybeSingle();
    if (!actor || actor.active === false || actor.role !== 'tutor') return json({ error: 'This account is deactivated.' }, 403);
    const kind = p.a;
    const what = 'Drop-in: ' + b.subject + ', ' + whenText(b) + ' (' + lengthText(b.slots) + ')' + (b.student_name ? ' for ' + b.student_name : '');
    if (b.tutor_id === p.r && b.status !== 'requested') {
      return json({ kind, what, state: 'done', message: b.status === 'matched' ? 'It’s yours: the family has the payment link.' : 'It’s yours.' });
    }
    if (b.status !== 'requested') {
      return json({ kind, what, state: 'done', message: ['cancelled', 'expired'].includes(b.status) ? 'This request was ' + b.status + '.' : 'Already claimed.' });
    }
    if (Date.parse(b.starts_at) <= Date.now()) return json({ kind, what, state: 'done', message: 'That time has passed.' });
    if (!confirm) {
      return json({ kind, what, state: 'ready', label: kind === 'dropin_claim' ? 'Claim' : 'Pass',
        message: kind === 'dropin_claim' ? 'The family is sent a payment link; it goes on your calendar once they pay.' : 'You won’t be asked about this one again.' });
    }
    try {
      const out = await claimStep(admin, b.id, p.r, kind === 'dropin_claim' ? 'claim' : 'pass');
      return json({ kind, what, state: 'done', message: out.message });
    } catch (e) {
      return json({ error: 'Could not save it: ' + (e instanceof Error ? e.message : String(e)) }, 500);
    }
  }

  if (p.a === 'req_accept' || p.a === 'req_decline' || p.a === 'prop_accept' || p.a === 'prop_decline') {
    const { data: s } = await admin.from('sessions')
      .select('id, tutor_id, tutee_id, starts_at, ends_at, status, requested_by, awaiting_since, proposed_starts_at, proposed_ends_at')
      .eq('id', p.s).maybeSingle();
    if (!s) return json({ error: 'That request is no longer on the calendar.' }, 404);
    const forTutor = p.a === 'req_accept' || p.a === 'req_decline';
    if (forTutor ? s.tutor_id !== p.r : !(s.requested_by === p.r || s.tutee_id === p.r)) {
      return json({ error: 'This link is not valid.' }, 400);
    }
    const { data: actor } = await admin.from('profiles').select('active').eq('id', p.r).maybeSingle();
    if (!actor || actor.active === false) return json({ error: 'This account is deactivated.' }, 403);
    const { data: names } = await admin.from('profiles').select('id, display_name, username').in('id', [s.tutor_id, s.tutee_id]);
    const nameOf = (id: string) => { const n = (names ?? []).find((x) => x.id === id); return (n && (n.display_name || n.username)) || 'someone'; };
    const showAt = p.a.startsWith('prop') && s.proposed_starts_at ? s.proposed_starts_at : s.starts_at;
    const what = (forTutor ? 'Session request from ' + nameOf(s.tutee_id) : 'Session with ' + nameOf(s.tutor_id)) +
      ', ' + fmtDay(showAt) + ' at ' + fmtTime(showAt);
    const kind = p.a;
    const want = forTutor ? 'requested' : 'change_requested';
    const outcome: Record<string, string> = {
      scheduled: 'It is booked: everyone has a calendar invite.',
      cancelled: 'It was cancelled.',
      requested: 'It is back with the tutor.',
      change_requested: 'The tutor has proposed a different time.',
    };
    if (s.status !== want || !s.awaiting_since || Date.parse(s.awaiting_since) !== Date.parse(p.n)) {
      return json({ kind, what, state: 'done', message: 'Already answered. ' + (outcome[s.status] ?? '') });
    }
    const startAt = kind === 'prop_accept' ? s.proposed_starts_at : s.starts_at;
    if ((kind === 'req_accept' || kind === 'prop_accept') && startAt && Date.parse(startAt) <= Date.now()) {
      return json({ error: 'That time has already passed.' }, 409);
    }
    const label = { req_accept: 'Accept request', req_decline: 'Decline request', prop_accept: 'Accept new time', prop_decline: 'Decline new time' }[kind];
    if (!confirm) {
      const message = kind === 'prop_decline' ? 'Your original request goes back to ' + nameOf(s.tutor_id) + '.' : undefined;
      return json({ kind, what, state: 'ready', label, message });
    }
    const patch = kind === 'req_accept' || kind === 'prop_accept' ? { status: 'scheduled' }
      : kind === 'req_decline' ? { status: 'cancelled', change_note: null } : { status: 'requested', change_note: null };
    const { data: done, error } = await admin.from('sessions').update(patch).eq('id', s.id).eq('status', want)
      .eq('awaiting_since', s.awaiting_since).select('id');
    if (error) {
      const clash = /sessions_no_overlap|23P01/.test(error.message + ((error as { code?: string }).code ?? ''));
      return json({ error: clash ? 'That time now clashes with another session. Open the portal to pick another.' : 'Could not save it: ' + error.message }, clash ? 409 : 500);
    }
    if (!done?.length) return json({ kind, what, state: 'done', message: 'Already answered.' });
    const message = {
      req_accept: 'Accepted. Calendar invites are on their way.',
      req_decline: 'Declined. They have been told.',
      prop_accept: 'Booked for the new time. Calendar invites are on their way.',
      prop_decline: 'Declined. Your original request is back with ' + nameOf(s.tutor_id) + '.',
    }[kind];
    return json({ kind, what, state: 'done', message });
  }

  if (p.a === 'verify') {
    const { data: prefs } = await admin.from('notification_prefs').select('contact_email, contact_email_verified_at, pending_email').eq('profile_id', p.p).maybeSingle();
    const { data: who } = await admin.from('profiles').select('active').eq('id', p.p).maybeSingle();
    if (!prefs || !who || who.active === false) return json({ error: 'That account is not available.' }, 404);
    const what = 'Use ' + p.m + ' for session reminders';
    const already = prefs.contact_email === p.m && !!prefs.contact_email_verified_at;
    if (already) return json({ kind: 'verify', what, state: 'done', message: 'That address is already confirmed.' });
    if (prefs.pending_email !== p.m) return json({ error: 'This link is out of date: a different address was asked for since. Use the newest email.' }, 409);
    if (!confirm) return json({ kind: 'verify', what, state: 'ready', label: 'Confirm this address' });
    const { error } = await admin.from('notification_prefs').update({
      contact_email: p.m, contact_email_verified_at: new Date().toISOString(), pending_email: null, pending_email_sent_at: null,
    }).eq('profile_id', p.p).eq('pending_email', p.m);
    if (error) return json({ error: 'Could not confirm it: ' + error.message }, 500);
    return json({ kind: 'verify', what, state: 'done', message: 'Confirmed. Reminders will go to ' + p.m + '.' });
  }

  return json({ error: 'This link is not valid.' }, 400);
});
