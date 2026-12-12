// Drop-in (guest) bookings, migration 019. Guests have no account: every
// email link carries the booking's token, and every step happens here, in
// the functions, with the secret key.
//
//   EMAIL 1  request received (guest-book), plus a note to the admins
//   tutors   "New drop-in request" with signed Claim / Pass links
//   EMAIL 2  matched, with the Pay link (guest-checkout)
//   EMAIL 3  all set: Join, .ics, cancel link (stripe-webhook); the 1-hour
//            reminder is the same mail
//   and the cancelled / expired / released notices around them.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { actionLink, adminEmails, emailAdmins, esc, isEmail, isLink, PORTAL_URL, REMINDER_TZ, sendEmail, signToken } from './reminders.ts';
import { b64, btn, buildIcs, sleep, SEND_GAP_MS, wrap } from './invites.ts';

export const BOOK_URL = Deno.env.get('BOOK_URL') || 'https://peerprepacademy.com/book/';
const FUNCTIONS_URL = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '') + '/functions/v1';
export const manageLink = (token: string) => BOOK_URL + '?b=' + encodeURIComponent(token);
export const payLink = (token: string) => FUNCTIONS_URL + '/guest-checkout?t=' + encodeURIComponent(token);
export const dropinsLink = PORTAL_URL + '/#dropins';

export interface Booking {
  id: string; token: string; guest_email: string; guest_name: string; student_name: string | null;
  subject: string; notes: string | null; starts_at: string; ends_at: string; slots: number; price_cents: number;
  status: string; tutor_id: string | null; session_id: string | null; stripe_payment_intent: string | null;
  stripe_checkout_id: string | null; paid_at: string | null; matched_at: string | null; claim_expires_at: string | null;
  refund_cents: number | null; refunded_at: string | null; cancel_reason: string | null; guest_reminded_at: string | null;
}

export async function loadBooking(admin: SupabaseClient, by: { id?: string; token?: string }): Promise<Booking | null> {
  let q = admin.from('guest_bookings').select('*');
  if (by.id) q = q.eq('id', by.id);
  else if (by.token && /^[A-Za-z0-9_-]{20,128}$/.test(by.token)) q = q.eq('token', by.token);
  else return null;
  const { data } = await q.maybeSingle();
  return (data as Booking) ?? null;
}

// ---- who may call ------------------------------------------------------------

// The marketing site and the portal both host the Book page.
const ORIGINS = (Deno.env.get('GUEST_ORIGINS') ??
  'https://peerprepacademy.com,https://www.peerprepacademy.com,https://portal.peerprepacademy.com')
  .split(',').map((o) => o.trim()).filter(Boolean);

export function guestCors(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const allow = ORIGINS.includes('*') ? '*' : ORIGINS.includes(origin) ? origin : ORIGINS[0] ?? '';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
  };
}

export const gjson = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...guestCors(req), 'Content-Type': 'application/json' } });

export function clientIp(req: Request): string {
  return (req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim();
}

export async function ipHash(ip: string): Promise<string | null> {
  if (!ip) return null;
  const salt = Deno.env.get('REMINDER_SIGNING_SECRET') ?? '';
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '|' + ip)));
  return Array.from(d.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Cloudflare Turnstile. Without TURNSTILE_SECRET nothing is accepted: an
// open form with no bot check would email every tutor for every bot.
export async function turnstileOk(token: string, ip: string): Promise<boolean> {
  const secret = Deno.env.get('TURNSTILE_SECRET');
  if (!secret || !token) return false;
  try {
    const form = new URLSearchParams({ secret, response: token });
    if (ip) form.set('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const out = await res.json();
    return out.success === true;
  } catch {
    return false;
  }
}

// ---- text --------------------------------------------------------------------

export const money = (cents: number) => '$' + (cents / 100).toFixed(2);
export const lengthText = (slots: number) => slots * 30 + ' min';
const first = (name: string | null | undefined) => (name ?? '').trim().split(/\s+/)[0] || 'there';
const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { timeZone: REMINDER_TZ, hour: 'numeric', minute: '2-digit' });
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: REMINDER_TZ, weekday: 'long', month: 'long', day: 'numeric' });
const shortDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: REMINDER_TZ, weekday: 'short', month: 'short', day: 'numeric' });
export const whenText = (b: Pick<Booking, 'starts_at' | 'ends_at'>) => day(b.starts_at) + ', ' + hm(b.starts_at) + '–' + hm(b.ends_at) + ' PT';
export const whenShort = (b: Pick<Booking, 'starts_at'>) => shortDay(b.starts_at) + ', ' + hm(b.starts_at) + ' PT';
const until = (iso: string) => day(iso) + ' at ' + hm(iso) + ' PT';

