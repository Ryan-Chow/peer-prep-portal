// create-user — admin-only account creation, and setup links.
//
// An admin never sets a PIN. A new account gets a random password nobody
// knows and pin_set = false, and the person chooses their own PIN through a
// setup link (#setup=<token>, handled by complete-setup).
//
//   { kind, display_name, username | email, contact_email?, tutor_id?,
//     default_meeting_link?, tutee_ids?, record_only? }
//                                    create; the link is emailed when there
//                                    is an address for it, and returned
//                                    either way so it can be copied. kind is
//                                    tutor, tutee or parent; a parent signs
//                                    in with their email like a tutee, and
//                                    tutee_ids links their children.
//                                    record_only: true (tutees, 020) makes a
//                                    student kept for sessions and billing
//                                    only: no email is needed or used, and no
//                                    setup link is made
//   { action: 'send_setup', user_id, reset? }
//                                    email a fresh link ("Resend invite", or
//                                    "Reset PIN" with reset: true)
//   { action: 'setup_link', user_id } a fresh link, not emailed ("Copy setup
//                                    link"); the one in their inbox stops
//                                    working
//
// Deploy:  supabase functions deploy create-user
// Secrets: TUTOR_EMAIL_DOMAIN, ALLOWED_ORIGIN, RESEND_API_KEY, PORTAL_URL,
//          REMINDER_FROM, TUTEE_EMAIL_DOMAIN  (SUPABASE_* are injected)

import { isUuid, json, loadTarget, requireAdmin, TUTOR_EMAIL_DOMAIN } from '../_shared/admin.ts';
import { isLink, isSyntheticEmail } from '../_shared/reminders.ts';
import { emailSetupLink, mintSetupLink, randomPassword, recordOnlyEmail, RESET_TTL_MS, SetupProfile, setupAddress, WELCOME_TTL_MS } from '../_shared/setup.ts';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

