// The public drop-in booking widget (migration 019). Plain DOM, no
// framework, so the marketing site (peerprepacademy.com/book) and the
// portal's signed-out #book can both load this one file:
//
//   PpaGuestBook.mount(element, {
//     functionsUrl: 'https://<project>.supabase.co/functions/v1',
//     apiKey: '<publishable key>',
//     turnstileSiteKey: '<Turnstile site key>',
//     priceCents: 2999,               // until guest-book's config answers
//   });
//
// Guests have no account. The widget talks only to the guest-book,
// guest-cancel and guest-checkout functions. With ?b=<token> in the URL (the
// link in every guest email) it shows that booking instead: its status, Pay,
// and Cancel.
(function () {
  if (window.PpaGuestBook) return;
  var TZ = 'America/Los_Angeles';
  var DAY_MS = 86400000;
  var SUBJECTS = ['SAT Math', 'SAT Reading & Writing', 'Algebra 1', 'Geometry', 'Algebra 2', 'Precalc', 'Calculus', 'Physics', 'Other'];

  // ---- Pacific wall clock <-> instants --------------------------------------
  var partsFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  function ptParts(ms) {
    var o = {};
    partsFmt.formatToParts(new Date(ms)).forEach(function (p) { o[p.type] = p.value; });
    return { y: +o.year, m: +o.month, d: +o.day, min: (+o.hour % 24) * 60 + +o.minute };
  }
  // The instant a Pacific date and minute-of-day names, across DST.
  function ptInstant(day, min) {
    var want = Date.UTC(day.y, day.m - 1, day.d, 0, min), t = want;
    for (var i = 0; i < 3; i++) {
      var p = ptParts(t);
      t += want - Date.UTC(p.y, p.m - 1, p.d, 0, p.min);
    }
    return t;
  }
  function addDays(day, n) {
    var d = new Date(Date.UTC(day.y, day.m - 1, day.d + n));
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
  }
  function dayLabel(day) {
    var d = new Date(Date.UTC(day.y, day.m - 1, day.d, 12));
    return {
      dow: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
      date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
      long: d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
    };
  }
  function minText(min) {
    var h = Math.floor(min / 60) % 24, m = min % 60;
    return (h % 12 || 12) + (m ? ':' + (m < 10 ? '0' : '') + m : '') + (h < 12 ? ' AM' : ' PM');
  }
  function money(c) { return '$' + (c / 100).toFixed(2); }
  function lenText(slots) { var m = slots * 30; return m < 60 ? m + ' min' : (m / 60) + (m === 60 ? ' hour' : ' hours'); }

  // ---- tiny DOM helper --------------------------------------------------------
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') el.textContent = v;
      else if (k === 'className') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      (Array.isArray(c) ? c : [c]).forEach(function (x) { if (x != null && x !== false) el.appendChild(typeof x === 'string' ? document.createTextNode(x) : x); });
    }
    return el;
  }

  var CSS = [
    '.gb{--gb-ink:#1d1f20;--gb-muted:#5d6670;--gb-line:#d9e1e8;--gb-accent:#34506e;--gb-go:#2e7d4f;--gb-sel:#ef9a3a;--gb-open:#eef5f0;--gb-bg:#fff;',
    'font-family:Barlow,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--gb-ink);font-size:15px;line-height:1.45}',
    '.gb *{box-sizing:border-box}',
    '.gb-wrap{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:24px;align-items:start}',
    '@media (max-width:860px){.gb-wrap{grid-template-columns:minmax(0,1fr)}}',
    '.gb-card{background:var(--gb-bg);border:1px solid var(--gb-line);border-radius:12px;padding:16px;min-width:0}',
    '.gb-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap}',
    '.gb-head b{font-size:16px}',
    '.gb-nav{display:flex;gap:6px}',
    '.gb-btn{font:inherit;border:1px solid var(--gb-accent);background:#fff;color:var(--gb-accent);border-radius:8px;padding:7px 12px;cursor:pointer}',
    '.gb-btn:disabled{opacity:.4;cursor:default}',
    '.gb-btn-primary{background:var(--gb-go);border-color:var(--gb-go);color:#fff;font-weight:600;padding:11px 16px;width:100%;font-size:16px}',
    '.gb-btn-danger{border-color:#a33;color:#a33}',
    '.gb-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}',
    '.gb-grid{display:grid;grid-template-columns:56px repeat(7,minmax(64px,1fr));min-width:540px;user-select:none;-webkit-user-select:none;touch-action:pan-y}',
    '.gb-dayh{text-align:center;font-size:13px;padding:4px 2px 6px;color:var(--gb-muted)}',
    '.gb-dayh b{display:block;color:var(--gb-ink);font-size:14px}',
    '.gb-time{font-size:11px;color:var(--gb-muted);text-align:right;padding-right:6px;transform:translateY(-7px)}',
    '.gb-cell{height:26px;border:0;border-top:1px solid var(--gb-line);border-left:1px solid var(--gb-line);background:var(--gb-open);padding:0;margin:0;cursor:pointer;font:inherit;font-size:11px;color:#fff}',
    '.gb-cell.gb-hr{border-top-color:#b9c7d3}',
    '.gb-cell:hover:not(:disabled){background:#d4e8da}',
    '.gb-cell:disabled{background:repeating-linear-gradient(135deg,#f4f5f6 0 6px,#eceef0 6px 12px);cursor:not-allowed}',
    '.gb-cell.gb-on{background:var(--gb-sel)}',
    '.gb-cell:focus-visible{outline:2px solid var(--gb-accent);outline-offset:-2px}',
    '.gb-legend{display:flex;gap:14px;font-size:12px;color:var(--gb-muted);margin-top:8px;flex-wrap:wrap}',
    '.gb-legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:5px;vertical-align:-2px}',
    '.gb-pick{border-radius:10px;background:#fff7ee;border:1px solid #f3d3a8;padding:10px 12px;margin-bottom:12px}',
    '.gb-pick-none{background:#f6f8fa;border-color:var(--gb-line);color:var(--gb-muted)}',
    '.gb-total{font-size:22px;font-weight:700;margin-top:2px}',
    '.gb-lens{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}',
    '.gb-len{font:inherit;font-size:13px;border:1px solid var(--gb-line);background:#fff;border-radius:999px;padding:4px 10px;cursor:pointer}',
    '.gb-len.gb-on{background:var(--gb-accent);border-color:var(--gb-accent);color:#fff}',
    '.gb-len:disabled{opacity:.35;cursor:default}',
    '.gb-f{display:block;margin-bottom:10px}',
    '.gb-f span{display:block;font-size:13px;font-weight:600;margin-bottom:3px}',
    '.gb-f em{font-weight:400;font-style:normal;color:var(--gb-muted)}',
    '.gb-in{font:inherit;width:100%;border:1px solid #c5ced6;border-radius:8px;padding:8px 10px;background:#fff;color:var(--gb-ink)}',
    '.gb-in:focus{outline:2px solid #9bbad6;border-color:var(--gb-accent)}',
    'textarea.gb-in{min-height:76px;resize:vertical}',
    '.gb-err{color:#a33;font-size:14px;margin:8px 0}',
    '.gb-note{font-size:13px;color:var(--gb-muted);margin:8px 0 0}',
    '.gb-done{max-width:560px;margin:0 auto;text-align:center;padding:28px 20px}',
    '.gb-done h2{margin:6px 0 8px;font-size:24px}',
    '.gb-tick{width:48px;height:48px;border-radius:50%;background:var(--gb-go);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:26px}',
    '.gb-rows{text-align:left;margin:14px auto;border-collapse:collapse}',
    '.gb-rows td{padding:4px 12px 4px 0;vertical-align:top}',
    '.gb-rows td:first-child{color:var(--gb-muted)}',
    '.gb-banner{border-radius:10px;padding:10px 12px;margin-bottom:12px;background:#eef5f0;border:1px solid #bfd9c7}',
    '.gb-banner-warn{background:#fff7ee;border-color:#f3d3a8}',
    '.gb-actions{display:flex;flex-direction:column;gap:8px;max-width:320px;margin:12px auto 0}'
  ].join('\n');

  function injectCss() {
    if (document.getElementById('ppa-gb-css')) return;
    var s = document.createElement('style');
    s.id = 'ppa-gb-css';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (loadTurnstile.p) return loadTurnstile.p;
    loadTurnstile.p = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
      s.onload = function () { if (window.turnstile) resolve(window.turnstile); else { loadTurnstile.p = null; reject(new Error('turnstile')); } };
      s.onerror = function () { loadTurnstile.p = null; s.remove(); reject(new Error('turnstile')); };
      document.head.appendChild(s);
    });
    return loadTurnstile.p;
  }

  function bookingToken() {
    var q = new URLSearchParams(location.search).get('b');
    if (q) return q;
    var m = /[?&]b=([^&]+)/.exec(location.hash || '');
    return m ? decodeURIComponent(m[1]) : '';
  }
  function paidStatus() {
    var q = new URLSearchParams(location.search).get('status');
    if (q) return q;
    var m = /[?&]status=([^&]+)/.exec(location.hash || '');
    return m ? m[1] : '';
  }

  function mount(root, opts) {
    injectCss();
    opts = opts || {};
    var base = String(opts.functionsUrl || '').replace(/\/+$/, '');
    var cfg = {
      price: Number(opts.priceCents) || 2999, open: 540, close: 1260, lead: 2, maxDays: 60, cutoff: 2, subjects: SUBJECTS
    };
    var st = {
      week: 0, sel: null, drag: null, busy: false, err: '', done: null, tsToken: '', tsId: null,
      f: { name: '', email: '', email2: '', student: '', subject: '', notes: '' },
      view: null, manageErr: '', manageMsg: '', confirmCancel: false
    };

    function post(fn, body) {
      var headers = { 'Content-Type': 'application/json' };
      if (opts.apiKey) headers.apikey = opts.apiKey;
      return fetch(base + '/' + fn, { method: 'POST', headers: headers, body: JSON.stringify(body) })
        .then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
        }, function () { return { ok: false, status: 0, body: { error: 'Could not reach the booking service. Check your connection and try again.' } }; });
    }

    var token = opts.token || bookingToken();
    root.classList.add('gb');

    function today() { return ptParts(Date.now()); }
    function firstDay() { return addDays(today(), st.week * 7); }
    function slotStart(dayIdx, min) { return ptInstant(addDays(firstDay(), dayIdx), min); }
    function slotOk(dayIdx, min) {
      var t = slotStart(dayIdx, min);
      return min >= cfg.open && min + 30 <= cfg.close && t >= Date.now() + cfg.lead * 3600e3 && t <= Date.now() + cfg.maxDays * DAY_MS;
    }
    function selFits(dayIdx, start, slots) {
      for (var i = 0; i < slots; i++) if (!slotOk(dayIdx, start + i * 30)) return false;
      return slots >= 1 && slots <= 4;
    }
    function selInstant() { return st.sel ? slotStart(st.sel.day, st.sel.start) : null; }

    // ---- booking view -----------------------------------------------------------
    var gridEl = null;
    function renderGrid() {
      var days = [];
      for (var d = 0; d < 7; d++) days.push(addDays(firstDay(), d));
      var grid = h('div', { className: 'gb-grid', role: 'grid', 'aria-label': 'Pick a start time (Pacific time)' });
      grid.appendChild(h('div'));
      days.forEach(function (day) { var l = dayLabel(day); grid.appendChild(h('div', { className: 'gb-dayh' }, l.dow, h('b', { text: l.date }))); });
      for (var m = cfg.open; m < cfg.close; m += 30) {
        grid.appendChild(h('div', { className: 'gb-time', text: m % 60 === 0 ? minText(m) : '' }));
        for (var di = 0; di < 7; di++) {
          var on = st.sel && st.sel.day === di && m >= st.sel.start && m < st.sel.start + st.sel.slots * 30;
          var ok = slotOk(di, m);
          grid.appendChild(h('button', {
            type: 'button', className: 'gb-cell' + (m % 60 === 0 ? ' gb-hr' : '') + (on ? ' gb-on' : ''),
            disabled: !ok, 'data-d': String(di), 'data-m': String(m),
            'aria-label': dayLabel(days[di]).long + ', ' + minText(m) + ' Pacific' + (on ? ', selected' : ''),
            'aria-pressed': on ? 'true' : 'false'
          }));
        }
      }
      grid.addEventListener('pointerdown', onDown);
      grid.addEventListener('keydown', function (e) {
        var c = e.target.closest && e.target.closest('.gb-cell');
        if (!c || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        pick(+c.getAttribute('data-d'), +c.getAttribute('data-m'), true);
      });
      return grid;
    }
    function cellAt(x, y) {
      var el = document.elementFromPoint(x, y);
      return el && el.closest ? el.closest('.gb-cell') : null;
    }
    function onDown(e) {
      var c = e.target.closest && e.target.closest('.gb-cell');
      if (!c || c.disabled) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      var d = +c.getAttribute('data-d'), m = +c.getAttribute('data-m');
      // Touch scrolls the page; a tap still picks. Mouse and pen drag.
      if (e.pointerType === 'touch') { st.drag = { day: d, anchor: m, touch: true }; return; }
      e.preventDefault();
      st.drag = { day: d, anchor: m };
      pick(d, m, false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
    }
    function onMove(e) {
      if (!st.drag) return;
      var c = cellAt(e.clientX, e.clientY);
      if (!c || +c.getAttribute('data-d') !== st.drag.day) return;
      var m = +c.getAttribute('data-m');
      var lo = Math.min(m, st.drag.anchor), hi = Math.max(m, st.drag.anchor);
      var slots = Math.min(4, (hi - lo) / 30 + 1);
      var start = m < st.drag.anchor ? st.drag.anchor - (slots - 1) * 30 : st.drag.anchor;
      while (slots > 1 && !selFits(st.drag.day, start, slots)) { slots--; if (m < st.drag.anchor) start += 30; }
      if (!st.sel || st.sel.start !== start || st.sel.slots !== slots) { st.sel = { day: st.drag.day, start: start, slots: slots }; paintSel(); renderPick(); }
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      st.drag = null;
    }
    root.addEventListener('click', function (e) {
      var c = e.target.closest && e.target.closest('.gb-cell');
      if (!c || c.disabled || !st.drag || !st.drag.touch) return;
      st.drag = null;
      pick(+c.getAttribute('data-d'), +c.getAttribute('data-m'), true);
    });
    // A tap or a key on a slot: start there, keeping the length picked so far
    // when it still fits.
    function pick(d, m, keepLen) {
      var slots = keepLen && st.sel ? st.sel.slots : 1;
      while (slots > 1 && !selFits(d, m, slots)) slots--;
      if (!selFits(d, m, slots)) return;
      st.sel = { day: d, start: m, slots: slots };
      if (st.err) { st.err = ''; setFormState(); }
      paintSel();
      renderPick();
    }
    function paintSel() {
      if (!gridEl) return;
      gridEl.querySelectorAll('.gb-cell').forEach(function (c) {
        var d = +c.getAttribute('data-d'), m = +c.getAttribute('data-m');
        var on = !!st.sel && st.sel.day === d && m >= st.sel.start && m < st.sel.start + st.sel.slots * 30;
        c.classList.toggle('gb-on', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    var calCard, sideCard;
    function renderBook() {
      root.innerHTML = '';
      calCard = h('div', { className: 'gb-card' });
      sideCard = h('div', { className: 'gb-card' });
      root.appendChild(h('div', { className: 'gb-wrap' }, calCard, sideCard));
      renderCal();
      renderSide();
    }
    function renderCal() {
      calCard.innerHTML = '';
      var first = dayLabel(firstDay()), last = dayLabel(addDays(firstDay(), 6));
      var maxWeek = Math.floor(cfg.maxDays / 7);
      calCard.appendChild(h('div', { className: 'gb-head' },
        h('b', { text: first.date + ' – ' + last.date }),
        h('div', { className: 'gb-nav' },
          h('button', { type: 'button', className: 'gb-btn', disabled: st.week === 0, 'aria-label': 'Previous week', onClick: function () { st.week--; st.sel = null; renderCal(); renderPick(); } }, '‹ Prev'),
          h('button', { type: 'button', className: 'gb-btn', disabled: st.week >= maxWeek, 'aria-label': 'Next week', onClick: function () { st.week++; st.sel = null; renderCal(); renderPick(); } }, 'Next ›'))));
      gridEl = renderGrid();
      calCard.appendChild(h('div', { className: 'gb-scroll' }, gridEl));
      calCard.appendChild(h('div', { className: 'gb-legend' },
        h('span', null, h('i', { style: 'background:#eef5f0;border:1px solid #d9e1e8' }), 'Open'),
        h('span', null, h('i', { style: 'background:#ef9a3a' }), 'Your pick'),
        h('span', null, h('i', { style: 'background:#eceef0' }), 'Too soon or closed'),
        h('span', null, 'All times Pacific. Click a start time, or drag down for up to 2 hours.')));
    }
    var pickEl, errEl, sendBtn;
    function renderSide() {
      if (!sideCard) return;
      sideCard.innerHTML = '';
      pickEl = h('div');
      sideCard.appendChild(pickEl);
      renderPick();
      sideCard.appendChild(renderForm());
    }
    function renderPick() {
      if (!pickEl) return;
      pickEl.innerHTML = '';
      var s = st.sel;
      if (!s) {
        pickEl.appendChild(h('div', { className: 'gb-pick gb-pick-none', 'aria-live': 'polite' },
          h('b', { text: 'Pick a time on the calendar' }),
          h('div', { className: 'gb-note', style: 'margin:2px 0 0', text: money(cfg.price) + ' per 30 minutes, up to 2 hours.' })));
        return;
      }
      var day = dayLabel(addDays(firstDay(), s.day));
      var lens = h('div', { className: 'gb-lens', role: 'group', 'aria-label': 'Length' });
      [1, 2, 3, 4].forEach(function (n) {
        lens.appendChild(h('button', {
          type: 'button', className: 'gb-len' + (n === s.slots ? ' gb-on' : ''), disabled: !selFits(s.day, s.start, n),
          'aria-pressed': n === s.slots ? 'true' : 'false',
          onClick: function () { st.sel = { day: s.day, start: s.start, slots: n }; paintSel(); renderPick(); }
        }, n * 30 + ' min'));
      });
      pickEl.appendChild(h('div', { className: 'gb-pick', 'aria-live': 'polite' },
        h('div', null, h('b', { text: day.long })),
        h('div', { text: minText(s.start) + '–' + minText(s.start + s.slots * 30) + ' Pacific · ' + lenText(s.slots) }),
        h('div', { className: 'gb-total', text: money(cfg.price * s.slots) }),
        h('div', { className: 'gb-note', style: 'margin:0', text: money(cfg.price) + ' per 30 minutes · nothing is charged until a tutor is matched' }),
        lens));
    }
    function setFormState() {
      if (errEl) { errEl.textContent = st.err; errEl.style.display = st.err ? '' : 'none'; }
      if (sendBtn) { sendBtn.disabled = st.busy; sendBtn.textContent = st.busy ? 'Sending…' : 'Request session'; }
    }
    function renderForm() {
      function field(id, label, input, opt) {
        input.id = 'gb-' + id;
        return h('label', { className: 'gb-f', for: 'gb-' + id }, h('span', null, label, opt ? h('em', { text: ' (optional)' }) : null), input);
      }
      function inp(key, type, extra) {
        var el = h('input', Object.assign({ className: 'gb-in', type: type || 'text', value: st.f[key] }, extra || {}));
        el.addEventListener('input', function () { st.f[key] = el.value; });
        return el;
      }
      var sel = h('select', { className: 'gb-in' }, h('option', { value: '', text: 'Choose a subject…' }),
        cfg.subjects.map(function (x) { return h('option', { value: x, text: x, selected: st.f.subject === x }); }));
      sel.addEventListener('change', function () { st.f.subject = sel.value; });
      var notes = h('textarea', { className: 'gb-in', maxlength: '2000', placeholder: 'Chapter, problem set, upcoming test…' });
      notes.value = st.f.notes;
      notes.addEventListener('input', function () { st.f.notes = notes.value; });
      var ts = h('div', { className: 'gb-ts', style: 'min-height:66px;margin:4px 0' });
      errEl = h('div', { className: 'gb-err', role: 'alert' });
      sendBtn = h('button', { type: 'submit', className: 'gb-btn gb-btn-primary' }, 'Request session');
      var form = h('form', { novalidate: true, onSubmit: submit },
        field('name', 'Your name (parent or guest)', inp('name', 'text', { autocomplete: 'name', maxlength: '100' })),
        field('email', 'Email', inp('email', 'email', { autocomplete: 'email', maxlength: '254' })),
        field('email2', 'Confirm email', inp('email2', 'email', { autocomplete: 'email', maxlength: '254' })),
        field('student', 'Student first name', inp('student', 'text', { maxlength: '60' }), true),
        field('subject', 'Subject', sel),
        field('notes', 'What should the tutor prepare?', notes, true),
        ts, errEl, sendBtn,
        h('p', { className: 'gb-note', text: 'We’ll email you when a tutor is matched, with a link to pay. Nothing is charged until then.' }));
      setFormState();
      renderTurnstile(ts);
      return form;
    }
    function renderTurnstile(el) {
      if (!opts.turnstileSiteKey) return;
      loadTurnstile().then(function (t) {
        if (!el.isConnected) return;
        if (st.tsId != null) { try { t.remove(st.tsId); } catch (e) { /* gone */ } }
        st.tsId = t.render(el, {
          sitekey: opts.turnstileSiteKey,
          callback: function (tok) { st.tsToken = tok; },
          'expired-callback': function () { st.tsToken = ''; },
          'error-callback': function () { st.tsToken = ''; }
        });
      }, function () { el.textContent = 'The robot check could not load. Disable any blocker for challenges.cloudflare.com and reload.'; });
    }
    function submit(e) {
      e.preventDefault();
      if (st.busy) return;
      var f = st.f, err = '';
      var email = f.email.trim().toLowerCase(), email2 = f.email2.trim().toLowerCase();
      if (!st.sel) err = 'Pick a time on the calendar first.';
      else if (!f.name.trim()) err = 'Enter your name.';
      else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) err = 'Enter a valid email address.';
      else if (email !== email2) err = 'The two email addresses don’t match.';
      else if (!f.subject) err = 'Pick a subject.';
      else if (!selFits(st.sel.day, st.sel.start, st.sel.slots)) err = 'That time is no longer available. Pick another.';
      else if (!opts.turnstileSiteKey) err = 'Online booking isn’t set up yet. Email us instead.';
      else if (!st.tsToken) err = 'Tick the “I’m not a robot” check first.';
      st.err = err;
      if (err) { setFormState(); return; }
      st.busy = true;
      setFormState();
      var startIso = new Date(selInstant()).toISOString();
      post('guest-book', {
        name: f.name.trim(), email: email, email2: email2, student: f.student.trim(), subject: f.subject, notes: f.notes.trim(),
        starts_at: startIso, slots: st.sel.slots, turnstile: st.tsToken
      }).then(function (r) {
        st.busy = false;
        if (!r.ok) {
          st.err = (r.body && r.body.error) || 'Something went wrong. Try again.';
          st.tsToken = '';
          if (window.turnstile && st.tsId != null) { try { window.turnstile.reset(st.tsId); } catch (e) { /* gone */ } }
          setFormState();
          return;
        }
        st.done = { when: dayLabel(addDays(firstDay(), st.sel.day)).long + ', ' + minText(st.sel.start) + '–' + minText(st.sel.start + st.sel.slots * 30) + ' Pacific',
          len: lenText(st.sel.slots), price: money(r.body.price_cents), subject: f.subject, email: email };
        renderDone();
      });
    }
    function renderDone() {
      var d = st.done;
      root.innerHTML = '';
      root.appendChild(h('div', { className: 'gb-card gb-done', role: 'status' },
        h('div', { className: 'gb-tick', 'aria-hidden': 'true', text: '✓' }),
        h('h2', { text: 'Request received — check your email.' }),
        h('p', null, 'We sent the details to ', h('b', { text: d.email }), '. Next, we find a tutor; you’ll get a second email with their name and a payment link. Nothing is charged until then.'),
        rows([['When', d.when], ['Length', d.len], ['Subject', d.subject], ['Price', d.price]]),
        h('button', { type: 'button', className: 'gb-btn', onClick: function () { st.done = null; st.sel = null; st.tsToken = ''; renderBook(); } }, 'Book another time')));
    }
    function rows(list) {
      return h('table', { className: 'gb-rows' }, h('tbody', null, list.filter(function (r) { return r[1]; }).map(function (r) {
        return h('tr', null, h('td', { text: r[0] }), h('td', { text: r[1] }));
      })));
    }

    // ---- one booking (?b=token) ---------------------------------------------
    function loadManage(keepErr) {
      root.innerHTML = '';
      root.appendChild(h('div', { className: 'gb-card gb-done', text: 'Loading your booking…' }));
      post('guest-cancel', { token: token }).then(function (r) {
        st.view = r.ok ? r.body.booking : null;
        st.manageErr = r.ok ? (keepErr || '') : (r.body && r.body.error) || 'This link is not valid.';
        renderManage();
      });
    }
    function renderManage() {
      root.innerHTML = '';
      var v = st.view;
      if (!v) {
        root.appendChild(h('div', { className: 'gb-card gb-done' }, h('h2', { text: 'We couldn’t find that booking' }), h('p', { text: st.manageErr }),
          h('button', { type: 'button', className: 'gb-btn', onClick: leaveManage }, 'Book a session')));
        return;
      }
      var head = {
        requested: ['We’re finding a tutor', 'You’ll get an email with your tutor’s name and a payment link. Nothing is charged until then.'],
        matched: ['You’re matched with ' + (v.tutor ? v.tutor.name : 'a tutor'), 'Pay to confirm. Your tutor’s time is held until ' + (v.claim_expires_at ? new Date(v.claim_expires_at).toLocaleString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' Pacific' : 'shortly') + '.'],
        paid: ['Payment received', 'We’re confirming your tutor and will email you the details shortly.'],
        scheduled: ['You’re all set' + (v.tutor ? ' with ' + v.tutor.name : ''), 'The Join link and a calendar invite are in your email.'],
        completed: ['Session completed', 'Thanks for booking with Peer Prep Academy.'],
        cancelled: ['This session was cancelled', v.refunded_cents ? money(v.refunded_cents) + ' was refunded to your card.' : (v.paid ? 'It was not refunded.' : 'Nothing was charged.')],
        expired: ['We couldn’t find a tutor in time', 'Nothing was charged. Try another time.']
      }[v.status] || ['Your booking', ''];
      var ps = opts.status || paidStatus();
      var card = h('div', { className: 'gb-card gb-done' },
        ps === 'paid' && (v.status === 'matched' || v.status === 'paid' || v.status === 'scheduled')
          ? h('div', { className: 'gb-banner', role: 'status', text: v.status === 'matched' ? 'Payment received — it can take a minute to show here. Check your email.' : 'Payment received. Check your email for the details.' }) : null,
        ps === 'cancelled' && v.status === 'matched' ? h('div', { className: 'gb-banner gb-banner-warn', role: 'status', text: 'The payment wasn’t completed. You can try again below.' }) : null,
        h('h2', { text: head[0] }), h('p', { text: head[1] }),
        v.tutor && v.tutor.bio && (v.status === 'matched' || v.status === 'scheduled') ? h('p', { className: 'gb-note', style: 'font-style:italic', text: v.tutor.bio }) : null,
        rows([['When', v.when], ['Length', lenText(v.slots)], ['Subject', v.subject], ['Student', v.student_name], ['Price', money(v.price_cents)]]),
        st.manageMsg ? h('div', { className: 'gb-banner', role: 'status', text: st.manageMsg }) : null,
        st.manageErr ? h('div', { className: 'gb-err', role: 'alert', text: st.manageErr }) : null,
        actions(v));
      root.appendChild(card);
    }
    function actions(v) {
      var box = h('div', { className: 'gb-actions' });
      if (v.can_pay) {
        box.appendChild(h('button', { type: 'button', className: 'gb-btn gb-btn-primary', disabled: st.busy, onClick: payNow }, st.busy ? 'Opening checkout…' : 'Pay ' + money(v.price_cents)));
      }
      if (v.can_cancel) {
        if (!st.confirmCancel) {
          box.appendChild(h('button', { type: 'button', className: 'gb-btn gb-btn-danger', disabled: st.busy, onClick: function () { st.confirmCancel = true; st.manageErr = ''; renderManage(); } }, 'Cancel this session'));
        } else {
          var what = !v.paid ? 'Nothing has been charged.'
            : v.refundable ? 'You’ll get a full refund of ' + money(v.price_cents) + '.'
            : 'It starts in less than ' + v.refund_cutoff_hours + ' hours, so it won’t be refunded.';
          box.appendChild(h('p', { style: 'margin:6px 0 0', text: 'Cancel this session? ' + what }));
          box.appendChild(h('button', { type: 'button', className: 'gb-btn gb-btn-danger', disabled: st.busy, onClick: cancelNow }, st.busy ? 'Cancelling…' : 'Yes, cancel it'));
          box.appendChild(h('button', { type: 'button', className: 'gb-btn', disabled: st.busy, onClick: function () { st.confirmCancel = false; renderManage(); } }, 'Keep it'));
        }
        if (v.status === 'scheduled') box.appendChild(h('p', { className: 'gb-note', text: 'To move it, cancel and book a new time.' }));
      }
      if (!v.can_cancel || v.status === 'scheduled') {
        box.appendChild(h('button', { type: 'button', className: 'gb-btn', onClick: leaveManage }, 'Book another session'));
      }
      return box;
    }
    function payNow() {
      st.busy = true; st.manageErr = ''; renderManage();
      post('guest-checkout', { token: token }).then(function (r) {
        if (r.ok && r.body.url) { location.href = r.body.url; return; }
        st.busy = false;
        loadManage((r.body && r.body.error) || 'Could not open checkout.');
      });
    }
    function cancelNow() {
      st.busy = true; st.manageErr = ''; renderManage();
      post('guest-cancel', { token: token, confirm: true }).then(function (r) {
        st.busy = false; st.confirmCancel = false;
        if (r.body && r.body.booking) st.view = r.body.booking;
        if (r.ok) st.manageMsg = r.body.message; else st.manageErr = (r.body && (r.body.error || r.body.message)) || 'Could not cancel it.';
        renderManage();
      });
    }
    function leaveManage() {
      token = '';
      try {
        var u = new URL(location.href);
        u.searchParams.delete('b'); u.searchParams.delete('status');
        if (/[?&]b=/.test(u.hash)) u.hash = u.hash.replace(/\?.*$/, '');
        history.replaceState(null, '', u.toString());
      } catch (e) { /* old browser */ }
      renderBook();
    }

    // ---- start ---------------------------------------------------------------
    if (token) loadManage(); else renderBook();
    post('guest-book', { action: 'config' }).then(function (r) {
      if (!r.ok) return;
      var c = r.body;
      cfg.price = c.price_cents || cfg.price; cfg.open = c.open_min; cfg.close = c.close_min;
      cfg.lead = c.min_lead_hours; cfg.maxDays = c.max_days_ahead; cfg.cutoff = c.refund_cutoff_hours;
      if (c.subjects && c.subjects.length) cfg.subjects = c.subjects;
      if (!token && !st.done && root.isConnected) { renderCal(); renderPick(); }
    });
    return { unmount: function () { root.innerHTML = ''; root.classList.remove('gb'); } };
  }

  window.PpaGuestBook = { mount: mount, ptInstant: ptInstant, ptParts: ptParts };
})();