const rows = (list: [string, string | null | undefined][]) =>
  '<table style="border-collapse:collapse;margin:8px 0 16px">' + list.filter(([, v]) => v).map(([k, v]) =>
    '<tr><td style="padding:4px 14px 4px 0;color:#666;vertical-align:top">' + esc(k) + '</td><td style="padding:4px 0">' +
    esc(String(v)).replace(/\n/g, '<br>') + '</td></tr>').join('') + '</table>';
const textRows = (list: [string, string | null | undefined][]) => list.filter(([, v]) => v).map(([k, v]) => k + ': ' + v).join('\n');
const p = (s: string) => '<p>' + esc(s) + '</p>';
const bigBtn = (href: string, label: string) =>
  '<p style="margin:18px 0"><a href="' + esc(href) + '" style="display:inline-block;padding:14px 26px;font-size:17px;font-weight:bold;' +
  'text-decoration:none;border-radius:6px;background:#2e7d4f;color:#fff">' + esc(label) + '</a></p>';
const QUESTIONS = 'Reply to this email with questions.';

async function replyTo(admin: SupabaseClient): Promise<string | undefined> {
  const r = (Deno.env.get('GUEST_REPLY_TO') ?? '').trim();
  if (isEmail(r)) return r;
  return (await adminEmails(admin))[0];
}

async function toGuest(admin: SupabaseClient, b: Booking, subject: string, html: string, text: string, ics?: string): Promise<boolean> {
  const r = await sendEmail(b.guest_email, subject, wrap(html), text, {
    replyTo: await replyTo(admin),
    attachments: ics ? [{ filename: 'drop-in.ics', content: b64(ics), content_type: 'text/calendar; charset=utf-8; method=' + (/METHOD:CANCEL/.test(ics) ? 'CANCEL' : 'REQUEST') }] : undefined,
  });
  if (!r.ok) console.error('[guest mail]', b.id, subject, r.error);
  return r.ok;
}

const facts = (b: Booking): [string, string | null][] => [
  ['When', whenText(b)], ['Length', lengthText(b.slots)], ['Subject', b.subject], ['Student', b.student_name], ['Price', money(b.price_cents)],
];

// ---- tutors --------------------------------------------------------------------

export interface Tutor { id: string; name: string; bio: string | null; email: string | null; link: string | null }

export async function loadTutor(admin: SupabaseClient, id: string | null): Promise<Tutor | null> {
  if (!id) return null;
  const [{ data: p }, { data: c }] = await Promise.all([
    admin.from('profiles').select('id, display_name, username, bio, default_meeting_link').eq('id', id).maybeSingle(),
    admin.from('notification_prefs').select('contact_email, contact_email_verified_at').eq('profile_id', id).maybeSingle(),
  ]);
  if (!p) return null;
  const email = c?.contact_email_verified_at && c.contact_email ? String(c.contact_email).toLowerCase() : null;
  return { id, name: p.display_name || p.username || 'your tutor', bio: p.bio ?? null, email, link: p.default_meeting_link ?? null };
}

