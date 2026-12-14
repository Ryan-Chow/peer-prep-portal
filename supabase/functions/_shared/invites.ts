// Calendar invites (.ics by email), and the other session mail that hangs off
// a change to a session: the tutor's confirmation request, the "confirmed"
// note to tutees, and the coordinator's alerts.
//
// What send-session-invite, send-reminders and inbound-rsvp share.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import {
  actionLink, emailAdmins, esc, fmtDay, fmtShort, fmtTime, isLink, isSyntheticEmail, PORTAL_URL, relDay,
  sendEmail, signToken,
} from './reminders.ts';

export const ORGANIZER = (Deno.env.get('INVITE_ORGANIZER') ?? 'sessions@peerprepacademy.com').trim().toLowerCase();
const ORGANIZER_NAME = 'Peer Prep Academy';
const PRODID = '-//Peer Prep Academy//Session invites//EN';
// Resend accepts a few requests a second; this keeps a 26-week series under it.
export const SEND_GAP_MS = 550;

export interface SessionRow {
  id: string; tutor_id: string; tutee_id: string; starts_at: string; ends_at: string;
  location: string | null; meeting_link: string | null; notes?: string | null; status: string;
  group_id: string | null; ics_uid: string; confirmed_at: string | null; confirmation_token: string | null;
  // 019: a drop-in has no tutee; this is who it is for ("Drop-in · Maya").
  guest_label?: string | null;
  confirmed_notified_at?: string | null; created_at?: string;
}
export const SESSION_COLS = 'id, tutor_id, tutee_id, starts_at, ends_at, location, meeting_link, notes, status, group_id, ics_uid, confirmed_at, confirmation_token, confirmed_notified_at, created_at, guest_label';

// record_only (020): a tutee kept for scheduling and billing. Never mailed.
export interface Person { id: string; display_name: string | null; username: string | null; role: string; active: boolean; record_only?: boolean }
export interface Contact { profile_id: string; contact_email: string | null; contact_email_verified_at: string | null }
interface InviteRow {
  id: string; ics_uid: string; recipient_id: string; session_id: string | null; sequence: number;
  method: string | null; content_hash: string | null; status: string; attempts: number; sent_to: string | null;
}

export const groupUid = (groupId: string) => 'grp-' + groupId + '@peerprepacademy.com';
const groupIdOf = (uid: string) => (/^grp-([0-9a-f-]{36})@/i.exec(uid) ?? [])[1] ?? null;
export const nameOf = (p?: Person | null) => (p && (p.display_name || p.username)) || 'someone';
export const tuteeLabel = (r: { tutee_id: string | null; guest_label?: string | null }, people: Map<string, Person>) =>
  r.guest_label || nameOf(r.tutee_id ? people.get(r.tutee_id) : null);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomToken(bytes = 24): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---- RFC 5545 --------------------------------------------------------------

