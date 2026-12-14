// update-user — admin-only edits to an existing account.
//
// Everything on the Users tab's Edit dialog, plus Deactivate / Reactivate:
//   display_name   profiles, and the auth metadata the trigger copied it from
//   email          tutees and parents: the address they sign in with
//   username       tutors: the username, and the synthetic address it expands to
//   default_meeting_link  tutors: their own Zoom / Meet room ('' clears it),
//                  copied onto sessions booked without a link
//   bio            tutors: a few lines for the drop-in "You're matched" email
//                  (019, 600 characters, '' clears it)
//   tutor_id       tutees: '' unlinks, a tutor's id links (one tutor per tutee)
//   tutee_ids      tutors: the complete list of their tutees
//   contact_email  where reminders go ('' clears it). An admin typing it in
//                  vouches for it, as for a tutee's login, so it is verified
//   record_only    tutees (020): true makes them a student kept for sessions
//                  and billing only, allowed until they have set a PIN; their
//                  address is replaced by a synthetic one and any setup link
//                  stops working. false needs a real email in the same call
//                  and mails them a welcome setup link, so it answers with
//                  emailed_to, setup_link and maybe a warning
//   active         false bans the account in auth and marks the profile; true
//                  undoes both
// Fields left out are left alone. There is no PIN here: an admin never sets
// one. "Reset PIN" is create-user's send_setup, which mails a setup link.
//
// Deploy:  supabase functions deploy update-user
// Secrets: TUTOR_EMAIL_DOMAIN, TUTEE_EMAIL_DOMAIN, ALLOWED_ORIGIN, and for the
//          welcome email RESEND_API_KEY, PORTAL_URL, REMINDER_FROM
//          (SUPABASE_* are injected)

import { isUuid, json, loadTarget, requireAdmin, TUTOR_EMAIL_DOMAIN } from '../_shared/admin.ts';
import { isLink, isSyntheticEmail } from '../_shared/reminders.ts';
import { emailSetupLink, mintSetupLink, randomPassword, recordOnlyEmail, SetupProfile, WELCOME_TTL_MS } from '../_shared/setup.ts';

// Long enough to mean "until someone lifts it". Supabase has no permanent ban,
// only a duration, and 'none' is how a ban is lifted.
const BAN_FOREVER = '876000h';

