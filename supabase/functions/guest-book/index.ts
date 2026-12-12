// guest-book — the public Book page's request (019). No account, no JWT.
//
//   { action: 'config' }   the price and booking rules the page draws with
//   { name, email, email2, student, subject, notes, starts_at, slots,
//     turnstile }          checks the slot (guest_book() in SQL: 9–9
//                          Pacific, 2 hours ahead, 1–4 half hours, on the
//                          half hour, at most 3 open per email, a few per
//                          network an hour), inserts it, sends EMAIL 1 and
//                          tells every tutor who could take it
//
// Deploy:  supabase functions deploy guest-book --no-verify-jwt
// Secrets: TURNSTILE_SECRET, BOOK_URL, GUEST_ORIGINS (optional), and the
//          mail ones from 013

import { serviceClient } from '../_shared/reminders.ts';
import { randomToken } from '../_shared/invites.ts';
import { Booking, clientIp, gjson, guestCors, ipHash, notifyTutors, sendReceived, turnstileOk } from '../_shared/guest.ts';

const SUBJECTS = ['SAT Math', 'SAT Reading & Writing', 'Algebra 1', 'Geometry', 'Algebra 2', 'Precalc', 'Calculus', 'Physics', 'Other'];

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: guestCors(req) });
  if (req.method !== 'POST') return gjson(req, { error: 'Method not allowed.' }, 405);
  const admin = serviceClient();
  if (!admin) return gjson(req, { error: 'Booking is not configured.' }, 500);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return gjson(req, { error: 'Expected a JSON body.' }, 400);
  }

  if (body.action === 'config') {
    const { data: c } = await admin.from('dropin_settings').select('*').maybeSingle();
    return gjson(req, {
      price_cents: c?.price_cents ?? 2999, open_min: c?.open_min ?? 540, close_min: c?.close_min ?? 1260,
      min_lead_hours: c?.min_lead_hours ?? 2, max_days_ahead: c?.max_days_ahead ?? 60,
      refund_cutoff_hours: c?.refund_cutoff_hours ?? 2, timezone: c?.timezone ?? 'America/Los_Angeles', subjects: SUBJECTS,
    });
  }

  const str = (k: string, max: number) => String(body[k] ?? '').trim().slice(0, max);
  const name = str('name', 100), email = str('email', 254).toLowerCase(), email2 = str('email2', 254).toLowerCase();
  const subject = str('subject', 40), starts = str('starts_at', 40), slots = Number(body.slots);
  if (!name) return gjson(req, { error: 'Enter your name.' }, 400);
  if (email !== email2) return gjson(req, { error: 'The two email addresses don’t match.' }, 400);
  if (!SUBJECTS.includes(subject)) return gjson(req, { error: 'Pick a subject.' }, 400);
  if (!Number.isInteger(slots)) return gjson(req, { error: 'Pick a time on the calendar.' }, 400);
  if (!starts || Number.isNaN(Date.parse(starts))) return gjson(req, { error: 'Pick a time on the calendar.' }, 400);

  const ip = clientIp(req);
  if (!(await turnstileOk(String(body.turnstile ?? ''), ip))) {
    return gjson(req, { error: 'The “I’m not a robot” check failed. Refresh the page and try again.' }, 400);
  }

  const { data, error } = await admin.rpc('guest_book', {
    p_email: email, p_name: name, p_student: str('student', 60), p_subject: subject, p_notes: str('notes', 2000),
    p_starts: new Date(starts).toISOString(), p_slots: slots, p_ip_hash: await ipHash(ip), p_token: randomToken(32),
  });
  if (error) {
    const known = ['22023', 'P0001'].includes((error as { code?: string }).code ?? '');
    if (!known) console.error('[guest-book]', error.message);
    return gjson(req, { error: known ? error.message : 'Could not save your request. Try again.' }, known ? 400 : 500);
  }
  const b = data as Booking;
  const emailed = await sendReceived(admin, b);
  const tutors = await notifyTutors(admin, b);
  return gjson(req, { ok: true, emailed, tutors_told: tutors, when: b.starts_at, price_cents: b.price_cents });
});