// Every tutor who could take it, with signed Claim / Pass links. The links
// stop working once the request can no longer be claimed anyway.
export async function notifyTutors(admin: SupabaseClient, b: Booking, again = false): Promise<number> {
  const { data, error } = await admin.rpc('guest_tutor_candidates', { p_booking: b.id });
  if (error) { console.error('[guest] candidates', error.message); return 0; }
  const list = (data ?? []) as { tutor_id: string; contact_email: string; name: string }[];
  const e = Math.floor(Date.parse(b.starts_at) / 1000);
  let sent = 0;
  for (const t of list) {
    const [claim, pass] = await Promise.all([
      signToken({ a: 'dropin_claim', b: b.id, r: t.tutor_id, e }),
      signToken({ a: 'dropin_pass', b: b.id, r: t.tutor_id, e }),
    ]);
    if (!claim || !pass) { console.error('[guest] REMINDER_SIGNING_SECRET is not set'); return sent; }
    const subject = (again ? 'Still open: ' : 'New drop-in request: ') + b.subject + ', ' + whenShort(b) + ', ' + lengthText(b.slots);
    const info: [string, string | null][] = [['When', whenText(b)], ['Length', lengthText(b.slots)], ['Subject', b.subject], ['Student', b.student_name], ['What to prepare', b.notes]];
    const html = p('Hi ' + first(t.name) + ',') +
      p(again ? 'This drop-in is open again: the family did not pay in time for the tutor who claimed it.' : 'A family asked for a drop-in session. The first tutor to claim it gets it.') +
      rows(info) + '<p>' + btn(actionLink(claim), 'Claim', true) + btn(actionLink(pass), 'Pass', false) + '</p>' +
      p('After you claim it, the family is sent a payment link. It goes on your calendar once they pay.') +
      '<p style="color:#666;font-size:13px">All open requests: <a href="' + esc(dropinsLink) + '">' + esc(dropinsLink) + '</a></p>';
    const text = textRows(info) + '\n\nClaim: ' + actionLink(claim) + '\nPass: ' + actionLink(pass) + '\nAll open requests: ' + dropinsLink;
    if (sent) await sleep(SEND_GAP_MS);
    const r = await sendEmail(t.contact_email, subject, wrap(html), text);
    if (r.ok) sent++; else console.error('[guest] tutor notice', t.tutor_id, r.error);
  }
  if (!list.length) {
    await emailAdmins(admin, 'Drop-in request with no tutor to ask: ' + b.subject + ', ' + whenShort(b),
      ['No active tutor with a verified email is free then, so nobody was told about it.', 'Assign one from Calendar → Drop-ins, or it expires ' + (await leadHours(admin)) + ' hours before the start.'],
      [[dropinsLink, 'Drop-ins']]);
  }
  return sent;
}

async function leadHours(admin: SupabaseClient): Promise<number> {
  const { data } = await admin.from('dropin_settings').select('min_lead_hours').maybeSingle();
  return data?.min_lead_hours ?? 2;
}

// ---- the guest's emails --------------------------------------------------------

export async function sendReceived(admin: SupabaseClient, b: Booking): Promise<boolean> {
  const html = p('Hi ' + first(b.guest_name) + ',') + p('We got your request for a drop-in session.') + rows(facts(b)) +
    '<p><b>Next steps.</b> We’re finding a tutor. You’ll get a second email with your tutor’s name and a payment link. Nothing is charged until then.</p>' +
    '<p>' + btn(manageLink(b.token), 'View or cancel your request', false) + '</p>' + p(QUESTIONS);
  const text = 'We got your request for a drop-in session.\n\n' + textRows(facts(b)) +
    '\n\nNext steps: We’re finding a tutor. You’ll get a second email with your tutor’s name and a payment link. Nothing is charged until then.\n\n' +
    'View or cancel: ' + manageLink(b.token) + '\n\n' + QUESTIONS;
  const ok = await toGuest(admin, b, 'We got your request: ' + b.subject + ', ' + whenShort(b), html, text);
  await emailAdmins(admin, 'Drop-in request from ' + b.guest_name + ': ' + b.subject + ', ' + whenShort(b) + ', ' + lengthText(b.slots),
    [b.guest_name + ' <' + b.guest_email + '>' + (b.student_name ? ' for ' + b.student_name : ''), whenText(b) + ' · ' + money(b.price_cents), ...(b.notes ? ['Notes: ' + b.notes] : [])],
    [[dropinsLink, 'Drop-ins']]);
  return ok;
}

