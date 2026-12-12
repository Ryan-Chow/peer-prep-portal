// claim-booking — tutors and admins acting on drop-ins (019), signed in.
//
//   tutor  { action: 'claim' | 'pass', booking_id }
//          claim is first come, first served (guest_claim() only takes a
//          request that is still open); the winner's guest gets EMAIL 2
//   admin  { action: 'assign', booking_id, tutor_id }   override; a paid
//          booking goes straight onto the tutor's calendar (EMAIL 3)
//          { action: 'cancel', booking_id, refund }      refund defaults on
//          { action: 'reoffer', booking_id }             email the tutors again
//
// The Claim / Pass links in the tutors' email go through session-action.
//
// Deploy:  supabase functions deploy claim-booking
// Secrets: STRIPE_SECRET_KEY (cancel with refund)

import { cors, isUuid, json, VIEW_AS_REFUSAL, viewAsClaim } from '../_shared/admin.ts';
import { serviceClient } from '../_shared/reminders.ts';
import { cancelStep, claimStep, loadBooking, notifyTutors } from '../_shared/guest.ts';

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const admin = serviceClient();
  if (!admin) return json({ error: 'Function is not configured.' }, 500);

  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!bearer) return json({ error: 'Missing bearer token.' }, 401);
  if (viewAsClaim(bearer)) return json({ error: VIEW_AS_REFUSAL }, 403);
  const { data: caller, error: callerErr } = await admin.auth.getUser(bearer);
  if (callerErr || !caller?.user) return json({ error: 'Invalid or expired session.' }, 401);
  const { data: me } = await admin.from('profiles').select('id, role, active').eq('id', caller.user.id).maybeSingle();
  if (!me || me.active === false) return json({ error: 'This account is deactivated.' }, 403);
  if (me.role !== 'tutor' && me.role !== 'admin') return json({ error: 'Only tutors and admins can do that.' }, 403);

  let body: { action?: unknown; booking_id?: unknown; tutor_id?: unknown; refund?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Expected a JSON body.' }, 400);
  }
  if (!isUuid(body.booking_id)) return json({ error: 'Which booking?' }, 400);
  const action = String(body.action ?? '');

  try {
    if (action === 'claim' || action === 'pass') {
      if (me.role !== 'tutor') return json({ error: 'Admins assign a tutor instead.' }, 400);
      const out = await claimStep(admin, body.booking_id, me.id, action);
      const ok = action === 'pass' ? out.state === 'passed' : out.state === 'matched';
      return json(ok ? out : { ...out, error: out.message }, ok ? 200 : 409);
    }
    if (me.role !== 'admin') return json({ error: 'Only an admin can do that.' }, 403);
    if (action === 'assign') {
      if (!isUuid(body.tutor_id)) return json({ error: 'Pick a tutor.' }, 400);
      const out = await claimStep(admin, body.booking_id, body.tutor_id, 'assign');
      const ok = ['matched', 'assigned_paid'].includes(out.state);
      return json(ok ? out : { ...out, error: out.message }, ok ? 200 : 409);
    }
    const b = await loadBooking(admin, { id: body.booking_id });
    if (!b) return json({ error: 'That booking no longer exists.' }, 404);
    if (action === 'cancel') {
      const out = await cancelStep(admin, b, 'admin', body.refund !== false);
      return json(out.state === 'closed' ? { ...out, error: out.message } : out, out.state === 'closed' ? 409 : 200);
    }
    if (action === 'reoffer') {
      if (b.status !== 'requested') return json({ error: 'Only an open request can be offered again.' }, 409);
      return json({ state: 'offered', told: await notifyTutors(admin, b, true) });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error('[claim-booking]', action, body.booking_id, e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});
