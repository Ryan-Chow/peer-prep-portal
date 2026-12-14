// complete-setup — a person choosing their own PIN.
//
//   { action: 'describe', token }   whose link this is: name, role, what they
//                                   sign in with, and for a tutor the contact
//                                   details already on file
//   { action: 'complete', token, pin, contact_email?, phone?, meeting_link? }
//                                   sets the PIN as the auth password, marks
//                                   pin_set, retires the link. A tutor must
//                                   give a contact email; a new one is
//                                   verified by a one-tap link afterwards
//   { action: 'forgot', identifier } a tutee's or parent's email, or a tutor's username:
//                                   mails a fresh link if the account exists,
//                                   and answers the same either way
//
// 'describe' and 'complete' also work with no token and the caller's own
// bearer token, for someone signed in whose pin_set is still false (an
// account made by hand in the dashboard): the first-login guard.
//
// No sign-in needed otherwise: the token is the authority, it is 256 random
// bits, and only its hash is stored.
//
// Deploy:  supabase functions deploy complete-setup --no-verify-jwt
// Secrets: RESEND_API_KEY, REMINDER_SIGNING_SECRET, PORTAL_URL, REMINDER_FROM,
//          TUTOR_EMAIL_DOMAIN, ALLOWED_ORIGIN

import { cors, json, viewAsClaim } from '../_shared/admin.ts';
import { actionLink, esc, isE164, isEmail, isLink, isSyntheticEmail, PORTAL_URL, sendEmail, serviceClient, signToken } from '../_shared/reminders.ts';
import { emailSetupLink, hashToken, loginIdentifier, mintSetupLink, pinProblem, RESET_TTL_MS, SetupProfile, setupAddress } from '../_shared/setup.ts';

const GENERIC = 'If that account exists, we sent a link to set a new PIN. Check your email.';
const DAY = 24 * 3600;
type Admin = NonNullable<ReturnType<typeof serviceClient>>;
interface Row extends SetupProfile { pin_set: boolean; setup_token_expires: string | null; default_meeting_link: string | null }

async function byToken(admin: Admin, token: string): Promise<Row | 'expired' | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const { data } = await admin.from('profiles')
    .select('id, role, display_name, username, email, active, record_only, pin_set, setup_token_expires, default_meeting_link')
    .eq('setup_token', await hashToken(token)).maybeSingle();
  if (!data) return null;
  if (!data.setup_token_expires || Date.parse(data.setup_token_expires) < Date.now()) return 'expired';
  return data as Row;
}

