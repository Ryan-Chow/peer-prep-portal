// Mail for self-service booking (migration 018). send-session-invite calls
// this with the rows the sessions webhook posted.
//
//   new request            → tutor: Accept / Decline links, Propose in portal
//   proposal turned down   → tutor: the same three again
//   tutor proposes a time  → booker: Accept / Decline links
//   tutor declines         → booker, with the reason
//   booker withdraws       → tutor
//   expired (no answer)    → booker
//
// Accepting needs no mail of its own: the calendar invites go out as soon as
// the session is scheduled.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { actionLink, esc, fmtDay, fmtTime, isSyntheticEmail, PORTAL_URL, sendEmail, signToken } from './reminders.ts';
import { btn, ChangedRow, Contact, nameOf, ORGANIZER, Person, SEND_GAP_MS, sleep, wrap } from './invites.ts';

export const BOOKING_COLS = 'id, tutor_id, tutee_id, starts_at, ends_at, status, mode, location, notes, requested_by, awaiting_since, change_note, proposed_starts_at, proposed_ends_at, estimated_cents';

interface BookingRow {
  id: string; tutor_id: string; tutee_id: string; starts_at: string; ends_at: string; status: string; mode: string;
  location: string | null; notes: string | null; requested_by: string | null; awaiting_since: string | null;
  change_note: string | null; proposed_starts_at: string | null; proposed_ends_at: string | null; estimated_cents: number | null;
}

type Kind = 'new' | 'prop_declined' | 'proposal' | 'declined' | 'withdrawn' | 'expired';

const PENDING = new Set(['requested', 'change_requested']);
const LINK_LIFE_S = 72 * 3600;
const minutes = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60000);
const when = (s: string, e: string) => fmtDay(s) + ', ' + fmtTime(s) + '–' + fmtTime(e);
const where = (r: BookingRow) => r.mode === 'in_person' ? 'In person: ' + (r.location || 'place to be agreed') : 'Online (Zoom)';
export const requestLink = (id: string) => PORTAL_URL + '/#request=' + id;

function kindOf(op: string, c: ChangedRow, r: BookingRow, family: Set<string>): Kind | null {
  if (op === 'insert') return r.status === 'requested' ? 'new' : null;
  const was = c.old_status ?? '';
  if (r.status === 'change_requested') return 'proposal';
  if (r.status === 'requested' && was === 'change_requested') return 'prop_declined';
  if (r.status === 'cancelled' && PENDING.has(was)) {
    if (r.change_note === 'expired') return 'expired';
    return c.by && family.has(c.by) ? 'withdrawn' : 'declined';
  }
  return null;
}

async function token(a: 'req_accept' | 'req_decline' | 'prop_accept' | 'prop_decline', r: BookingRow, to: string): Promise<string | null> {
  const t = await signToken({ a, s: r.id, r: to, n: r.awaiting_since ?? '', e: Math.floor(Date.now() / 1000) + LINK_LIFE_S });
  return t ? actionLink(t) : null;
}

