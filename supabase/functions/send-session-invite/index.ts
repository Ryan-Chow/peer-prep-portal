// send-session-invite — calendar invites for sessions, and what follows a
// change to one.
//
// Called two ways:
//   * by the sessions statement triggers (migration 014), with the secret key
//     as bearer: { op, rows: [{ id, old_tutor_id?, old_group_id?, deleted?,
//     ics_uid?, confirmed?, reschedule?, status?, old_status?, by? }] }.
//     Sends a REQUEST (new or changed) or a CANCEL to whoever needs one, then
//     the "confirmed" note to tutees, the reschedule alert to the
//     coordinator, and the booking mail (_shared/booking.ts);
//   * by an admin: { action: 'resend', session_id } sends the occurrence's
//     invites again even when nothing changed.
//
// Deploy:  supabase functions deploy send-session-invite --no-verify-jwt
// Secrets: RESEND_API_KEY, REMINDER_SIGNING_SECRET, PORTAL_URL,
//          REMINDER_TIMEZONE, REMINDER_FROM, INVITE_ORGANIZER,
//          ADMIN_ALERT_EMAIL (optional), ALLOWED_ORIGIN

import { cors, isUuid, json, VIEW_AS_REFUSAL, viewAsClaim } from '../_shared/admin.ts';
import { sameSecret, secretKeys, serviceClient } from '../_shared/reminders.ts';
import { sendBookingNotices } from '../_shared/booking.ts';
import { ChangedRow, groupUid, reconcile, SESSION_COLS, sendConfirmedNotices, sendRescheduleAlerts, uidsFor } from '../_shared/invites.ts';

function isServer(req: Request): boolean {
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  return !!bearer && secretKeys().some((k) => sameSecret(bearer, k));
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const admin = serviceClient();
  if (!admin) return json({ error: 'Function is not configured.' }, 500);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Expected a JSON body.' }, 400);
  }

  if (isServer(req)) {
    const changed = (Array.isArray(body.rows) ? body.rows : []).filter((r: ChangedRow) => r && isUuid(r.id)) as ChangedRow[];
    if (!changed.length) return json({ ok: true, nothing: true });
    try {
      const { uids } = await uidsFor(admin, changed);
      const invites = await reconcile(admin, uids);
      const confirmed = await sendConfirmedNotices(admin, changed.filter((c) => c.confirmed).map((c) => c.id));
      const alerts = await sendRescheduleAlerts(admin, changed.filter((c) => c.reschedule).map((c) => c.id));
      const booking = await sendBookingNotices(admin, String(body.op ?? ''), changed);
      return json({ ok: true, invites, confirmed, alerts, booking });
    } catch (e) {
      console.error('[send-session-invite]', e);
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  }

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'Missing bearer token.' }, 401);
  if (viewAsClaim(token)) return json({ error: VIEW_AS_REFUSAL }, 403);
  const { data: caller, error: callerErr } = await admin.auth.getUser(token);
  if (callerErr || !caller?.user) return json({ error: 'Invalid or expired session.' }, 401);
  const { data: me } = await admin.from('profiles').select('role, active').eq('id', caller.user.id).maybeSingle();
  if (!me || me.role !== 'admin' || me.active === false) return json({ error: 'Admins only.' }, 403);

  if (body.action !== 'resend') return json({ error: 'Unknown action.' }, 400);
  if (!isUuid(body.session_id)) return json({ error: 'A session is required.' }, 400);
  const { data: s } = await admin.from('sessions').select(SESSION_COLS).eq('id', body.session_id).maybeSingle();
  if (!s) return json({ error: 'That session is no longer on the calendar.' }, 404);
  const uids = new Set<string>();
  if (s.group_id) {
    uids.add(groupUid(s.group_id));
    const { data: members } = await admin.from('sessions').select('ics_uid').eq('group_id', s.group_id);
    for (const m of members ?? []) uids.add(m.ics_uid);
  } else {
    uids.add(s.ics_uid);
  }
  try {
    return json(await reconcile(admin, uids, true));
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