export async function sendMatched(admin: SupabaseClient, b: Booking): Promise<boolean> {
  const t = await loadTutor(admin, b.tutor_id);
  const tn = first(t?.name);
  const html = p('Hi ' + first(b.guest_name) + ',') +
    '<p style="font-size:18px"><b>You’re matched with ' + esc(tn) + '.</b></p>' +
    (t?.bio ? '<blockquote style="margin:8px 0 16px;padding:8px 14px;border-left:3px solid #9bbad6;color:#333">' + esc(t.bio) + '</blockquote>' : '') +
    rows(facts(b)) + bigBtn(payLink(b.token), 'Pay ' + money(b.price_cents)) +
    p(tn + '’s time is held for you until ' + until(b.claim_expires_at ?? b.starts_at) + '. After that it goes back to the other tutors.') +
    '<p>' + btn(manageLink(b.token), 'Cancel request', false) + '</p>' + p(QUESTIONS);
  const text = 'You’re matched with ' + tn + '.\n\n' + (t?.bio ? t.bio + '\n\n' : '') + textRows(facts(b)) +
    '\n\nPay ' + money(b.price_cents) + ': ' + payLink(b.token) + '\n\nHeld for you until ' + until(b.claim_expires_at ?? b.starts_at) +
    '.\n\nCancel: ' + manageLink(b.token) + '\n\n' + QUESTIONS;
  return toGuest(admin, b, 'You’re matched with ' + tn + ': pay to confirm ' + whenShort(b), html, text);
}

export async function sendAllSet(admin: SupabaseClient, b: Booking, reminder = false): Promise<boolean> {
  const t = await loadTutor(admin, b.tutor_id);
  const { data: s } = b.session_id
    ? await admin.from('sessions').select('meeting_link, starts_at, ends_at').eq('id', b.session_id).maybeSingle()
    : { data: null };
  const link = s?.meeting_link && isLink(s.meeting_link) ? s.meeting_link : '';
  const tn = t?.name ?? 'your tutor';
  const { data: cfg } = await admin.from('dropin_settings').select('refund_cutoff_hours').maybeSingle();
  const cutoff = cfg?.refund_cutoff_hours ?? 2;
  const info: [string, string | null][] = [['Tutor', tn], ['When', whenText(b)], ['Length', lengthText(b.slots)], ['Subject', b.subject], ['Student', b.student_name]];
  const ics = buildIcs({
    method: 'REQUEST', uid: 'dropin-' + b.id + '@peerprepacademy.com', sequence: 0, start: b.starts_at, end: b.ends_at,
    summary: 'Peer Prep drop-in: ' + b.subject + ' with ' + first(tn),
    description: ['Tutor: ' + tn, link ? 'Join: ' + link : '', 'Cancel or reschedule: ' + manageLink(b.token)].filter(Boolean).join('\n'),
    location: link, url: link || undefined, attendee: { name: b.guest_name, email: b.guest_email },
  });
  const html = p('Hi ' + first(b.guest_name) + ',') +
    '<p style="font-size:18px"><b>' + (reminder ? 'Your session starts in about an hour.' : 'You’re all set.') + '</b></p>' + rows(info) +
    (link ? bigBtn(link, 'Join session') : p('Your tutor will email you the meeting link before the session.')) +
    p('The calendar invite is attached.') +
    '<p>' + btn(manageLink(b.token), 'Reschedule or cancel', false) + '</p>' +
    p('Cancel at least ' + cutoff + ' hours before the start for a full refund. Later cancellations are not refunded. To move it, cancel and book a new time.') +
    p(QUESTIONS);
  const text = (reminder ? 'Your session starts in about an hour.' : 'You’re all set.') + '\n\n' + textRows(info) +
    (link ? '\n\nJoin: ' + link : '\n\nYour tutor will email you the meeting link.') +
    '\n\nReschedule or cancel: ' + manageLink(b.token) + '\nCancel at least ' + cutoff + ' hours before for a full refund.\n\n' + QUESTIONS;
  return toGuest(admin, b, (reminder ? 'Starting soon: ' : 'You’re all set: ') + b.subject + ' with ' + first(tn) + ', ' + whenShort(b), html, text, ics);
}

