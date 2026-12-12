// stripe-webhook — Stripe telling us about money (019).
//
//   checkout.session.completed (and .async_payment_succeeded)
//       guest_mark_paid(): the booking is paid, the session goes on the
//       tutor's calendar with their default link, the money is recorded, and
//       the guest gets EMAIL 3. A payment for a booking that was cancelled,
//       expired or already paid is refunded at once.
//   charge.refunded
//       the booking is cancelled, its session too, and the refund recorded
//       (a refund made here by guest-cancel is already recorded, so this
//       changes nothing).
//
// Each event id is stored in stripe_events once handled, so Stripe's retries
// are no-ops; every step is also safe to repeat on its own.
//
// Deploy:  supabase functions deploy stripe-webhook --no-verify-jwt
// Secrets: STRIPE_WEBHOOK_SECRET, STRIPE_SECRET_KEY

import { emailAdmins, serviceClient } from '../_shared/reminders.ts';
import { Booking, dropinsLink, loadBooking, money, refund, sendAllSet, sendCancelled, stripeSignatureOk, whenShort } from '../_shared/guest.ts';

const ok = (body: unknown = { received: true }) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const bad = (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return bad('Method not allowed.', 405);
  const secret = Deno.env.get('STRIPE_WEBHOOK_SECRET');
  const admin = serviceClient();
  if (!secret || !admin) return bad('Webhook is not configured.', 500);
  const raw = await req.text();
  if (!(await stripeSignatureOk(raw, req.headers.get('stripe-signature') ?? '', secret))) return bad('Bad signature.');

  // deno-lint-ignore no-explicit-any
  let ev: any;
  try {
    ev = JSON.parse(raw);
  } catch {
    return bad('Bad JSON.');
  }
  const { data: seen } = await admin.from('stripe_events').select('id').eq('id', ev.id).maybeSingle();
  if (seen) return ok({ received: true, duplicate: true });

  const obj = ev.data?.object ?? {};
  let bookingId: string | null = null;
  try {
    if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
      bookingId = obj.metadata?.booking_id ?? obj.client_reference_id ?? null;
      if (bookingId && obj.payment_status === 'paid') await paid(admin, bookingId, obj.payment_intent, obj.id, obj.amount_total);
    } else if (ev.type === 'charge.refunded') {
      const b = obj.payment_intent ? await byIntent(admin, obj.payment_intent) : null;
      bookingId = b?.id ?? null;
      if (b) await refunded(admin, b, obj.amount_refunded ?? 0, obj.refunds?.data?.[0]?.id ?? null);
    }
  } catch (e) {
    console.error('[stripe-webhook]', ev.type, ev.id, e);
    return bad('Handler failed; Stripe will retry.', 500);
  }
  await admin.from('stripe_events').insert({ id: ev.id, type: ev.type, booking_id: bookingId });
  return ok();
});

// deno-lint-ignore no-explicit-any
type Admin = any;

async function byIntent(admin: Admin, pi: string): Promise<Booking | null> {
  const { data } = await admin.from('guest_bookings').select('*').eq('stripe_payment_intent', pi).maybeSingle();
  return data ?? null;
}

async function paid(admin: Admin, bookingId: string, pi: string, checkout: string, amount: number) {
  const { data, error } = await admin.rpc('guest_mark_paid', { p_booking: bookingId, p_payment_intent: pi, p_checkout: checkout, p_amount: amount });
  if (error) throw new Error(error.message);
  const state = (data as { state: string; reason?: string }).state;
  const b = await loadBooking(admin, { id: bookingId });
  if (!b) return;
  if (state === 'scheduled') {
    await sendAllSet(admin, b);
  } else if (state === 'duplicate' || state === 'closed') {
    const r = await refund(pi, state === 'duplicate' ? 'Paid twice' : 'Booking was ' + b.status);
    if (state === 'closed') {
      await admin.rpc('guest_cancel', { p_booking: b.id, p_reason: 'Paid after it closed', p_refund_cents: r.amount, p_refund_id: r.id });
      await sendCancelled(admin, b, r.amount, true);
    }
    await emailAdmins(admin, 'Drop-in payment refunded automatically: ' + b.subject + ', ' + whenShort(b),
      [b.guest_name + ' <' + b.guest_email + '> paid ' + money(amount ?? 0) + ' ' + (state === 'duplicate' ? 'a second time' : 'after the booking was ' + b.status) + '. It was refunded.'],
      [[dropinsLink, 'Drop-ins']]);
  } else if (state === 'unplaced') {
    await emailAdmins(admin, 'Paid drop-in needs a tutor: ' + b.subject + ', ' + whenShort(b),
      [b.guest_name + ' <' + b.guest_email + '> paid ' + money(b.price_cents) + ', but it could not go on a tutor’s calendar (' + ((data as { reason?: string }).reason ?? '') + ').',
        'Assign a tutor from Calendar → Drop-ins, or cancel it with a refund.'], [[dropinsLink, 'Drop-ins']]);
  }
}

async function refunded(admin: Admin, b: Booking, amountRefunded: number, refundId: string | null) {
  const before = b.refund_cents ?? 0;
  if (amountRefunded <= before) return;
  const { error } = await admin.rpc('guest_cancel', { p_booking: b.id, p_reason: 'Refunded in Stripe', p_refund_cents: amountRefunded, p_refund_id: refundId });
  if (error) throw new Error(error.message);
  if (b.status !== 'cancelled') await sendCancelled(admin, b, amountRefunded - before, true);
}
