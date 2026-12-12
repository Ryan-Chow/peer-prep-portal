// guest-checkout — the Pay button in EMAIL 2 (019).
//
// GET ?t=<token> redirects to a new Stripe Checkout Session (a link in an
// email can't POST); POST { token } returns { url } for the Book page. Only a
// 'matched' booking whose hold has not run out can be paid for; anything
// else lands on the Book page, which says why.
//
// Deploy:  supabase functions deploy guest-checkout --no-verify-jwt
// Secrets: STRIPE_SECRET_KEY, BOOK_URL

import { serviceClient } from '../_shared/reminders.ts';
import { createCheckout, gjson, guestCors, loadBooking, loadTutor, manageLink, BOOK_URL } from '../_shared/guest.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: guestCors(req) });
  const isGet = req.method === 'GET';
  if (!isGet && req.method !== 'POST') return gjson(req, { error: 'Method not allowed.' }, 405);
  let token = '';
  if (isGet) token = new URL(req.url).searchParams.get('t') ?? '';
  else {
    try { token = String((await req.json()).token ?? ''); } catch { /* empty body */ }
  }
  const go = (url: string) => new Response(null, { status: 303, headers: { ...guestCors(req), Location: url } });
  const fail = (msg: string, status: number) => (isGet ? go(token ? manageLink(token) : BOOK_URL) : gjson(req, { error: msg }, status));

  const admin = serviceClient();
  if (!admin) return fail('Payments are not configured.', 500);
  const b = await loadBooking(admin, { token });
  if (!b) return fail('This link is not valid.', 404);
  if (b.status !== 'matched') return fail(b.paid_at ? 'This booking is already paid for.' : 'This booking can’t be paid for right now.', 409);
  if (!b.claim_expires_at || Date.parse(b.claim_expires_at) <= Date.now()) return fail('The hold on this time ran out.', 410);
  try {
    const t = await loadTutor(admin, b.tutor_id);
    const c = await createCheckout(b, t?.name ?? 'your tutor');
    await admin.from('guest_bookings').update({ stripe_checkout_id: c.id }).eq('id', b.id);
    return isGet ? go(c.url) : gjson(req, { url: c.url });
  } catch (e) {
    console.error('[guest-checkout]', b.id, e);
    return fail('Could not start the payment. Try again in a minute.', 502);
  }
});