export async function sendCancelled(admin: SupabaseClient, b: Booking, refunded: number, byUs: boolean): Promise<boolean> {
  const wasOn = !!b.session_id;
  const line = refunded > 0 ? 'We refunded ' + money(refunded) + ' to your card. It usually shows up in 5–10 business days.'
    : b.paid_at ? 'This was inside the refund window, so the payment is not refunded.'
    : 'Nothing was charged.';
  const html = p('Hi ' + first(b.guest_name) + ',') +
    p(byUs ? 'We had to cancel your drop-in session. Sorry about that.' : 'Your drop-in session is cancelled.') + rows(facts(b)) + p(line) +
    '<p>' + btn(BOOK_URL, 'Book another time', false) + '</p>' + p(QUESTIONS);
  const ics = wasOn ? buildIcs({
    method: 'CANCEL', uid: 'dropin-' + b.id + '@peerprepacademy.com', sequence: 1, start: b.starts_at, end: b.ends_at,
    summary: 'Peer Prep drop-in: ' + b.subject, description: '', location: '', attendee: { name: b.guest_name, email: b.guest_email },
  }) : undefined;
  return toGuest(admin, b, 'Cancelled: ' + b.subject + ', ' + whenShort(b), html,
    (byUs ? 'We had to cancel your drop-in session.' : 'Your drop-in session is cancelled.') + '\n\n' + textRows(facts(b)) + '\n\n' + line + '\n\nBook another time: ' + BOOK_URL + '\n\n' + QUESTIONS, ics);
}

export async function sendExpired(admin: SupabaseClient, b: Booking): Promise<boolean> {
  const html = p('Hi ' + first(b.guest_name) + ',') + p('We couldn’t find a tutor in time for your drop-in session — nothing was charged.') +
    rows(facts(b)) + '<p>' + btn(BOOK_URL, 'Try another time', true) + '</p>' + p(QUESTIONS);
  const ok = await toGuest(admin, b, 'We couldn’t find a tutor in time: ' + whenShort(b), html,
    'We couldn’t find a tutor in time for your drop-in session — nothing was charged.\n\n' + textRows(facts(b)) + '\n\nTry another time: ' + BOOK_URL + '\n\n' + QUESTIONS);
  await emailAdmins(admin, 'Drop-in expired unclaimed: ' + b.subject + ', ' + whenShort(b),
    [b.guest_name + ' <' + b.guest_email + '> asked for ' + whenText(b) + ' and no tutor claimed it. They were told nothing was charged.'], [[dropinsLink, 'Drop-ins']]);
  return ok;
}

export async function tellTutor(admin: SupabaseClient, tutorId: string | null, subject: string, lines: string[]): Promise<boolean> {
  const t = await loadTutor(admin, tutorId);
  if (!t?.email) return false;
  const r = await sendEmail(t.email, subject, wrap('<p>Hi ' + esc(first(t.name)) + ',</p>' + lines.map(p).join('')), lines.join('\n\n'));
  if (!r.ok) console.error('[guest] tutor mail', tutorId, r.error);
  return r.ok;
}

// ---- Stripe --------------------------------------------------------------------