const icsStamp = (iso: string | number) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsText = (v: string) => v.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsParam = (v: string) => '"' + v.replace(/["\r\n]/g, '') + '"';

// Lines over 75 octets fold onto CRLF + space, never inside a character.
function fold(line: string): string {
  const out: string[] = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

export interface IcsEvent {
  method: 'REQUEST' | 'CANCEL';
  uid: string; sequence: number;
  start: string; end: string;
  summary: string; description: string; location: string; url?: string;
  attendee: { name: string; email: string };
}

// One attendee per copy: the recipient. A tutee's invite never carries the
// tutor's address or another tutee's, for the same reason notification_prefs
// is not a column on profiles.
export function buildIcs(e: IcsEvent): string {
  const lines = [
    'BEGIN:VCALENDAR', 'PRODID:' + PRODID, 'VERSION:2.0', 'CALSCALE:GREGORIAN', 'METHOD:' + e.method,
    'BEGIN:VEVENT',
    'UID:' + e.uid,
    'SEQUENCE:' + e.sequence,
    'DTSTAMP:' + icsStamp(Date.now()),
    'DTSTART:' + icsStamp(e.start),
    'DTEND:' + icsStamp(e.end),
    'SUMMARY:' + icsText(e.summary),
    'ORGANIZER;CN=' + icsParam(ORGANIZER_NAME) + ':mailto:' + ORGANIZER,
    'ATTENDEE;CN=' + icsParam(e.attendee.name) + ';ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=' +
      (e.method === 'REQUEST' ? 'TRUE' : 'FALSE') + ':mailto:' + e.attendee.email,
    'STATUS:' + (e.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'),
    'TRANSP:OPAQUE',
  ];
  if (e.location) lines.push('LOCATION:' + icsText(e.location));
  if (e.url) lines.push('URL:' + e.url);
  if (e.description) lines.push('DESCRIPTION:' + icsText(e.description));
  if (e.method === 'REQUEST') {
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsText(e.summary), 'TRIGGER:-PT15M', 'END:VALARM');
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

export function googleCalendarLink(e: { summary: string; start: string; end: string; description: string; location: string }): string {
  const q = [
    'action=TEMPLATE',
    'text=' + encodeURIComponent(e.summary),
    'dates=' + icsStamp(e.start) + '/' + icsStamp(e.end),
    'details=' + encodeURIComponent(e.description),
    'location=' + encodeURIComponent(e.location),
  ];
  return 'https://calendar.google.com/calendar/render?' + q.join('&');
}

export const b64 = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

// ---- the mail around them -------------------------------------------------

export const wrap = (inner: string) => '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1a1a1a;max-width:560px">' + inner + '</div>';
export const btn = (href: string, label: string, primary: boolean) =>
  '<a href="' + esc(href) + '" style="display:inline-block;margin:4px 8px 4px 0;padding:10px 16px;text-decoration:none;border-radius:4px;' +
  (primary ? 'background:#1b4a80;color:#fff' : 'border:1px solid #1b4a80;color:#1b4a80') + '">' + esc(label) + '</a>';
const table = (rows: [string, string, boolean?][]) =>
  '<table style="border-collapse:collapse;margin:8px 0 16px">' + rows.map(([k, v, link]) =>
    '<tr><td style="padding:4px 12px 4px 0;color:#666;vertical-align:top">' + esc(k) + '</td><td style="padding:4px 0;word-break:break-all">' +
    (link ? '<a href="' + esc(v) + '">' + esc(v) + '</a>' : esc(v)) + '</td></tr>').join('') + '</table>';

interface Occurrence {
  uid: string;
  rows: SessionRow[];          // every row the event stands for
  lead: SessionRow;            // the one whose times and link it carries
}

// aboutTutee: a parent's copy is about their child, not about them.
function eventFacts(occ: Occurrence, people: Map<string, Person>, forTutor: boolean, recipientId: string, aboutTutee?: string) {
  const s = occ.lead;
  const tutor = nameOf(people.get(s.tutor_id));
  const live = occ.rows.filter((r) => r.status !== 'cancelled');
  const tutees = forTutor ? (live.length ? live : occ.rows).map((r) => tuteeLabel(r, people)) : [nameOf(people.get(aboutTutee ?? recipientId))];
  const tuteeText = tutees.length > 1 ? tutees.join(', ') : tutees[0];
  const link = s.meeting_link && isLink(s.meeting_link) ? s.meeting_link : '';
  const where = link || (s.location ?? '').trim();
  const summary = 'Peer Prep ' + (tutees.length > 1 ? 'group session' : 'session') + ': ' + tuteeText + ' with ' + tutor;
  const description = [
    'Tutor: ' + tutor,
    (tutees.length > 1 ? 'Tutees: ' : 'Tutee: ') + tuteeText,
    link ? 'Join: ' + link : where ? 'Where: ' + where : '',
    '',
    'Reply to this email to reschedule.',
  ].filter((l, i, a) => l || (i > 0 && a[i - 1])).join('\n');
  return { tutor, tutees, tuteeText, link, where, summary, description };
}

// ---- deciding who should have what -----------------------------------------

interface Wanted { recipientId: string; forTutor: boolean; cancel: boolean; aboutTutee?: string }

// A booking request (018) gets no invite until the tutor accepts it.
export const NOT_YET = new Set(['requested', 'change_requested']);

// For one UID: which recipients should hold the event now, and whether it is
// live or cancelled. A row's UID is its tutee's event, their parents', and the
// tutor's too when the session is solo; a group's UID is the tutor's one event
// for the whole occurrence. Anyone holding the event who is no longer wanted
// gets a CANCEL (a reassigned tutor, a solo that became a group, an unlinked
// parent).
function wantedFor(occ: Occurrence | null, parentsOf: Map<string, string[]>): Wanted[] {
  if (!occ) return [];
  const isGroupEvent = !!groupIdOf(occ.uid);
  const cancelled = occ.rows.every((r) => r.status === 'cancelled' || NOT_YET.has(r.status));
  if (isGroupEvent) return [{ recipientId: occ.lead.tutor_id, forTutor: true, cancel: cancelled }];
  const r = occ.lead;
  // A drop-in (019) has no tutee in the pipeline: the guest's mail comes from
  // stripe-webhook, and only the tutor gets an invite here.
  const out: Wanted[] = r.tutee_id ? [{ recipientId: r.tutee_id, forTutor: false, cancel: cancelled }] : [];
  for (const pid of parentsOf.get(r.tutee_id) ?? []) out.push({ recipientId: pid, forTutor: false, cancel: cancelled, aboutTutee: r.tutee_id });
  if (!r.group_id) out.push({ recipientId: r.tutor_id, forTutor: true, cancel: cancelled });
  return out;
}

// tutee id -> their parents' ids.
export async function parentsOfTutees(admin: SupabaseClient, tuteeIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const ids = [...new Set(tuteeIds.filter(Boolean))];
  if (!ids.length) return out;
  const { data, error } = await admin.from('parent_tutees').select('parent_id, tutee_id').in('tutee_id', ids);
  // A project without 017 has no parents to tell.
  if (error) return out;
  for (const r of (data ?? []) as { parent_id: string; tutee_id: string }[]) out.set(r.tutee_id, [...(out.get(r.tutee_id) ?? []), r.parent_id]);
  return out;
}

export interface ReconcileResult { sent: number; failed: number; skipped: number; unchanged: number }

// Brings every recipient of these UIDs up to date. Idempotent: a recipient
// whose last invite matches what they would be sent now gets nothing, unless
// `force` (the admin's Resend invite). The fingerprint includes the address,
// so a contact email added later is enough to send the invite that was
// skipped for lack of one.
export async function reconcile(admin: SupabaseClient, uids: Iterable<string>, force = false): Promise<ReconcileResult> {
  const tally: ReconcileResult = { sent: 0, failed: 0, skipped: 0, unchanged: 0 };
  const list = [...new Set([...uids].filter(Boolean))];
  if (!list.length) return tally;

  const rowUids = list.filter((u) => !groupIdOf(u));
  const groupIds = list.map(groupIdOf).filter(Boolean) as string[];
  const [byUid, byGroup, existing] = await Promise.all([
    rowUids.length ? admin.from('sessions').select(SESSION_COLS).in('ics_uid', rowUids) : { data: [], error: null },
    groupIds.length ? admin.from('sessions').select(SESSION_COLS).in('group_id', groupIds) : { data: [], error: null },
    admin.from('session_invites').select('*').in('ics_uid', list),
  ]);
  if (byUid.error) throw new Error('reading sessions: ' + byUid.error.message);
  if (byGroup.error) throw new Error('reading groups: ' + byGroup.error.message);
  if (existing.error) throw new Error('reading invites: ' + existing.error.message);

  const occs = new Map<string, Occurrence | null>();
  for (const uid of list) {
    const gid = groupIdOf(uid);
    const rows = (gid ? (byGroup.data ?? []).filter((r: SessionRow) => r.group_id === gid) : (byUid.data ?? []).filter((r: SessionRow) => r.ics_uid === uid)) as SessionRow[];
    rows.sort((a, b) => a.id.localeCompare(b.id));
    const lead = rows.find((r) => r.status !== 'cancelled') ?? rows[0];
    occs.set(uid, lead ? { uid, rows, lead } : null);
  }
  const invites = (existing.data ?? []) as InviteRow[];

  const personIds = new Set<string>(invites.map((i) => i.recipient_id));
  for (const o of occs.values()) for (const r of o?.rows ?? []) { personIds.add(r.tutor_id); if (r.tutee_id) personIds.add(r.tutee_id); }
  const parentsOf = await parentsOfTutees(admin, [...occs.values()].flatMap((o) => (o?.rows ?? []).map((r) => r.tutee_id)));
  for (const list of parentsOf.values()) list.forEach((id) => personIds.add(id));
  const ids = [...personIds];
  const [{ data: pRows }, { data: cRows }] = await Promise.all([
    admin.from('profiles').select('id, display_name, username, role, active, record_only').in('id', ids),
    admin.from('notification_prefs').select('profile_id, contact_email, contact_email_verified_at').in('profile_id', ids),
  ]);
  const people = new Map(((pRows ?? []) as Person[]).map((p) => [p.id, p]));
  const contacts = new Map(((cRows ?? []) as Contact[]).map((c) => [c.profile_id, c]));

  let first = true;
  for (const uid of list) {
    const occ = occs.get(uid) ?? null;
    const wanted = wantedFor(occ, parentsOf);
    const held = invites.filter((i) => i.ics_uid === uid);
    const jobs: { recipientId: string; forTutor: boolean; method: 'REQUEST' | 'CANCEL'; aboutTutee?: string }[] = [];
    for (const w of wanted) {
      const had = held.find((i) => i.recipient_id === w.recipientId);
      if (w.cancel) { if (had && had.method === 'REQUEST' && had.status === 'sent') jobs.push({ ...w, method: 'CANCEL' }); }
      else jobs.push({ ...w, method: 'REQUEST' });
    }
    for (const h of held) {
      if (wanted.some((w) => w.recipientId === h.recipient_id)) continue;
      const role = people.get(h.recipient_id)?.role;
      if (h.method === 'REQUEST' && h.status === 'sent') {
        jobs.push({ recipientId: h.recipient_id, forTutor: role === 'tutor', method: 'CANCEL', aboutTutee: role === 'parent' ? occ?.lead.tutee_id : undefined });
      }
    }

    for (const job of jobs) {
      // Nobody to invite, so no row either: a skipped one would read as a
      // problem on the Reliability tab. The tutor and any parents are still
      // in the list.
      if (people.get(job.recipientId)?.record_only) continue;
      const had = held.find((i) => i.recipient_id === job.recipientId) ?? null;
      const who = people.get(job.recipientId);
      const c = contacts.get(job.recipientId);
      const email = (c?.contact_email ?? '').trim().toLowerCase();
      // A cancellation for a session already deleted still goes, from what
      // the invite row remembers.
      const facts = occ ? eventFacts(occ, people, job.forTutor, job.recipientId, job.aboutTutee) : null;
      const start = occ?.lead.starts_at ?? '';
      const end = occ?.lead.ends_at ?? '';
      const hash = await sha256(JSON.stringify([job.method, start, end, facts?.summary ?? '', facts?.where ?? '', email]));
      if (!force && had && had.content_hash === hash && (had.status === 'sent' || had.status === 'skipped')) { tally.unchanged++; continue; }

      let status: 'sent' | 'failed' | 'skipped' = 'skipped', error: string | null = null, providerId: string | null = null;
      const sequence = had ? had.sequence + (had.status === 'sent' ? 1 : 0) : 0;
      if (!who || !who.active) error = 'Recipient deactivated';
      else if (!email) error = 'No contact email';
      else if (!c?.contact_email_verified_at) error = 'Contact email not verified';
      else if (isSyntheticEmail(email)) error = 'No contact email';
      else if (!occ || !facts) {
        if (job.method !== 'CANCEL') error = 'Session deleted';
      }
      if (!error && (occ && facts || job.method === 'CANCEL')) {
        if (!first) await sleep(SEND_GAP_MS);
        first = false;
        const res = await sendInvite(admin, job.method, uid, sequence, occ, facts, who!, email, job.forTutor, !!had && had.status === 'sent', !!job.aboutTutee);
        status = res.ok ? 'sent' : res.skipped ? 'skipped' : 'failed';
        error = res.ok ? null : res.error ?? 'Send failed';
        providerId = res.id ?? null;
      }
      tally[status]++;
      const row = {
        ics_uid: uid, recipient_id: job.recipientId, session_id: occ?.lead.id ?? had?.session_id ?? null,
        sequence, method: job.method, content_hash: status === 'failed' ? (had?.content_hash ?? null) : hash,
        status, error, attempts: status === 'failed' ? (had?.attempts ?? 0) + 1 : 0,
        sent_at: status === 'sent' ? new Date().toISOString() : undefined,
        sent_to: email || null, provider_id: providerId,
      };
      const { error: wErr } = await admin.from('session_invites').upsert(row, { onConflict: 'ics_uid,recipient_id' });
      if (wErr) console.error('[invites] could not record', uid, job.recipientId, wErr.message);
      if (status === 'sent' && occ) {
        await admin.from('sessions').update({ invite_sent_at: new Date().toISOString() }).in('id', occ.rows.map((r) => r.id));
      }
    }
  }
  return tally;
}

// The tutor's copy carries the signed Confirm link too, so the invite alone
// is enough to confirm, whatever the calendar app does with the RSVP.
async function confirmLinks(admin: SupabaseClient, occ: Occurrence): Promise<{ confirm?: string; reschedule?: string }> {
  if (occ.rows.some((r) => r.confirmed_at) || occ.lead.status !== 'scheduled') return {};
  const nonce = await ensureNonce(admin, occ.rows);
  if (!nonce) return {};
  const e = Math.floor(Date.parse(occ.lead.starts_at) / 1000);
  const [c, r] = await Promise.all([
    signToken({ a: 'confirm', s: occ.lead.id, r: occ.lead.tutor_id, n: nonce, e }),
    signToken({ a: 'reschedule', s: occ.lead.id, r: occ.lead.tutor_id, n: nonce, e }),
  ]);
  return { confirm: c ? actionLink(c) : undefined, reschedule: r ? actionLink(r) : undefined };
}

// Every row of an occurrence shares one nonce, so a link built from any of
// them works for the whole group.
export async function ensureNonce(admin: SupabaseClient, rows: SessionRow[]): Promise<string | null> {
  const have = rows.find((r) => r.confirmation_token)?.confirmation_token;
  if (have) {
    const missing = rows.filter((r) => r.confirmation_token !== have).map((r) => r.id);
    if (missing.length) await admin.from('sessions').update({ confirmation_token: have }).in('id', missing);
    return have;
  }
  const nonce = randomToken(16);
  const { error } = await admin.from('sessions').update({ confirmation_token: nonce }).in('id', rows.map((r) => r.id)).is('confirmation_token', null);
  if (error) { console.error('[invites] nonce', error.message); return null; }
  const { data } = await admin.from('sessions').select('confirmation_token').eq('id', rows[0].id).maybeSingle();
  rows.forEach((r) => { r.confirmation_token = data?.confirmation_token ?? nonce; });
  return data?.confirmation_token ?? nonce;
}

async function sendInvite(
  admin: SupabaseClient, method: 'REQUEST' | 'CANCEL', uid: string, sequence: number,
  occ: Occurrence | null, facts: ReturnType<typeof eventFacts> | null, who: Person, email: string, forTutor: boolean, update: boolean,
  forParent = false,
) {
  const name = nameOf(who);
  if (!occ || !facts) {
    // Deleted: all that is left is the UID. A CANCEL needs only that and a
    // sequence above the last one.
    const now = new Date().toISOString();
    const ics = buildIcs({ method: 'CANCEL', uid, sequence, start: now, end: now, summary: 'Peer Prep session (cancelled)', description: '', location: '', attendee: { name, email } });
    return sendEmail(email, 'Cancelled: Peer Prep session',
      wrap('<p>Hi ' + esc(name) + ',</p><p>A Peer Prep session on your calendar was removed. Your calendar app will take it off when you open this email.</p>'),
      'Hi ' + name + ',\n\nA Peer Prep session on your calendar was removed.', {
        replyTo: ORGANIZER,
        attachments: [{ filename: 'cancel.ics', content: b64(ics), content_type: 'text/calendar; charset=UTF-8; method=CANCEL' }],
      });
  }
  const s = occ.lead;
  const when = fmtShort(s.starts_at);
  const subjectWho = forTutor ? facts.tuteeText : facts.tutees[0];
  const subject = (method === 'CANCEL' ? 'Cancelled: ' : update ? 'Updated: ' : '') +
    'Peer Prep session: ' + subjectWho + ' with ' + facts.tutor + ' \u2014 ' + when;
  const ics = buildIcs({
    method, uid, sequence, start: s.starts_at, end: s.ends_at,
    summary: facts.summary, description: facts.description, location: facts.where, url: facts.link || undefined,
    attendee: { name, email },
  });
  const gcal = googleCalendarLink({ summary: facts.summary, start: s.starts_at, end: s.ends_at, description: facts.description, location: facts.where });
  const links = forTutor && method === 'REQUEST' ? await confirmLinks(admin, occ) : {};

  const minutes = Math.round((Date.parse(s.ends_at) - Date.parse(s.starts_at)) / 60000);
  const rows: [string, string, boolean?][] = [
    ['Tutor', facts.tutor],
    [facts.tutees.length > 1 ? 'Tutees' : 'Tutee', facts.tuteeText],
    ['When', fmtDay(s.starts_at) + ', ' + fmtTime(s.starts_at) + ' (' + minutes + ' min)'],
  ];
  if (facts.link) rows.push(['Join', facts.link, true]);
  else if (facts.where) rows.push(['Where', facts.where]);

  const kid = facts.tutees[0];
  const intro = method === 'CANCEL' ? (forParent ? kid + '\u2019s session has been cancelled. ' : 'This session has been cancelled. ') + 'Your calendar app will remove it.'
    : update ? (forParent ? kid + '\u2019s session has changed.' : 'This session has changed.') + ' The invite below replaces the earlier one.'
    : forParent ? kid + ' has a Peer Prep session with ' + facts.tutor + '. Add it to your calendar with the invite below.'
    : 'You have a Peer Prep session. Add it to your calendar with the invite below.';
  const buttons = method === 'CANCEL' ? '' : [
    facts.link ? btn(facts.link, 'Join', true) : '',
    btn(gcal, 'Add to Google Calendar', !facts.link),
    links.confirm ? btn(links.confirm, 'Confirm', false) : '',
    links.reschedule ? btn(links.reschedule, 'Need to reschedule', false) : '',
  ].join('');
  const html = wrap(
    '<p>Hi ' + esc(name) + ',</p><p>' + esc(intro) + '</p>' + table(rows) +
    (buttons ? '<p>' + buttons + '</p>' : '') +
    (links.confirm ? '<p style="font-size:13px;color:#444">Accepting the invite in your calendar also confirms it. The Confirm button always works.</p>' : '') +
    '<p style="font-size:13px;color:#444">Reply to this email to reschedule.</p>' +
    '<p style="font-size:12px;color:#666">' + esc(PORTAL_URL) + '</p>');
  const text = ['Hi ' + name + ',', '', intro, '']
    .concat(rows.map(([k, v]) => k + ': ' + v))
    .concat(method === 'CANCEL' ? [] : ['', 'Add to Google Calendar: ' + gcal])
    .concat(links.confirm ? ['Confirm: ' + links.confirm] : [])
    .concat(links.reschedule ? ['Need to reschedule: ' + links.reschedule] : [])
    .concat(['', 'Reply to this email to reschedule.']).join('\n');

  return sendEmail(email, subject, html, text, {
    replyTo: ORGANIZER,
    attachments: [{ filename: method === 'CANCEL' ? 'cancel.ics' : 'invite.ics', content: b64(ics), content_type: 'text/calendar; charset=UTF-8; method=' + method }],
  });
}

// ---- the UIDs a change touches ---------------------------------------------

export interface ChangedRow {
  id: string; deleted?: boolean; ics_uid?: string; old_tutor_id?: string; old_group_id?: string | null;
  tutee_id?: string; confirmed?: boolean; reschedule?: boolean;
  status?: string; old_status?: string; by?: string | null;
}

export async function uidsFor(admin: SupabaseClient, changed: ChangedRow[]): Promise<{ uids: Set<string>; rows: SessionRow[] }> {
  const uids = new Set<string>();
  const live = changed.filter((c) => !c.deleted).map((c) => c.id);
  const { data, error } = live.length ? await admin.from('sessions').select(SESSION_COLS).in('id', live) : { data: [], error: null };
  if (error) throw new Error('reading sessions: ' + error.message);
  const rows = (data ?? []) as SessionRow[];
  for (const r of rows) { uids.add(r.ics_uid); if (r.group_id) uids.add(groupUid(r.group_id)); }
  for (const c of changed) {
    if (c.deleted && c.ics_uid) uids.add(c.ics_uid);
    if (c.old_group_id) uids.add(groupUid(c.old_group_id));
  }
  return { uids, rows };
}

// ---- after a confirmation ------------------------------------------------

// "Confirmed: Ms Smith will see you tomorrow at 4:00 PM." to each tutee of the
// occurrence still coming, once per confirmation.
export async function sendConfirmedNotices(admin: SupabaseClient, rowIds: string[]): Promise<number> {
  if (!rowIds.length) return 0;
  const { data: seed } = await admin.from('sessions').select(SESSION_COLS).in('id', rowIds);
  const groupIds = [...new Set((seed ?? []).map((r: SessionRow) => r.group_id).filter(Boolean))] as string[];
  const { data: more } = groupIds.length ? await admin.from('sessions').select(SESSION_COLS).in('group_id', groupIds) : { data: [] };
  const all = new Map<string, SessionRow>();
  for (const r of [...(seed ?? []), ...(more ?? [])] as SessionRow[]) all.set(r.id, r);
  const due = [...all.values()].filter((r) => r.confirmed_at && !r.confirmed_notified_at && r.status === 'scheduled' && Date.parse(r.starts_at) > Date.now());
  if (!due.length) return 0;

  const parentsOf = await parentsOfTutees(admin, due.map((r) => r.tutee_id));
  const ids = [...new Set(due.flatMap((r) => [r.tutor_id, r.tutee_id, ...(parentsOf.get(r.tutee_id) ?? [])]))].filter(Boolean);
  const [{ data: pRows }, { data: cRows }] = await Promise.all([
    admin.from('profiles').select('id, display_name, username, role, active, record_only').in('id', ids),
    admin.from('notification_prefs').select('profile_id, contact_email, contact_email_verified_at').in('profile_id', ids),
  ]);
  const people = new Map(((pRows ?? []) as Person[]).map((p) => [p.id, p]));
  const contacts = new Map(((cRows ?? []) as Contact[]).map((c) => [c.profile_id, c]));

  let sent = 0, first = true;
  for (const r of due) {
    // Claimed before sending, so two runs racing on one confirmation send once.
    const { data: claimed } = await admin.from('sessions').update({ confirmed_notified_at: new Date().toISOString() })
      .eq('id', r.id).is('confirmed_notified_at', null).select('id');
    if (!claimed?.length) continue;
    const tutor = nameOf(people.get(r.tutor_id));
    const kid = tuteeLabel(r, people);
    const link = r.meeting_link && isLink(r.meeting_link) ? r.meeting_link : '';
    // The tutee, then each parent, who hears it about their child.
    for (const rid of [r.tutee_id, ...(parentsOf.get(r.tutee_id) ?? [])].filter(Boolean)) {
      const who = people.get(rid), c = contacts.get(rid);
      const email = (c?.contact_email ?? '').trim().toLowerCase();
      if (!who?.active || who.record_only || !email || !c?.contact_email_verified_at || isSyntheticEmail(email)) continue;
      const line = rid === r.tutee_id
        ? 'Confirmed: ' + tutor + ' will see you ' + relDay(r.starts_at) + ' at ' + fmtTime(r.starts_at) + '.'
        : 'Confirmed: ' + tutor + ' will see ' + kid + ' ' + relDay(r.starts_at) + ' at ' + fmtTime(r.starts_at) + '.';
      if (!first) await sleep(SEND_GAP_MS);
      first = false;
      const res = await sendEmail(email, line,
        wrap('<p>Hi ' + esc(nameOf(who)) + ',</p><p>' + esc(line) + '</p>' +
          (link ? '<p>Join link: <a href="' + esc(link) + '">' + esc(link) + '</a></p><p>' + btn(link, 'Join', true) + '</p>'
            : r.location ? '<p>Where: ' + esc(r.location) + '</p>' : '') +
          '<p style="font-size:12px;color:#666">' + esc(PORTAL_URL) + '</p>'),
        'Hi ' + nameOf(who) + ',\n\n' + line + (link ? '\nJoin link: ' + link : r.location ? '\nWhere: ' + r.location : ''),
        { replyTo: ORGANIZER });
      if (res.ok) sent++;
      else console.error('[confirmed notice]', r.id, rid, res.error);
    }
  }
  return sent;
}

// The coordinator hears when a tutor asks to reschedule, once per occurrence.
export async function sendRescheduleAlerts(admin: SupabaseClient, rowIds: string[]): Promise<number> {
  if (!rowIds.length) return 0;
  const { data } = await admin.from('sessions').select(SESSION_COLS).in('id', rowIds);
  const rows = ((data ?? []) as SessionRow[]).filter((r) => r.status === 'needs_reschedule');
  const seen = new Set<string>();
  let n = 0;
  for (const r of rows) {
    const key = r.group_id ?? r.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const members = rows.filter((x) => (x.group_id ?? x.id) === key);
    const names = await profileNames(admin, [r.tutor_id, ...members.map((m) => m.tutee_id)]);
    n += await emailAdmins(admin, 'Reschedule needed: ' + names.get(r.tutor_id) + ' \u2014 ' + fmtShort(r.starts_at), [
      names.get(r.tutor_id) + ' cannot make their session with ' + members.map((m) => m.guest_label || names.get(m.tutee_id)).join(', ') + ' on ' +
        fmtDay(r.starts_at) + ' at ' + fmtTime(r.starts_at) + '.',
      'It is marked "Needs rescheduling" on the calendar. Moving it to a new time puts it back to scheduled and sends everyone an updated invite.',
    ], [[PORTAL_URL + '/#log=' + r.id, 'Open it in the portal']]);
  }
  return n;
}

export async function profileNames(admin: SupabaseClient, ids: string[]): Promise<Map<string, string>> {
  ids = ids.filter(Boolean);
  const { data } = await admin.from('profiles').select('id, display_name, username').in('id', [...new Set(ids)]);
  const m = new Map<string, string>();
  for (const p of (data ?? []) as Person[]) m.set(p.id, nameOf(p));
  for (const id of ids) if (!m.has(id)) m.set(id, 'a deleted account');
  return m;
}