async function byBearer(admin: Admin, req: Request): Promise<Row | null> {
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!bearer || !bearer.includes('.') || viewAsClaim(bearer)) return null;
  const { data: caller } = await admin.auth.getUser(bearer);
  if (!caller?.user) return null;
  const { data } = await admin.from('profiles')
    .select('id, role, display_name, username, email, active, record_only, pin_set, setup_token_expires, default_meeting_link')
    .eq('id', caller.user.id).maybeSingle();
  return data && data.pin_set === false ? data as Row : null;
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

  if (body.action === 'forgot') return forgot(admin, String(body.identifier ?? ''));

  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const found = token ? await byToken(admin, token) : await byBearer(admin, req);
  if (found === 'expired') return json({ error: 'This setup link has expired. Use "Forgot PIN" on the sign-in page, or ask your tutor or the coordinator for a new one.' }, 410);
  if (!found) return json({ error: token ? 'This setup link is not valid. It may already have been used: try signing in, or use "Forgot PIN".' : 'Nothing to set up for this account.' }, 404);
  const p = found;
  if (!p.active) return json({ error: 'This account has been deactivated. Ask the coordinator.' }, 403);
  if (p.record_only) return json({ error: 'This account has no portal login. Ask the coordinator.' }, 403);
  if (p.role !== 'tutor' && p.role !== 'tutee' && p.role !== 'parent') return json({ error: 'Admin accounts use a password, not a PIN.' }, 400);

  const { data: prefs } = await admin.from('notification_prefs')
    .select('contact_email, contact_email_verified_at, pending_email, phone').eq('profile_id', p.id).maybeSingle();

  if (body.action === 'describe') {
    return json({
      name: p.display_name || p.username || '',
      role: p.role,
      login: loginIdentifier(p),
      contact_email: p.role === 'tutor' ? (prefs?.pending_email || prefs?.contact_email || '') : '',
      phone: p.role === 'tutor' ? (prefs?.phone ?? '') : '',
      meeting_link: p.role === 'tutor' ? (p.default_meeting_link ?? '') : '',
      reset: p.pin_set,
    });
  }
  if (body.action !== 'complete') return json({ error: 'Unknown action.' }, 400);

  const pin = String(body.pin ?? '');
  const problem = pinProblem(pin);
  if (problem) return json({ error: problem, field: 'pin' }, 400);

  let contact = '', phone = '', link = '';
  if (p.role === 'tutor') {
    contact = String(body.contact_email ?? '').trim().toLowerCase();
    if (!isEmail(contact)) return json({ error: 'Enter the email address you read, for session invites and reminders.', field: 'contact' }, 400);
    if (isSyntheticEmail(contact)) return json({ error: 'That is your sign-in username, not an inbox. Use an address you read.', field: 'contact' }, 400);
    phone = String(body.phone ?? '').replace(/[\s().-]/g, '');
    if (phone && !isE164(phone)) return json({ error: 'Enter the phone number with + and the country code, like +14155550123.', field: 'phone' }, 400);
    link = String(body.meeting_link ?? '').trim();
    if (link && !isLink(link)) return json({ error: 'The meeting link must be a plain https:// link, like your Zoom room.', field: 'link' }, 400);
  }

  const { error: authErr } = await admin.auth.admin.updateUserById(p.id, { password: pin });
  if (authErr) return json({ error: authErr.message ?? 'Could not set your PIN.' }, 400);

  const patch: Record<string, unknown> = { pin_set: true, setup_token: null, setup_token_expires: null };
  if (p.role === 'tutor') patch.default_meeting_link = link || p.default_meeting_link || null;
  const { error: profErr } = await admin.from('profiles').update(patch).eq('id', p.id);
  if (profErr) return json({ error: 'Your PIN is set, but finishing setup failed: ' + profErr.message }, 500);

  let verifySent: string | null = null;
  if (p.role === 'tutor') {
    const prefsPatch: Record<string, unknown> = {};
    if (phone) prefsPatch.phone = phone;
    const current = (prefs?.contact_email ?? '').toLowerCase();
    const proven = current === contact && !!prefs?.contact_email_verified_at;
    if (!proven) {
      // Mail goes only to an address its owner has opened a link from. With
      // nothing on file yet, the new address is the contact email at once,
      // unverified; with a verified one on file, that one keeps working until
      // the link is used. Either way the link below is what verifies it.
      if (!current || !prefs?.contact_email_verified_at) { prefsPatch.contact_email = contact; prefsPatch.contact_email_verified_at = null; }
      prefsPatch.pending_email = contact;
      prefsPatch.pending_email_sent_at = new Date().toISOString();
    }
    if (Object.keys(prefsPatch).length) {
      const { error } = await admin.from('notification_prefs').update(prefsPatch).eq('profile_id', p.id);
      if (error) console.error('[complete-setup] prefs', error.message);
    }
    if (!proven) {
      const t = await signToken({ a: 'verify', p: p.id, m: contact, e: Math.floor(Date.now() / 1000) + DAY });
      if (t) {
        const name = p.display_name || p.username || 'there';
        const l = actionLink(t);
        const res = await sendEmail(contact, 'Confirm your email for Peer Prep',
          '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1a1a1a;max-width:520px">' +
            '<p>Hi ' + esc(name) + ',</p><p>One tap to confirm this is your address. Session invites, reminders and confirmation requests come here once it is confirmed.</p>' +
            '<p><a href="' + esc(l) + '" style="display:inline-block;padding:12px 18px;background:#1b4a80;color:#fff;text-decoration:none;border-radius:4px">Confirm my email</a></p>' +
            '<p style="font-size:12px;color:#666">The link works for 24 hours. ' + esc(PORTAL_URL) + '</p></div>',
          'Hi ' + name + ',\n\nConfirm this is your address for Peer Prep session invites and reminders:\n' + l + '\n\nThe link works for 24 hours.');
        if (res.ok) verifySent = contact;
        else console.error('[complete-setup] verify mail', res.error);
      }
    }
  }

  // The browser signs in with this and the PIN it just sent.
  return json({ ok: true, email: p.email, role: p.role, verify_sent_to: verifySent });
});

// Always the same answer, after the same work, whether or not the account
// exists, so this cannot be used to find out who has one.
async function forgot(admin: Admin, identifier: string): Promise<Response> {
  const id = identifier.trim().toLowerCase();
  if (!id || id.length > 254) return json({ error: 'Enter your email or username.' }, 400);
  try {
    const q = admin.from('profiles').select('id, role, display_name, username, email, active, record_only, setup_sent_at');
    const { data } = id.includes('@')
      ? await q.eq('email', id).in('role', ['tutee', 'parent']).maybeSingle()
      : await q.eq('username', id).eq('role', 'tutor').maybeSingle();
    if (data && data.active && !(data.setup_sent_at && Date.now() - Date.parse(data.setup_sent_at) < 60000)) {
      const to = await setupAddress(admin, data as SetupProfile);
      if (to) {
        const { link, expires } = await mintSetupLink(admin, data.id, RESET_TTL_MS);
        const res = await emailSetupLink(admin, data as SetupProfile, to, link, 'reset', expires);
        if (!res.ok) console.error('[complete-setup] forgot', data.id, res.error);
      }
    }
  } catch (e) {
    console.error('[complete-setup] forgot', e);
  }
  return json({ ok: true, message: GENERIC });
}
