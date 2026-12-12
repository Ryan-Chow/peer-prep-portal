// guest-cancel — what the link in every guest email opens (019).
//
//   { token }                 the booking as the guest may see it, and what
//                             cancelling would do (nothing changes)
//   { token, confirm: true }  cancels it: a paid session at least
//                             refund_cutoff_hours (2) before the start is
//                             refunded through Stripe, a later one is not
//
// The link opens the Book page (?b=<token>), which calls this, so a mail
// scanner following the link cancels nothing.
//
// Deploy:  supabase functions deploy guest-cancel --no-verify-jwt
// Secrets: STRIPE_SECRET_KEY, BOOK_URL, GUEST_ORIGINS (optional)

import { serviceClient } from '../_shared/reminders.ts';
import { cancelStep, gjson, guestCors, loadBooking, publicView } from '../_shared/guest.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: guestCors(req) });
  if (req.method !== 'POST') return gjson(req, { error: 'Method not allowed.' }, 405);
  const admin = serviceClient();
  if (!admin) return gjson(req, { error: 'Booking is not configured.' }, 500);
  let body: { token?: unknown; confirm?: unknown };
  try {
    body = await req.json();
  } catch {
    return gjson(req, { error: 'Expected a JSON body.' }, 400);
  }
  const b = await loadBooking(admin, { token: String(body.token ?? '') });
  if (!b) return gjson(req, { error: 'This link is not valid.' }, 404);
  if (body.confirm !== true) return gjson(req, { booking: await publicView(admin, b) });
  try {
    const out = await cancelStep(admin, b, 'guest');
    const after = await loadBooking(admin, { id: b.id });
    return gjson(req, { ...out, booking: after ? await publicView(admin, after) : null }, out.state === 'closed' ? 409 : 200);
  } catch (e) {
    console.error('[guest-cancel]', b.id, e);
    return gjson(req, { error: 'Could not cancel it: ' + (e instanceof Error ? e.message : String(e)) + ' Reply to any of our emails and we’ll sort it out.' }, 502);
  }
});
