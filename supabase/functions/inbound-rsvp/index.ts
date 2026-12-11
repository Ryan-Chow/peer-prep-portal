// inbound-rsvp — Resend Inbound's webhook for the invite address
// (INVITE_ORGANIZER, sessions@peerprepacademy.com by default).
//
// A calendar app answering an invite mails back a text/calendar part with
// METHOD:REPLY, the event's UID and the attendee's PARTSTAT. This matches the
// UID to the invite it answers (session_invites), and the attendee's address
// to the person that invite went to, and records the reply in session_rsvps:
//
//   * a tutor's ACCEPTED confirms the session (confirmed_at), which sends the
//     tutees their "confirmed" note through the sessions webhook;
//   * a tutee's DECLINED, or a tutor's, emails the coordinator.
//
// Anything without a calendar part is a person replying to "Reply to this
// email to reschedule", and is forwarded to the coordinator.
//
// The webhook body carries only metadata, so the message itself is fetched
// from Resend and its raw MIME read for the calendar part.
//
// Deploy:  supabase functions deploy inbound-rsvp --no-verify-jwt
// Secrets: RESEND_API_KEY, RESEND_INBOUND_SECRET (the webhook's signing
//          secret, whsec_…), INVITE_ORGANIZER, ADMIN_ALERT_EMAIL (optional),
//          PORTAL_URL, REMINDER_TIMEZONE

import { json } from '../_shared/admin.ts';
import { adminEmails, emailAdmins, esc, fmtShort, isEmail, PORTAL_URL, sendEmail, serviceClient } from '../_shared/reminders.ts';
import { groupUid, ORGANIZER, profileNames, SESSION_COLS, SessionRow } from '../_shared/invites.ts';

// ---- Svix signature (what Resend signs webhooks with) ----------------------

const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

async function verifySvix(req: Request, raw: string): Promise<boolean> {
  const secret = Deno.env.get('RESEND_INBOUND_SECRET') ?? '';
  const id = req.headers.get('svix-id') ?? '';
  const ts = req.headers.get('svix-timestamp') ?? '';
  const sigs = req.headers.get('svix-signature') ?? '';
  if (!secret || !id || !ts || !sigs) return false;
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  let keyBytes: Uint8Array<ArrayBuffer>;
  try {
    keyBytes = unb64(secret.replace(/^whsec_/, ''));
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(id + '.' + ts + '.' + raw))));
  return sigs.split(' ').some((part) => {
    const [ver, sig] = part.split(',');
    if (ver !== 'v1' || !sig || sig.length !== mac.length) return false;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ mac.charCodeAt(i);
    return diff === 0;
  });
}

// ---- MIME: just enough to find a text/calendar part ------------------------

interface Part { type: string; params: Record<string, string>; body: string; encoding: string; disposition: string }

function splitHead(block: string): [string, string] {
  const at = block.search(/\r?\n\r?\n/);
  if (at < 0) return [block, ''];
  const m = /\r?\n\r?\n/.exec(block.slice(at))!;
  return [block.slice(0, at), block.slice(at + m[0].length)];
}

function headers(head: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return out;
}

function typeOf(value: string): { type: string; params: Record<string, string> } {
  const [t, ...rest] = value.split(';');
  const params: Record<string, string> = {};
  for (const p of rest) {
    const i = p.indexOf('=');
    if (i > 0) params[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim().replace(/^"|"$/g, '');
  }
  return { type: (t || 'text/plain').trim().toLowerCase(), params };
}

function parts(block: string, depth = 0): Part[] {
  const [head, body] = splitHead(block);
  const h = headers(head);
  const { type, params } = typeOf(h.get('content-type') ?? 'text/plain');
  if (type.startsWith('multipart/') && params.boundary && depth < 6) {
    const sep = '--' + params.boundary;
    return body.split(sep).slice(1).filter((chunk) => !chunk.startsWith('--'))
      .flatMap((chunk) => parts(chunk.replace(/^\r?\n/, ''), depth + 1));
  }
  return [{ type, params, body, encoding: (h.get('content-transfer-encoding') ?? '').toLowerCase(), disposition: h.get('content-disposition') ?? '' }];
}

function decode(p: Part): string {
  if (p.encoding === 'base64') {
    try {
      return new TextDecoder(p.params.charset || 'utf-8').decode(unb64(p.body.replace(/\s+/g, '')));
    } catch {
      return '';
    }
  }
  if (p.encoding === 'quoted-printable') {
    const bytes: number[] = [];
    const s = p.body.replace(/=\r?\n/g, '');
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
      else bytes.push(s.charCodeAt(i) & 0xff);
    }
    return new TextDecoder(p.params.charset || 'utf-8').decode(new Uint8Array(bytes));
  }
  return p.body;
}