export async function sendBookingNotices(admin: SupabaseClient, op: string, changed: ChangedRow[]): Promise<number> {
  const ids = changed.filter((c) => !c.deleted && (op === 'insert' ? c.status === 'requested' : PENDING.has(c.old_status ?? '') || c.status === 'change_requested')).map((c) => c.id);
  if (!ids.length) return 0;
  const { data, error } = await admin.from('sessions').select(BOOKING_COLS).in('id', ids);
  if (error) {
    console.error('[booking] reading sessions', error.message);
    return 0;
  }
  const rows = (data ?? []) as BookingRow[];
  const tuteeIds = [...new Set(rows.map((r) => r.tutee_id))].filter(Boolean);
  const { data: links } = await admin.from('parent_tutees').select('parent_id, tutee_id').in('tutee_id', tuteeIds);
  const parentsOf = new Map<string, string[]>();
  for (const l of (links ?? []) as { parent_id: string; tutee_id: string }[]) parentsOf.set(l.tutee_id, [...(parentsOf.get(l.tutee_id) ?? []), l.parent_id]);
  const people = [...new Set(rows.flatMap((r) => [r.tutor_id, r.tutee_id, r.requested_by ?? r.tutee_id]))].filter(Boolean);
  const [{ data: pRows }, { data: cRows }] = await Promise.all([
    admin.from('profiles').select('id, display_name, username, role, active, record_only').in('id', people),
    admin.from('notification_prefs').select('profile_id, contact_email, contact_email_verified_at').in('profile_id', people),
  ]);
  const who = new Map(((pRows ?? []) as Person[]).map((p) => [p.id, p]));
  const contact = new Map(((cRows ?? []) as Contact[]).map((c) => [c.profile_id, c]));
  const emailOf = (id: string) => {
    const p = who.get(id), c = contact.get(id);
    const e = (c?.contact_email ?? '').trim().toLowerCase();
    return p?.active && !p.record_only && e && c?.contact_email_verified_at && !isSyntheticEmail(e) ? e : '';
  };

  let sent = 0, first = true;
  for (const c of changed) {
    const r = rows.find((x) => x.id === c.id);
    if (!r) continue;
    const family = new Set([r.tutee_id, ...(parentsOf.get(r.tutee_id) ?? [])]);
    const kind = kindOf(op, c, r, family);
    if (!kind) continue;
    const tutor = nameOf(who.get(r.tutor_id)), kid = nameOf(who.get(r.tutee_id));
    const booker = r.requested_by && who.get(r.requested_by) ? r.requested_by : r.tutee_id;
    const bookerIsKid = booker === r.tutee_id;
    const toTutor = kind === 'new' || kind === 'prop_declined' || kind === 'withdrawn';
    const to = toTutor ? r.tutor_id : booker;
    const email = emailOf(to);
    if (!email) {
      if (!who.get(to)?.record_only) console.warn('[booking] no verified email for', to, kind, r.id);
      continue;
    }
    const hi = '<p>Hi ' + esc(nameOf(who.get(to))) + ',</p>';
    const facts = [when(r.starts_at, r.ends_at) + ' (' + minutes(r.starts_at, r.ends_at) + ' min)', where(r)];
    const factHtml = '<p style="margin:12px 0;padding:10px 14px;background:#f4f6fa;border-radius:4px">' + facts.map(esc).join('<br>') + '</p>';
    let subject = '', body = '', text = '';
    const lines: string[] = [];

    if (kind === 'new' || kind === 'prop_declined') {
      const accept = await token('req_accept', r, to), decline = await token('req_decline', r, to);
      subject = (kind === 'new' ? 'Session request: ' : 'New time declined: ') + kid + ' — ' + fmtDay(r.starts_at) + ' ' + fmtTime(r.starts_at);
      const lead = kind === 'new'
        ? (bookerIsKid ? kid + ' asked' : nameOf(who.get(booker)) + ' asked, for ' + kid + ',') + ' for a session with you:'
        : kid + (bookerIsKid ? '' : '’s family') + ' can’t make the time you proposed, and is still asking for:';
      const note = kind === 'new' ? r.notes : r.change_note;
      body = hi + '<p>' + esc(lead) + '</p>' + factHtml + (note ? '<p>Note: “' + esc(note) + '”</p>' : '') +
        '<p>' + (accept ? btn(accept, 'Accept', true) : '') + (decline ? btn(decline, 'Decline', false) : '') + btn(requestLink(r.id), 'Propose another time', false) + '</p>' +
        '<p style="font-size:12px;color:#666">Requests nobody answers within 48 hours are cancelled automatically.</p>';
      lines.push(lead, ...facts, note ? 'Note: ' + note : '', accept ? 'Accept: ' + accept : '', decline ? 'Decline: ' + decline : '', 'Propose another time: ' + requestLink(r.id));
    } else if (kind === 'proposal') {
      const accept = await token('prop_accept', r, to), decline = await token('prop_decline', r, to);
      const ps = r.proposed_starts_at!, pe = r.proposed_ends_at!;
      subject = tutor + ' proposed a new time: ' + fmtDay(ps) + ' ' + fmtTime(ps);
      const lead = tutor + ' can’t do ' + fmtDay(r.starts_at) + ' at ' + fmtTime(r.starts_at) + (bookerIsKid ? '' : ' for ' + kid) + ', and proposed:';
      body = hi + '<p>' + esc(lead) + '</p>' +
        '<p style="margin:12px 0;padding:10px 14px;background:#f4f6fa;border-radius:4px">' + esc(when(ps, pe) + ' (' + minutes(ps, pe) + ' min)') + '<br>' + esc(where(r)) + '</p>' +
        (r.change_note ? '<p>' + esc(tutor) + ' says: “' + esc(r.change_note) + '”</p>' : '') +
        '<p>' + (accept ? btn(accept, 'Accept new time', true) : '') + (decline ? btn(decline, 'Decline', false) : '') + '</p>' +
        '<p style="font-size:12px;color:#666">Declining sends your original request back to ' + esc(tutor) + '.</p>';
      lines.push(lead, when(ps, pe), where(r), r.change_note ? tutor + ' says: ' + r.change_note : '', accept ? 'Accept new time: ' + accept : '', decline ? 'Decline: ' + decline : '');
    } else if (kind === 'declined') {
      subject = 'Request declined: ' + fmtDay(r.starts_at) + ' ' + fmtTime(r.starts_at);
      const lead = tutor + ' can’t take the session you asked for' + (bookerIsKid ? '' : ' for ' + kid) + ':';
      body = hi + '<p>' + esc(lead) + '</p>' + factHtml + (r.change_note ? '<p>' + esc(tutor) + ' says: “' + esc(r.change_note) + '”</p>' : '') +
        '<p>' + btn(PORTAL_URL + '/#book', 'Pick another time', true) + '</p>';
      lines.push(lead, ...facts, r.change_note ? tutor + ' says: ' + r.change_note : '', 'Pick another time: ' + PORTAL_URL + '/#book');
    } else if (kind === 'withdrawn') {
      subject = 'Request withdrawn: ' + kid + ' — ' + fmtDay(r.starts_at) + ' ' + fmtTime(r.starts_at);
      const lead = (bookerIsKid ? kid : nameOf(who.get(booker))) + ' withdrew the request for:';
      body = hi + '<p>' + esc(lead) + '</p>' + factHtml + '<p>Nothing to do; the time is free again.</p>';
      lines.push(lead, ...facts, 'Nothing to do; the time is free again.');
    } else {
      subject = 'Request expired: ' + fmtDay(r.starts_at) + ' ' + fmtTime(r.starts_at);
      const lead = 'Your request' + (bookerIsKid ? '' : ' for ' + kid) + ' with ' + tutor + ' wasn’t answered in time, so it has been cancelled:';
      body = hi + '<p>' + esc(lead) + '</p>' + factHtml + '<p>' + btn(PORTAL_URL + '/#book', 'Book another time', true) + '</p>';
      lines.push(lead, ...facts, 'Book another time: ' + PORTAL_URL + '/#book');
    }
    text = 'Hi ' + nameOf(who.get(to)) + ',\n\n' + lines.filter(Boolean).join('\n');
    if (!first) await sleep(SEND_GAP_MS);
    first = false;
    const res = await sendEmail(email, subject, wrap(body + '<p style="font-size:12px;color:#666">' + esc(PORTAL_URL) + '</p>'), text, { replyTo: ORGANIZER });
    if (res.ok) sent++;
    else console.error('[booking]', kind, r.id, res.error);
  }
  return sent;
}
