// Account setup links: what create-user and complete-setup share.
//
// A link is PORTAL_URL/#setup=<token>. profiles.setup_token keeps only the
// token's SHA-256, because a tutor can read their tutees' profiles rows and
// the other way round; the token itself exists only in the link. Minting a
// new link replaces the old one.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { esc, isEmail, isSyntheticEmail, PORTAL_URL, sendEmail, TUTEE_EMAIL_DOMAIN } from './reminders.ts';

export const WELCOME_TTL_MS = 7 * 24 * 3600 * 1000;
export const RESET_TTL_MS = 24 * 3600 * 1000;

export async function hashToken(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

const randomToken = () => {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// A password nobody knows, for an account whose owner has not chosen a PIN.
export const randomPassword = () => randomToken() + 'Aa1!';

// The sign-in address of a record-only tutee (020), which nobody reads:
// "Zoë O'Brien" -> zoe-o-brien-k3x9qa@tutees…
export function recordOnlyEmail(name: string): string {
  const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/^-+|-+$/g, '') || 'student';
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('');
  return `${slug}-${suffix}@${TUTEE_EMAIL_DOMAIN}`;
}

export async function mintSetupLink(admin: SupabaseClient, profileId: string, ttlMs: number): Promise<{ link: string; expires: string }> {
  const token = randomToken();
  const expires = new Date(Date.now() + ttlMs).toISOString();
  const { error } = await admin.from('profiles')
    .update({ setup_token: await hashToken(token), setup_token_expires: expires })
    .eq('id', profileId);
  if (error) throw new Error('Could not save the setup link: ' + error.message);
  return { link: PORTAL_URL + '/#setup=' + token, expires };
}

export interface SetupProfile { id: string; role: string; display_name: string | null; username: string | null; email: string | null; active: boolean; record_only?: boolean }

// What the person types on the sign-in card: a tutor's username, a tutee's
// or parent's email address.
export const loginIdentifier = (p: SetupProfile) => (p.role === 'tutor' ? p.username ?? '' : (p.email ?? '').toLowerCase());

// Where a setup link may be mailed: an address proven to be theirs. A tutee's
// sign-in address is one (an admin typed it in); a tutor's is synthetic, so
// only a verified contact email will do. A record-only tutee has none.
export async function setupAddress(admin: SupabaseClient, p: SetupProfile): Promise<string | null> {
  if (p.record_only) return null;
  const { data: prefs } = await admin.from('notification_prefs')
    .select('contact_email, contact_email_verified_at').eq('profile_id', p.id).maybeSingle();
  const contact = (prefs?.contact_email ?? '').trim().toLowerCase();
  if (contact && prefs?.contact_email_verified_at && !isSyntheticEmail(contact)) return contact;
  const login = (p.email ?? '').trim().toLowerCase();
  if ((p.role === 'tutee' || p.role === 'parent') && isEmail(login) && !isSyntheticEmail(login)) return login;
  return null;
}

export async function emailSetupLink(admin: SupabaseClient, p: SetupProfile, to: string, link: string, mode: 'welcome' | 'reset', expires: string) {
  const name = p.display_name || p.username || 'there';
  const login = loginIdentifier(p);
  const howLong = mode === 'welcome' ? '7 days' : '24 hours';
  const subject = mode === 'welcome' ? 'Set up your Peer Prep account' : 'Reset your Peer Prep PIN';
  const intro = mode === 'welcome'
    ? 'An account has been made for you at Peer Prep Academy. Choose your 6-digit PIN to finish setting it up.'
    : 'Someone asked to reset the PIN for your Peer Prep account. If it was you, choose a new one below. If not, ignore this email and your PIN stays as it is.';
  const res = await sendEmail(to, subject,
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1a1a1a;max-width:520px">' +
      '<p>Hi ' + esc(name) + ',</p><p>' + esc(intro) + '</p>' +
      '<p>You sign in with ' + (p.role === 'tutor' ? 'the username' : 'the email') + ' <b>' + esc(login) + '</b> and your PIN.</p>' +
      '<p><a href="' + esc(link) + '" style="display:inline-block;padding:12px 18px;background:#1b4a80;color:#fff;text-decoration:none;border-radius:4px">' +
      (mode === 'welcome' ? 'Set up my account' : 'Choose a new PIN') + '</a></p>' +
      '<p style="font-size:12px;color:#666">The link works for ' + howLong + ' and only once. ' + esc(PORTAL_URL) + '</p></div>',
    'Hi ' + name + ',\n\n' + intro + '\n\nYou sign in with ' + login + ' and your PIN.\n\n' + link +
      '\n\nThe link works for ' + howLong + ' and only once.');
  if (res.ok) await admin.from('profiles').update({ setup_sent_at: new Date().toISOString() }).eq('id', p.id);
  return res;
}

// Six digits, and none of the ones people guess first. index.html has the
// same rule (Component.pinProblem).
export function pinProblem(pin: string): string | null {
  if (!/^\d{6}$/.test(pin)) return 'Your PIN must be exactly 6 digits.';
  const d = pin.split('').map(Number);
  const step = d.slice(1).map((x, i) => x - d[i]);
  if (step.every((s) => s === 0)) return 'That PIN is too easy to guess: all one digit.';
  if (step.every((s) => s === 1) || step.every((s) => s === -1)) return 'That PIN is too easy to guess: a run of digits.';
  if (pin.slice(0, 2).repeat(3) === pin || pin.slice(0, 3).repeat(2) === pin) return 'That PIN is too easy to guess: a repeating pattern.';
  if (['112233', '123321', '654456', '102030', '010203', '147258', '258369', '159753'].includes(pin)) return 'That PIN is too easy to guess.';
  return null;
}
