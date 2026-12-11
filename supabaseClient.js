// The one and only Supabase client.
//
// Two GoTrue clients in one tab share a storage key but not their in-memory
// state, so they race on token refresh and each ignores the other's sign-in.
// dc-runtime re-injects <helmet> scripts into <head>, which made this file's
// predecessor run twice — hence the singleton guard below. Nothing else in the
// app may call createClient(); import this instance instead.
(function () {
  if (window.ppaSupabase) return;

  const cfg = window.PPA_CONFIG || {};

  if (!window.supabase || !window.supabase.createClient) {
    console.error('[ppa] supabase-js must load before supabaseClient.js.');
    return;
  }
  if (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY || cfg.SUPABASE_URL.indexOf('YOUR-PROJECT') >= 0) {
    console.error('[ppa] config.js is missing real Supabase credentials.');
    return;
  }

  // An admin's "View as" (impersonate function, migration 016) lives in this
  // tab's sessionStorage: a 30-minute token whose sub is the person being
  // viewed. The admin's own session stays where supabase-js keeps it
  // (localStorage, 'ppa-auth'), untouched, so leaving is a reload with no
  // sign-in. Other tabs never see the View-as.
  const VIEW_AS_KEY = 'ppa-view-as';
  let viewAs = null;
  try { viewAs = JSON.parse(sessionStorage.getItem(VIEW_AS_KEY) || 'null'); } catch (e) { viewAs = null; }
  const leave = (note) => {
    try {
      if (note) sessionStorage.setItem('ppa-view-as-note', note);
      sessionStorage.removeItem(VIEW_AS_KEY);
    } catch (e) { /* storage is gone; the reload still drops the token */ }
    window.location.replace(window.location.pathname + window.location.search);
  };
  if (viewAs && !(viewAs.token && viewAs.user && viewAs.exp > Date.now() + 5000)) {
    viewAs = null;
    try { sessionStorage.removeItem(VIEW_AS_KEY); sessionStorage.setItem('ppa-view-as-note', 'View as ended: its 30 minutes ran out.'); } catch (e) { /* ignore */ }
  }
  if (viewAs) {
    const token = viewAs.token;
    const client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      accessToken: async () => token,
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'ppa-view-as-auth' }
    });
    const user = { id: viewAs.user.id, email: viewAs.user.email, role: 'authenticated', aud: 'authenticated', user_metadata: { display_name: viewAs.user.name } };
    const session = { access_token: token, token_type: 'bearer', expires_at: Math.floor(viewAs.exp / 1000), user: user };
    const ok = (data) => Promise.resolve({ data: data, error: null });
    const exit = (note) => {
      // Stamp ended_at; keepalive so the reload does not cut it off.
      try {
        fetch(cfg.SUPABASE_URL + '/functions/v1/impersonate', {
          method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json', apikey: cfg.SUPABASE_ANON_KEY },
          body: JSON.stringify({ action: 'end', token: token })
        }).catch(() => {});
      } catch (e) { /* best effort */ }
      leave(note);
    };
    // db.js talks to supabase.auth; with accessToken set that namespace is
    // switched off, so it gets a stand-in that is signed in as the viewed
    // person and cannot sign anyone in or out except by leaving View as.
    client.auth = {
      getSession: () => ok({ session: session }),
      getUser: () => ok({ user: user }),
      refreshSession: () => ok({ session: session, user: user }),
      onAuthStateChange: (cb) => {
        setTimeout(() => cb('INITIAL_SESSION', session), 0);
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
      signOut: () => { exit(''); return ok({}); },
      signInWithPassword: () => Promise.resolve({ data: null, error: { message: 'Leave View as first.' } }),
      setSession: () => Promise.resolve({ data: null, error: { message: 'Leave View as first.' } })
    };
    window.ppaSupabase = client;
    window.ppaViewAs = {
      user: viewAs.user, admin: viewAs.admin || null, exp: viewAs.exp, people: viewAs.people || [],
      exit: () => exit(''),
      // Getting a token for someone else takes the admin's own session, which
      // this tab does not hold while viewing: back to the admin, who asks for
      // the next one straight away.
      switchTo: (id) => {
        try { sessionStorage.setItem('ppa-view-as-next', id); } catch (e) { /* ignore */ }
        exit('');
      }
    };
    setTimeout(() => exit('View as ended: its 30 minutes ran out.'), Math.max(0, viewAs.exp - Date.now()));
    return;
  }

  window.ppaSupabase = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      // Nobody signs in by link any more, but password recovery mails still
      // come back as a token in the URL fragment, and that needs picking up.
      detectSessionInUrl: true,
      storageKey: 'ppa-auth'
    }
  });
})();