// ---- iCalendar REPLY -------------------------------------------------------

interface Reply { method: string; uid: string; attendees: { email: string; partstat: string }[] }

function parseReply(ics: string): Reply | null {
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  let method = '', uid = '', inEvent = false;
  const attendees: Reply['attendees'] = [];
  for (const line of lines) {
    const up = line.toUpperCase();
    if (up === 'BEGIN:VEVENT') inEvent = true;
    else if (up === 'END:VEVENT') inEvent = false;
    else if (up.startsWith('METHOD:')) method = line.slice(7).trim().toUpperCase();
    else if (inEvent && up.startsWith('UID:') || inEvent && up.startsWith('UID;')) uid = line.slice(line.indexOf(':') + 1).trim();
    else if (inEvent && (up.startsWith('ATTENDEE;') || up.startsWith('ATTENDEE:'))) {
      const colon = line.search(/:mailto:/i);
      const email = colon >= 0 ? line.slice(colon + 8).trim().toLowerCase() : '';
      const ps = /;PARTSTAT=([A-Z-]+)/i.exec(line);
      if (email) attendees.push({ email, partstat: (ps ? ps[1] : '').toUpperCase() });
    }
  }
  return uid ? { method, uid, attendees } : null;
}

const addressOf = (from: string) => ((/<([^>]+)>/.exec(from) ?? [])[1] ?? from).trim().toLowerCase();

// ---- Resend ---------------------------------------------------------------

async function resendGet(path: string): Promise<Record<string, unknown>> {
  const res = await fetch('https://api.resend.com' + path, { headers: { Authorization: 'Bearer ' + (Deno.env.get('RESEND_API_KEY') ?? '') } });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Resend ' + res.status + ': ' + (out.message ?? res.statusText));
  return out;
}

// ---- the handler ----------------------------------------------------------