async function stripe(path: string, params: Record<string, string>, idempotencyKey?: string) {
  const key = Deno.env.get('STRIPE_SECRET_KEY');
  if (!key) throw new Error('Payments are not configured: STRIPE_SECRET_KEY is not set.');
  const headers: Record<string, string> = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch('https://api.stripe.com/v1/' + path, { method: 'POST', headers, body: new URLSearchParams(params) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Stripe: ' + (out?.error?.message ?? res.status));
  return out;
}

// Stripe lets a Checkout Session live between 30 minutes and 24 hours, so it
// ends with the claim when it can; a payment that lands after a release is
// handled by guest_mark_paid.
export async function createCheckout(b: Booking, tutorName: string): Promise<{ id: string; url: string }> {
  const now = Date.now();
  const end = Math.min(Date.parse(b.claim_expires_at ?? b.starts_at), now + 23.9 * 3600e3);
  const expires = Math.floor(Math.max(end, now + 31 * 60e3) / 1000);
  const unit = Math.round(b.price_cents / b.slots);
  const out = await stripe('checkout/sessions', {
    mode: 'payment',
    customer_email: b.guest_email,
    client_reference_id: b.id,
    'metadata[booking_id]': b.id,
    'payment_intent_data[metadata][booking_id]': b.id,
    'payment_intent_data[description]': 'Drop-in ' + b.subject + ', ' + whenShort(b) + ' with ' + first(tutorName),
    'line_items[0][quantity]': String(b.slots),
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(unit),
    'line_items[0][price_data][product_data][name]': 'Drop-in tutoring, 30 min (' + b.subject + ')',
    'line_items[0][price_data][product_data][description]': whenText(b) + ' with ' + first(tutorName),
    success_url: BOOK_URL + '?status=paid&b=' + encodeURIComponent(b.token),
    cancel_url: BOOK_URL + '?status=cancelled&b=' + encodeURIComponent(b.token),
    expires_at: String(expires),
  });
  return { id: out.id, url: out.url };
}

export async function refund(paymentIntent: string, reason: string): Promise<{ id: string; amount: number }> {
  const out = await stripe('refunds', { payment_intent: paymentIntent, 'metadata[reason]': reason.slice(0, 200) }, 'refund-' + paymentIntent);
  return { id: out.id, amount: out.amount };
}

// Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.payload">.
export async function stripeSignatureOk(payload: string, header: string, secret: string, toleranceSec = 300): Promise<boolean> {
  const parts = header.split(',').map((x) => x.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !sigs.length || !/^\d+$/.test(t)) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(t + '.' + payload)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  return sigs.some((s) => s.length === hex.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
}

// ---- the steps every way in shares -----------------------------------------

// Claim, pass or assign, and the mail that follows.
export async function claimStep(admin: SupabaseClient, bookingId: string, tutorId: string, action: 'claim' | 'pass' | 'assign') {
  const { data, error } = await admin.rpc('guest_claim', { p_booking: bookingId, p_tutor: tutorId, p_action: action });
  if (error) throw new Error(error.message);
  const out = data as { state: string; message: string };
  if (out.state === 'matched') {
    const b = await loadBooking(admin, { id: bookingId });
    if (b) await sendMatched(admin, b);
  } else if (out.state === 'assigned_paid') {
    const placed = await placeStep(admin, bookingId);
    out.message = placed ? 'Assigned. It is on their calendar and the guest has the details.' : 'Assigned, but the slot is taken on their calendar.';
  }
  return out;
}

// A paid booking onto the calendar, then EMAIL 3.
export async function placeStep(admin: SupabaseClient, bookingId: string): Promise<boolean> {
  const { data, error } = await admin.rpc('guest_place_session', { p_booking: bookingId });
  if (error) throw new Error(error.message);
  const b = await loadBooking(admin, { id: bookingId });
  if (!b) return false;
  if ((data as { state: string }).state === 'scheduled') {
    await sendAllSet(admin, b);
    return true;
  }
  await emailAdmins(admin, 'Paid drop-in needs a tutor: ' + b.subject + ', ' + whenShort(b),
    [b.guest_name + ' <' + b.guest_email + '> paid ' + money(b.price_cents) + ', but it could not go on a tutor’s calendar (' + ((data as { reason?: string }).reason ?? 'no tutor') + ').',
      'Assign a tutor from Calendar → Drop-ins, or cancel it with a refund.'], [[dropinsLink, 'Drop-ins']]);
  return false;
}

// Cancel from the guest's link or the admin's tab. A guest is refunded when
// it is early enough; an admin decides.
export async function cancelStep(admin: SupabaseClient, b: Booking, by: 'guest' | 'admin', wantRefund?: boolean):
  Promise<{ state: string; message: string; refunded: number }> {
  if (!['requested', 'matched', 'paid', 'scheduled'].includes(b.status)) {
    return { state: 'closed', message: 'This booking is already ' + b.status + '.', refunded: 0 };
  }
  const { data: cfg } = await admin.from('dropin_settings').select('refund_cutoff_hours').maybeSingle();
  const cutoff = (cfg?.refund_cutoff_hours ?? 2) * 3600e3;
  const paid = !!b.paid_at && !!b.stripe_payment_intent;
  const refundIt = paid && (by === 'admin' ? wantRefund !== false : Date.parse(b.starts_at) - Date.now() >= cutoff);
  let refunded = 0, refundId: string | null = null;
  if (refundIt) {
    const r = await refund(b.stripe_payment_intent!, by === 'guest' ? 'Guest cancelled' : 'Cancelled by Peer Prep');
    refunded = r.amount || b.price_cents;
    refundId = r.id;
  }
  const reason = by === 'guest' ? 'Cancelled by the guest' : 'Cancelled by Peer Prep';
  const { error } = await admin.rpc('guest_cancel', { p_booking: b.id, p_reason: reason, p_refund_cents: refunded, p_refund_id: refundId });
  if (error) throw new Error(error.message);
  await sendCancelled(admin, b, refunded, by === 'admin');
  if (b.tutor_id && !b.session_id) {
    await tellTutor(admin, b.tutor_id, 'Drop-in cancelled: ' + b.subject + ', ' + whenShort(b),
      ['The drop-in you claimed for ' + whenText(b) + ' was cancelled before it was paid for. Your time is free again.']);
  }
  const message = refunded > 0 ? 'Cancelled. ' + money(refunded) + ' is on its way back to the card.'
    : paid ? 'Cancelled. It was too close to the start for a refund.' : 'Cancelled. Nothing was charged.';
  return { state: 'cancelled', message, refunded };
}

// What a guest's link may show: never the tutor's email, the token, or
// anything about other bookings.
export async function publicView(admin: SupabaseClient, b: Booking) {
  const t = await loadTutor(admin, b.tutor_id);
  const { data: cfg } = await admin.from('dropin_settings').select('refund_cutoff_hours').maybeSingle();
  const cutoffMs = (cfg?.refund_cutoff_hours ?? 2) * 3600e3;
  return {
    status: b.status, subject: b.subject, student_name: b.student_name, guest_name: b.guest_name,
    starts_at: b.starts_at, ends_at: b.ends_at, slots: b.slots, price_cents: b.price_cents,
    when: whenText(b), tutor: t ? { name: first(t.name), bio: t.bio } : null,
    claim_expires_at: b.status === 'matched' ? b.claim_expires_at : null,
    can_pay: b.status === 'matched', can_cancel: ['requested', 'matched', 'paid', 'scheduled'].includes(b.status),
    refundable: !!b.paid_at && Date.parse(b.starts_at) - Date.now() >= cutoffMs, paid: !!b.paid_at,
    refund_cutoff_hours: cutoffMs / 3600e3, refunded_cents: b.refund_cents ?? 0,
  };
}