Deno.serve(async (req: Request): Promise<Response> => {
  const call = await requireAdmin(req);
  if (call instanceof Response) return call;
  const { admin, callerId, body } = call;

  const target = await loadTarget(admin, callerId, body.user_id);
  if (target instanceof Response) return target;

  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
  const authPatch: Record<string, unknown> = {};
  const meta: Record<string, unknown> = {};
  const profilePatch: Record<string, unknown> = {};

  // ---- validate everything before writing anything ----

  if (has('display_name')) {
    const name = String(body.display_name ?? '').trim();
    if (!name) return json({ error: 'A display name is required.' }, 400);
    if (name.length > 80) return json({ error: 'Keep the name under 80 characters.' }, 400);
    profilePatch.display_name = name;
    meta.display_name = name;
  }

  if (has('record_only')) {
    if (typeof body.record_only !== 'boolean') return json({ error: 'record_only must be true or false.' }, 400);
    if (target.role !== 'tutee') return json({ error: 'Only a tutee can be record only.' }, 400);
  }
  const recordOnly = has('record_only') ? body.record_only as boolean : target.record_only;
  const upgrading = target.record_only && !recordOnly;
  const downgrading = !target.record_only && recordOnly;
  if (recordOnly && (has('email') || String(body.contact_email ?? '').trim())) {
    return json({ error: 'A record-only student has no email. Turn off Record only to add one.' }, 400);
  }
  if (downgrading) {
    if (target.pin_set) return json({ error: 'They have already set a PIN and use the portal, so they cannot be made record only. Deactivate the account instead.' }, 409);
    // Whatever could still let them in goes: the address, the password, and
    // the link in their inbox.
    const email = recordOnlyEmail(String(profilePatch.display_name ?? target.display_name ?? ''));
    Object.assign(authPatch, { email, email_confirm: true, password: randomPassword() });
    Object.assign(profilePatch, { email, record_only: true, setup_token: null, setup_token_expires: null, setup_sent_at: null });
    meta.record_only = true;
  }
  if (upgrading) {
    if (!String(body.email ?? '').trim()) return json({ error: 'Add an email to give them portal access: it is how they sign in and where their invite goes.' }, 400);
    if (!(has('active') ? body.active === true : target.active)) return json({ error: 'That account is deactivated. Reactivate it first.' }, 400);
    profilePatch.record_only = false;
    meta.record_only = false;
  }

  if (has('email')) {
    if (target.role !== 'tutee' && target.role !== 'parent') return json({ error: 'Only tutees and parents sign in with an email address.' }, 400);
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'A valid email is required.' }, 400);
    if (isSyntheticEmail(email)) return json({ error: 'That is a made-up sign-in address, not an inbox. Use an address they read.' }, 400);
    if (email !== (target.email ?? '').toLowerCase()) {
      authPatch.email = email;
      authPatch.email_confirm = true;
      profilePatch.email = email;
    }
  }

  if (has('username')) {
    if (target.role !== 'tutor') return json({ error: 'Only a tutor signs in with a username.' }, 400);
    const username = String(body.username ?? '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,32}$/.test(username)) {
      return json({ error: 'Username must be 2–32 characters: letters, digits, dot, dash or underscore.' }, 400);
    }
    if (username !== (target.username ?? '')) {
      const { data: clash } = await admin.from('profiles').select('id').eq('username', username).maybeSingle();
      if (clash && clash.id !== target.id) return json({ error: 'That username is already taken.' }, 409);
      // The login screen expands a bare username to this address, so the two
      // have to move together or the tutor cannot sign in.
      const email = `${username}@${TUTOR_EMAIL_DOMAIN}`;
      authPatch.email = email;
      authPatch.email_confirm = true;
      meta.username = username;
      profilePatch.username = username;
      profilePatch.email = email;
    }
  }

  if (has('pin')) return json({ error: 'Admins no longer set PINs. Use Reset PIN to email them a link to choose one.' }, 400);

  if (has('default_meeting_link')) {
    if (target.role !== 'tutor') return json({ error: 'Only a tutor has a default meeting link.' }, 400);
    const link = String(body.default_meeting_link ?? '').trim();
    if (link && !isLink(link)) return json({ error: 'The meeting link must be a plain https:// link.' }, 400);
    profilePatch.default_meeting_link = link || null;
  }

  if (has('bio')) {
    if (target.role !== 'tutor') return json({ error: 'Only a tutor has a bio.' }, 400);
    const bio = String(body.bio ?? '').trim();
    if (bio.length > 600) return json({ error: 'Keep the bio under 600 characters.' }, 400);
    profilePatch.bio = bio || null;
  }

  if (has('active')) {
    if (typeof body.active !== 'boolean') return json({ error: 'active must be true or false.' }, 400);
    if (body.active !== target.active) {
      authPatch.ban_duration = body.active ? 'none' : BAN_FOREVER;
      profilePatch.active = body.active;
    }
  }

  let contactEmail: string | null | undefined;
  if (has('contact_email')) {
    const c = String(body.contact_email ?? '').trim().toLowerCase();
    if (c && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c)) return json({ error: 'Enter a valid contact email, or leave it blank.' }, 400);
    if (isSyntheticEmail(c)) {
      return json({ error: 'That is a made-up sign-in address, not an inbox. Use an address they read.' }, 400);
    }
    contactEmail = c || null;
  }

  // A record-only student had none, so the new sign-in address becomes it, as
  // for a new tutee; made record only, they lose it.
  if (upgrading && !contactEmail) contactEmail = String(body.email).trim().toLowerCase();
  if (downgrading) contactEmail = null;

  let tutorLink: string | null | undefined;
  if (has('tutor_id')) {
    if (target.role !== 'tutee') return json({ error: 'Only a tutee has a tutor.' }, 400);
    const tid = String(body.tutor_id ?? '').trim();
    if (tid && !isUuid(tid)) return json({ error: 'That tutor id is not valid.' }, 400);
    if (tid) {
      const { data: tutor } = await admin.from('profiles').select('role, active').eq('id', tid).maybeSingle();
      if (!tutor || tutor.role !== 'tutor') return json({ error: 'No such tutor.' }, 404);
      if (tutor.active === false) return json({ error: 'That tutor is deactivated.' }, 400);
    }
    tutorLink = tid || null;
  }

  let tuteeList: string[] | undefined;
  if (has('tutee_ids')) {
    if (target.role !== 'tutor') return json({ error: 'Only a tutor has tutees.' }, 400);
    if (!Array.isArray(body.tutee_ids) || !body.tutee_ids.every(isUuid)) {
      return json({ error: 'tutee_ids must be a list of ids.' }, 400);
    }
    tuteeList = Array.from(new Set(body.tutee_ids as string[]));
    if (tuteeList.length) {
      const { data: rows, error } = await admin.from('profiles').select('id, role').in('id', tuteeList);
      if (error) return json({ error: 'Could not check those tutees.' }, 500);
      if ((rows ?? []).length !== tuteeList.length || (rows ?? []).some((r) => r.role !== 'tutee')) {
        return json({ error: 'Every id in tutee_ids must be a tutee.' }, 400);
      }
    }
  }

  // ---- write: auth first, so a refused address leaves the profile as it was ----

  if (Object.keys(meta).length) authPatch.user_metadata = meta;
  if (Object.keys(authPatch).length) {
    const { error } = await admin.auth.admin.updateUserById(target.id, authPatch);
    if (error) {
      const message = error.message ?? 'Could not update the account.';
      const duplicate = /already|registered|exists|duplicate/i.test(message);
      return json({ error: duplicate ? 'That address is already used by another account.' : message }, duplicate ? 409 : 400);
    }
  }

  if (Object.keys(profilePatch).length) {
    const { error } = await admin.from('profiles').update(profilePatch).eq('id', target.id);
    if (error) return json({ error: 'The sign-in details changed but the profile did not: ' + error.message }, 500);
  }

  // A tutee or parent whose reminders went to their old login address follows it to
  // the new one; a separate address they chose stays put.
  if (profilePatch.email && (target.role === 'tutee' || target.role === 'parent') && contactEmail === undefined) {
    const { error } = await admin.from('notification_prefs')
      .update({ contact_email: profilePatch.email, contact_email_verified_at: new Date().toISOString() })
      .eq('profile_id', target.id).eq('contact_email', (target.email ?? '').toLowerCase());
    if (error) return json({ error: 'Saved, but moving their reminder address failed: ' + error.message }, 500);
  }

  if (contactEmail !== undefined) {
    const { error } = await admin.from('notification_prefs').update({
      contact_email: contactEmail,
      contact_email_verified_at: contactEmail ? new Date().toISOString() : null,
      pending_email: null, pending_email_sent_at: null,
    }).eq('profile_id', target.id);
    if (error) return json({ error: 'Saved, but the contact email did not: ' + error.message }, 500);
  }

  // tutor_tutees has a unique index on tutee_id, so a tutee is moved by
  // deleting their one link before writing the new one.
  if (tutorLink !== undefined) {
    const del = await admin.from('tutor_tutees').delete().eq('tutee_id', target.id);
    if (del.error) return json({ error: 'Saved, but unlinking the old tutor failed: ' + del.error.message }, 500);
    if (tutorLink) {
      const ins = await admin.from('tutor_tutees').insert({ tutor_id: tutorLink, tutee_id: target.id });
      if (ins.error) return json({ error: 'Saved, but linking the tutor failed: ' + ins.error.message }, 500);
    }
  }

  if (tuteeList !== undefined) {
    const { data: current, error } = await admin.from('tutor_tutees').select('tutee_id').eq('tutor_id', target.id);
    if (error) return json({ error: 'Saved, but reading their tutees failed: ' + error.message }, 500);
    const had = new Set((current ?? []).map((r) => r.tutee_id as string));
    const want = new Set(tuteeList);
    const drop = [...had].filter((id) => !want.has(id));
    const add = [...want].filter((id) => !had.has(id));
    if (drop.length) {
      const res = await admin.from('tutor_tutees').delete().eq('tutor_id', target.id).in('tutee_id', drop);
      if (res.error) return json({ error: 'Saved, but unlinking tutees failed: ' + res.error.message }, 500);
    }
    if (add.length) {
      // Taking a tutee means taking them from whoever had them.
      const res = await admin.from('tutor_tutees').delete().in('tutee_id', add);
      if (res.error) return json({ error: 'Saved, but moving tutees failed: ' + res.error.message }, 500);
      const ins = await admin.from('tutor_tutees').insert(add.map((tutee_id) => ({ tutor_id: target.id, tutee_id })));
      if (ins.error) return json({ error: 'Saved, but linking tutees failed: ' + ins.error.message }, 500);
    }
  }

  // What was queued or recorded for them while they had an address. Their
  // invites go too, so an upgrade later starts them afresh.
  if (downgrading) {
    const [rem, inv] = await Promise.all([
      admin.from('session_reminders').delete().eq('recipient_id', target.id).in('status', ['pending', 'failed']),
      admin.from('session_invites').delete().eq('recipient_id', target.id),
    ]);
    const failed = rem.error ?? inv.error;
    if (failed) return json({ error: 'Saved, but clearing their queued mail failed: ' + failed.message }, 500);
  }

  if (upgrading) {
    const out: Record<string, unknown> = { id: target.id, setup_link: null, expires: null, emailed_to: null };
    try {
      const email = String(body.email).trim().toLowerCase();
      const { link, expires } = await mintSetupLink(admin, target.id, WELCOME_TTL_MS);
      Object.assign(out, { setup_link: link, expires });
      const p: SetupProfile = { ...target, ...profilePatch, email, record_only: false };
      const res = await emailSetupLink(admin, p, email, link, 'welcome', expires);
      if (res.ok) out.emailed_to = email;
      else out.warning = 'Saved, but the invite email did not send (' + (res.error ?? 'unknown error') + '). Use Resend invite or Copy setup link.';
    } catch (e) {
      out.warning = 'Saved, but no invite was sent (' + (e instanceof Error ? e.message : String(e)) + '). Use Resend invite.';
    }
    return json(out, out.warning ? 207 : 200);
  }

  return json({ id: target.id }, 200);
});
