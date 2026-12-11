// impersonate — an admin's read-only "View as".
//
//   { user_id }              admin bearer: a 30-minute token for that tutor,
//                            tutee or parent, logged to impersonation_log
//   { action: 'end', token } the View-as token itself: stamps ended_at on its
//                            log row (Exit)
//
// The token is an HS256 JWT signed with the project's legacy JWT secret,
// which PostgREST and GoTrue still accept: sub = the target, role =
// authenticated, impersonated_by = the admin. Migration 016 makes every write
// carrying that claim fail. A View-as token cannot get another one, because
// requireAdmin refuses any token with the claim, and the target is never an
// admin anyway.
//
// Deploy:  supabase functions deploy impersonate
// Secrets: IMPERSONATION_JWT_SECRET (Project Settings → JWT Keys → Legacy JWT
//          secret), ALLOWED_ORIGIN

import { cors, isUuid, json, requireAdmin } from '../_shared/admin.ts';
import { serviceClient } from '../_shared/reminders.ts';

const TTL_S = 30 * 60;
const SECRET = (Deno.env.get('IMPERSONATION_JWT_SECRET') ?? Deno.env.get('SUPABASE_JWT_SECRET') ?? '').trim();
const ISSUER = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '') + '/auth/v1';

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = new TextEncoder();

async function hmac(data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))));
}

async function sign(payload: Record<string, unknown>): Promise<string> {
  const head = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return head + '.' + body + '.' + (await hmac(head + '.' + body));
}

// The payload of a token this function signed, or null.
async function verify(token: string): Promise<Record<string, unknown> | null> {
  const [head, body, sig] = token.split('.');
  if (!head || !body || !sig || (await hmac(head + '.' + body)) !== sig) return null;
  try {
    return JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(body.length / 4) * 4, '=')));
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (!SECRET) return json({ error: 'View as is not configured: set the IMPERSONATION_JWT_SECRET secret.' }, 500);

  // Exit. The tab holds only the View-as token by then, so that is the proof.
  const peek = await req.clone().json().catch(() => ({}));
  if (peek && peek.action === 'end') {
    const claims = await verify(String(peek.token ?? ''));
    if (!claims || !claims.impersonated_by || typeof claims.impersonation_id !== 'string') return json({ error: 'Not a View-as token.' }, 400);
    const admin = serviceClient();
    if (!admin) return json({ error: 'Function is not configured.' }, 500);
    await admin.from('impersonation_log').update({ ended_at: new Date().toISOString() })
      .eq('id', claims.impersonation_id).is('ended_at', null);
    return json({ ok: true });
  }

  const call = await requireAdmin(req);
  if (call instanceof Response) return call;
  const { admin, callerId, body } = call;

  if (!isUuid(body.user_id)) return json({ error: 'A user is required.' }, 400);
  const { data: target } = await admin.from('profiles')
    .select('id, role, display_name, username, email, active').eq('id', body.user_id).maybeSingle();
  if (!target) return json({ error: 'No such account.' }, 404);
  if (target.role !== 'tutor' && target.role !== 'tutee' && target.role !== 'parent') return json({ error: 'Only tutors, tutees and parents can be viewed as.' }, 403);
  if (!target.active) return json({ error: 'That account is deactivated.' }, 400);
  if (!target.email) return json({ error: 'That account has no sign-in address.' }, 400);
  const { data: me } = await admin.from('profiles').select('display_name').eq('id', callerId).maybeSingle();

  const now = Math.floor(Date.now() / 1000);
  const name = target.display_name || target.username || '';
  const { data: log, error: logErr } = await admin.from('impersonation_log').insert({
    admin_id: callerId, target_id: target.id, admin_name: me?.display_name ?? null,
    target_name: name, target_role: target.role,
    started_at: new Date(now * 1000).toISOString(), expires_at: new Date((now + TTL_S) * 1000).toISOString(),
  }).select('id').single();
  if (logErr || !log) return json({ error: 'Could not record the View-as session: ' + (logErr?.message ?? 'unknown') }, 500);

  const token = await sign({
    aud: 'authenticated', role: 'authenticated', iss: ISSUER,
    sub: target.id, email: target.email, phone: '',
    iat: now, exp: now + TTL_S,
    aal: 'aal1', amr: [{ method: 'impersonation', timestamp: now }], is_anonymous: false,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: { display_name: name, role: target.role },
    impersonated_by: callerId, impersonation_id: log.id,
  });
  return json({
    token, expires_at: new Date((now + TTL_S) * 1000).toISOString(), log_id: log.id,
    user: { id: target.id, name, role: target.role === 'tutee' ? 'student' : target.role, email: target.email },
  });
});