const STATUS: Record<string, string> = { ACCEPTED: 'ACCEPTED', DECLINED: 'DECLINED', TENTATIVE: 'TENTATIVE' };

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const raw = await req.text();
  if (!(await verifySvix(req, raw))) return json({ error: 'Bad signature.' }, 401);
  const admin = serviceClient();
  if (!admin) return json({ error: 'Function is not configured.' }, 500);

  let event: { type?: string; data?: { email_id?: string; from?: string; to?: string[]; subject?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return json({ error: 'Expected JSON.' }, 400);
  }
  if (event.type !== 'email.received' || !event.data?.email_id) return json({ ok: true, ignored: event.type ?? 'unknown' });

  // Anything that goes wrong past here is answered 200 and logged: a retry
  // would fail the same way, and Resend backs off and retries for days.
  try {
    const mail = await resendGet('/emails/receiving/' + encodeURIComponent(event.data.email_id));
    const from = addressOf(String(mail.from ?? event.data.from ?? ''));
    const rawUrl = (mail.raw as { download_url?: string } | undefined)?.download_url;
    let calendar = '';
    if (rawUrl) {
      const eml = await (await fetch(rawUrl)).text();
      const cal = parts(eml).find((p) => p.type === 'text/calendar' || p.type === 'application/ics');
      if (cal) calendar = decode(cal);
    }
    const reply = calendar ? parseReply(calendar) : null;

    if (!reply || (reply.method && reply.method !== 'REPLY')) {
      await forward(admin, from, String(mail.subject ?? event.data.subject ?? ''), String(mail.text ?? ''), String(mail.html ?? ''));
      return json({ ok: true, forwarded: true });
    }
    const out = await record(admin, reply, from);
    if (out.unmatched === 'sender') await forward(admin, from, String(mail.subject ?? event.data.subject ?? ''), String(mail.text ?? ''), String(mail.html ?? ''));
    return json(out);
  } catch (e) {
    console.error('[inbound-rsvp]', e);
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

async function record(admin: NonNullable<ReturnType<typeof serviceClient>>, reply: Reply, from: string) {
  const { data: invites } = await admin.from('session_invites').select('ics_uid, recipient_id, session_id, sent_to').eq('ics_uid', reply.uid);
  if (!invites?.length) return { ok: true, unmatched: 'uid' };
  // The sender and the ATTENDEE line must both be an address this event was
  // sent to, the same one. A solo session's tutor and tutee share its UID, so
  // trusting the ATTENDEE line alone would let a tutee reply "accepted" in the
  // tutor's name. Anything that does not match (a forwarding address, say)
  // goes to the coordinator instead.
  const invited = new Map(invites.map((i) => [(i.sent_to ?? '').toLowerCase(), i]));
  const inv = invited.get(from);
  const att = reply.attendees.find((a) => a.email === from);
  if (!inv || !att) return { ok: true, unmatched: 'sender' };
  const status = STATUS[att.partstat];
  if (!status) return { ok: true, ignored: 'partstat ' + att.partstat };

  const gid = (/^grp-([0-9a-f-]{36})@/i.exec(reply.uid) ?? [])[1];
  const { data: rowsData } = gid
    ? await admin.from('sessions').select(SESSION_COLS).eq('group_id', gid)
    : await admin.from('sessions').select(SESSION_COLS).eq('ics_uid', reply.uid);
  const rows = (rowsData ?? []) as SessionRow[];
  if (!rows.length) return { ok: true, unmatched: 'session' };

  const now = new Date().toISOString();
  const { error } = await admin.from('session_rsvps').upsert(
    rows.map((r) => ({ session_id: r.id, profile_id: inv.recipient_id, status, responded_at: now })),
    { onConflict: 'session_id,profile_id' },
  );
  if (error) throw new Error('recording the reply: ' + error.message);

  const lead = rows[0];
  const isTutor = rows.some((r) => r.tutor_id === inv.recipient_id);
  let confirmed = false;
  if (isTutor && status === 'ACCEPTED') {
    const { data } = await admin.from('sessions').update({ confirmed_at: now, confirmed_by: inv.recipient_id })
      .in('id', rows.map((r) => r.id)).eq('status', 'scheduled').is('confirmed_at', null).select('id');
    confirmed = !!data?.length;
  }
  if (status === 'DECLINED' && Date.parse(lead.starts_at) > Date.now()) {
    const names = await profileNames(admin, [inv.recipient_id, lead.tutor_id, ...rows.map((r) => r.tutee_id)]);
    const who = names.get(inv.recipient_id)!;
    const { data: rp } = await admin.from('profiles').select('role').eq('id', inv.recipient_id).maybeSingle();
    const label = isTutor ? ' (tutor)' : rp?.role === 'parent' ? ' (parent)' : ' (tutee)';
    await emailAdmins(admin, 'Declined: ' + who + ' — ' + fmtShort(lead.starts_at), [
      who + label + ' declined the calendar invite for the session of ' + names.get(lead.tutor_id) +
        ' with ' + rows.map((r) => names.get(r.tutee_id)).join(', ') + ' on ' + fmtShort(lead.starts_at) + '.',
      'The session is still on the calendar. It shows a red Declined chip on the Reliability tab until it is sorted out.',
    ], [[PORTAL_URL + '/#log=' + lead.id, 'Open it in the portal']]);
  }
  return { ok: true, status, profile: inv.recipient_id, sessions: rows.length, confirmed, uid: gid ? groupUid(gid) : reply.uid };
}

async function forward(admin: NonNullable<ReturnType<typeof serviceClient>>, from: string, subject: string, text: string, html: string) {
  const to = await adminEmails(admin);
  const fromOk = isEmail(from) ? from : '';
  const note = 'Reply to ' + ORGANIZER + ' from ' + (fromOk || 'an unknown sender') + ':';
  for (const addr of to) {
    const r = await sendEmail(addr, 'Fwd: ' + (subject || '(no subject)'),
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px"><p style="color:#666">' + esc(note) + '</p>' +
        (text ? '<pre style="white-space:pre-wrap;font-family:inherit">' + esc(text) + '</pre>' : html ? '<p>(HTML message; open the original in Resend.)</p>' : '') + '</div>',
      note + '\n\n' + text, fromOk ? { replyTo: fromOk } : {});
    if (!r.ok) console.error('[inbound-rsvp] forward', addr, r.error);
  }
}