Deno.serve(async (req: Request): Promise<Response> => {
  const call = await requireAdmin(req);
  if (call instanceof Response) return call;
  const { admin, callerId, body } = call;

  if (body.action === 'send_setup' || body.action === 'setup_link') {
    const target = await loadTarget(admin, callerId, body.user_id);
    if (target instanceof Response) return target;
    if (target.role !== 'tutor' && target.role !== 'tutee' && target.role !== 'parent') return json({ error: 'Only tutors, tutees and parents sign in with a PIN.' }, 400);
    if (!target.active) return json({ error: 'That account is deactivated. Reactivate it first.' }, 400);
    if (target.record_only) return json({ error: 'This student is record only: they have no email and no portal login. Add an email under Edit to give them access.' }, 400);
    const p = target as SetupProfile;
    if (body.action === 'setup_link') {
      const { link, expires } = await mintSetupLink(admin, p.id, WELCOME_TTL_MS);
      return json({ id: p.id, setup_link: link, expires });
    }
    const to = await setupAddress(admin, p);
    if (!to) {
      return json({ error: p.role === 'tutor'
        ? 'This tutor has no confirmed contact email, so there is nowhere to send it. Use Copy setup link and text it to them.'
        : 'This account has no email address to send it to.' }, 400);
    }
    const reset = body.reset === true;
    const { link, expires } = await mintSetupLink(admin, p.id, reset ? RESET_TTL_MS : WELCOME_TTL_MS);
    const res = await emailSetupLink(admin, p, to, link, reset ? 'reset' : 'welcome', expires);
    if (!res.ok) return json({ error: res.error ?? 'Could not send the email.' }, 502);
    return json({ id: p.id, emailed_to: to, expires });
  }

  const kind = body.kind;
  const displayName = String(body.display_name ?? '').trim();
  if (kind !== 'tutor' && kind !== 'tutee' && kind !== 'parent') return json({ error: 'kind must be "tutor", "tutee" or "parent".' }, 400);
  if (!displayName) return json({ error: 'A display name is required.' }, 400);
  if (displayName.length > 80) return json({ error: 'Keep the name under 80 characters.' }, 400);

  if (body.record_only !== undefined && typeof body.record_only !== 'boolean') return json({ error: 'record_only must be true or false.' }, 400);
  const recordOnly = body.record_only === true;
  if (recordOnly && kind !== 'tutee') return json({ error: 'Only a tutee can be record only.' }, 400);

  let email: string;
  let username: string | null = null;
  // Where a tutor's mail goes. Their sign-in address is synthetic, so this is
  // the only real one, and it is optional: without it the admin copies the
  // setup link and sends it some other way. A tutee's sign-in address is a
  // real inbox and is copied to their contact email by a trigger (013).
  let contactEmail = '';
  let meetingLink = '';

  if (kind === 'tutor') {
    username = String(body.username ?? '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,32}$/.test(username)) {
      return json({ error: 'Username must be 2–32 characters: letters, digits, dot, dash or underscore.' }, 400);
    }
    email = `${username}@${TUTOR_EMAIL_DOMAIN}`;
    contactEmail = String(body.contact_email ?? '').trim().toLowerCase();
    if (contactEmail && !EMAIL_RE.test(contactEmail)) return json({ error: 'Enter a valid contact email, or leave it blank.' }, 400);
    if (isSyntheticEmail(contactEmail)) {
      return json({ error: 'That is a made-up sign-in address, not an inbox. Use an address they read.' }, 400);
    }
    meetingLink = String(body.default_meeting_link ?? '').trim();
    if (meetingLink && !isLink(meetingLink)) return json({ error: 'The meeting link must be a plain https:// link.' }, 400);
  } else if (recordOnly) {
    email = recordOnlyEmail(displayName);
  } else {
    email = String(body.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ error: 'A valid email is required: it is how they sign in and where their invite goes.' }, 400);
    if (isSyntheticEmail(email)) return json({ error: 'That is a made-up sign-in address, not an inbox. Use an address they read.' }, 400);
  }
  if (body.tutor_id !== undefined && body.tutor_id !== '' && !isUuid(body.tutor_id)) return json({ error: 'That tutor id is not valid.' }, 400);

  // A parent's children, checked before the account exists so a bad list
  // creates nothing.
  let kids: string[] = [];
  if (kind === 'parent' && body.tutee_ids !== undefined) {
    if (!Array.isArray(body.tutee_ids) || !body.tutee_ids.every(isUuid)) return json({ error: 'tutee_ids must be a list of ids.' }, 400);
    kids = Array.from(new Set(body.tutee_ids as string[]));
    if (kids.length) {
      const { data: rows, error } = await admin.from('profiles').select('id, role').in('id', kids);
      if (error) return json({ error: 'Could not check those tutees.' }, 500);
      if ((rows ?? []).length !== kids.length || (rows ?? []).some((r) => r.role !== 'tutee')) {
        return json({ error: 'Every id in tutee_ids must be a tutee.' }, 400);
      }
    }
  }

  // email_confirm skips Supabase's own verification mail: the admin vouched
  // for the address, and the setup link below is the welcome.
  const { data: created, error: createErr } = await admin.auth.admin.createUser({
    email,
    password: randomPassword(),
    email_confirm: true,
    user_metadata: { username, display_name: displayName, role: kind, ...(recordOnly ? { record_only: true } : {}) },
  });
  if (createErr || !created?.user) {
    const message = createErr?.message ?? 'Could not create the account.';
    const duplicate = /already|registered|exists|duplicate/i.test(message);
    return json(
      { error: duplicate ? `That ${kind === 'tutor' ? 'username' : 'email'} is already taken.` : message },
      duplicate ? 409 : 400,
    );
  }

  const id = created.user.id;
  const warnings: string[] = [];

  // The profiles row is written by on_auth_user_created with pin_set false
  // (015), and its notification_prefs row by profiles_make_prefs (013). For a
  // record-only tutee the same two set the flag and leave the contact email
  // blank (020).
  if (contactEmail) {
    const { error } = await admin.from('notification_prefs')
      .update({ contact_email: contactEmail, contact_email_verified_at: new Date().toISOString() })
      .eq('profile_id', id);
    if (error) warnings.push('the contact email did not save: ' + error.message);
  }
  if (meetingLink) {
    const { error } = await admin.from('profiles').update({ default_meeting_link: meetingLink }).eq('id', id);
    if (error) warnings.push('the meeting link did not save: ' + error.message);
  }
  if (kids.length) {
    const { error } = await admin.from('parent_tutees').insert(kids.map((tutee_id) => ({ parent_id: id, tutee_id })));
    if (error) warnings.push('linking their children failed: ' + error.message);
  }
  if (kind === 'tutee' && body.tutor_id) {
    const { error } = await admin.from('tutor_tutees').insert({ tutor_id: body.tutor_id, tutee_id: id });
    if (error) warnings.push('linking the tutor failed: ' + error.message);
  }

  if (recordOnly) {
    const { data: made, error } = await admin.from('profiles').select('id, role, display_name, active, pin_set, record_only').eq('id', id).maybeSingle();
    if (error || !made?.record_only) warnings.push('it is not marked record only: run migration 020, then delete it and try again');
    const out: Record<string, unknown> = { id, profile: made, setup_link: null, expires: null, emailed_to: null };
    if (warnings.length) out.warning = 'Account created, but ' + warnings.join('; ') + '.';
    return json(out, warnings.length ? 207 : 201);
  }

  const { data: prof } = await admin.from('profiles').select('id, role, display_name, username, email, active').eq('id', id).maybeSingle();
  const p = (prof ?? { id, role: kind, display_name: displayName, username, email, active: true }) as SetupProfile;
  let link = '', expires = '', emailedTo: string | null = null;
  try {
    ({ link, expires } = await mintSetupLink(admin, id, WELCOME_TTL_MS));
    const to = await setupAddress(admin, p);
    if (to) {
      const res = await emailSetupLink(admin, p, to, link, 'welcome', expires);
      if (res.ok) emailedTo = to;
      else warnings.push('the invite email did not send (' + (res.error ?? 'unknown error') + '); copy the setup link instead');
    }
  } catch (e) {
    warnings.push(e instanceof Error ? e.message : String(e));
  }

  const out: Record<string, unknown> = { id, setup_link: link || null, expires: expires || null, emailed_to: emailedTo };
  if (warnings.length) out.warning = 'Account created, but ' + warnings.join('; ') + '.';
  return json(out, warnings.length ? 207 : 201);
});
