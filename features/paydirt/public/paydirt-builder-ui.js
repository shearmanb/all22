// Pay Dirt's Builder card — the form around PaydirtBuild (paydirt-build.js,
// golden-tested). No math lives here: this file draws the rules as chips and
// checkboxes, hands them to build() / pieces(), and draws what comes back.
//
// The page (paydirt.html) owns the slate, the kickoff filter and My lineup; it
// passes them in through mount(ctx) so there is one lineup and one pool, never
// a copy of either:
//   ctx.pool()          rows the build may draw from (the kickoff window's)
//   ctx.rows()          every row on the slate (rule boxes complete from these)
//   ctx.lineup()        My lineup, nine slots
//   ctx.setLineup(arr)  replace My lineup
//   ctx.addPlayers(arr) add players to My lineup (returns names that didn't fit)
//   ctx.saveLineup(players, name)   save to the slate's saved lineups
//   ctx.slateId()       the open slate's id ('' when unsaved)
//   ctx.poolNote()      '' or ' from the Late games only'
//
// The rules are remembered: the dials go to settings (paydirt.builder) so the
// phone and the laptop agree; Avoid is this slate's call and stays with the
// slate in this browser, like My lineup. Every change re-runs the build that
// is on screen — the search takes a fraction of a second, so the answer simply
// follows the toggles.
(function () {
  'use strict';
  var B = window.PaydirtBuild, F = window.PaydirtFill;
  var ctx = null, root = null;
  var st = {
    mode: 'piece',
    rules: B.clean({}),
    piece: { kind: 'qb', mates: 2, back: 1, rank: 'lineup' },
    result: null, shown: 0, open: {},
    saveTimer: null, runTimer: null, loaded: false, group: [],
  };
  var PAGE = 5;

  function el(tag, cls, text) { return ctx.el(tag, cls, text); }
  function money(n) { return ctx.money(n); }
  function avoidKey() { return 'paydirt.avoid.' + (ctx.slateId() || 'unsaved'); }
  function modeKey() { return 'paydirt.builder.view'; }

  // ---------- remembering ----------
  function loadLocal() {
    try { st.rules.avoid = JSON.parse(localStorage.getItem(avoidKey()) || '[]'); } catch (e) { st.rules.avoid = []; }
    try {
      var v = JSON.parse(localStorage.getItem(modeKey()) || '{}');
      if (v.mode === 'piece' || v.mode === 'lineup') st.mode = v.mode;
      if (v.piece) st.piece = { kind: v.piece.kind === 'rbdst' ? 'rbdst' : 'qb', mates: Number(v.piece.mates) || 0, back: Number(v.piece.back) || 0, rank: v.piece.rank || 'lineup' };
    } catch (e) { /* first visit */ }
    st.rules = B.clean(st.rules);
  }
  function saveLocal() {
    try {
      localStorage.setItem(avoidKey(), JSON.stringify(st.rules.avoid));
      localStorage.setItem(modeKey(), JSON.stringify({ mode: st.mode, piece: st.piece }));
    } catch (e) { /* private mode */ }
  }
  function saveRules() {
    clearTimeout(st.saveTimer);
    st.saveTimer = setTimeout(function () {
      var dials = B.clean(st.rules);
      dials.avoid = []; dials.lock = [];
      window.apiPost('/api/paydirt/builder', dials, 'PUT').catch(function () { /* banner */ });
    }, 900);
  }
  // A rule changed: tidy it, remember it, redraw, and re-run what's on screen.
  function changed(viewOnly) {
    st.rules = B.clean(st.rules);
    saveLocal();
    if (!viewOnly) saveRules();
    draw();
    if (st.result) { clearTimeout(st.runTimer); st.runTimer = setTimeout(run, 120); }
  }

  // ---------- small form pieces ----------
  function chips(options, current, onPick, cls) {
    var wrap = el('span', 'chip-row' + (cls ? ' ' + cls : ''));
    options.forEach(function (o) {
      var b = el('button', 'chip-btn' + (String(o[0]) === String(current) ? ' on' : ''), o[1]);
      b.type = 'button';
      if (o[2]) b.title = o[2];
      b.addEventListener('click', function () { onPick(o[0]); });
      wrap.appendChild(b);
    });
    return wrap;
  }
  function line(label, control, hint) {
    var row = el('div', 'bld-line');
    row.appendChild(el('span', 'bld-label', label));
    row.appendChild(control);
    if (hint) row.appendChild(el('div', 'bld-hint muted small', hint));
    return row;
  }
  function tick(label, on, onChange, hint) {
    var lab = el('label', 'bld-tick');
    var box = el('input'); box.type = 'checkbox'; box.checked = !!on;
    box.addEventListener('change', function () { onChange(box.checked); });
    lab.appendChild(box);
    var txt = el('span', null, label);
    if (hint) { txt.appendChild(el('span', 'muted small', ' — ' + hint)); }
    lab.appendChild(txt);
    return lab;
  }
  function section(title, blurb) {
    var sec = el('div', 'bld-sec');
    var h = el('h4', null, title);
    if (blurb) h.appendChild(el('span', 'muted small', ' — ' + blurb));
    sec.appendChild(h);
    return sec;
  }
  function numberBox(value, placeholder, step, onSet) {
    var inp = el('input', 'inline bld-num');
    inp.type = 'number'; inp.step = step; inp.min = 0; inp.inputMode = 'decimal';
    inp.placeholder = placeholder;
    if (value) inp.value = value;
    inp.addEventListener('change', function () { onSet(Number(inp.value) || 0); });
    return inp;
  }
  // A text box that completes from the slate's players and the "any DAL WR"
  // forms, and hands back a selector.
  function selBox(placeholder, onPick, playersOnly) {
    var inp = el('input', 'inline bld-sel');
    inp.type = 'search'; inp.placeholder = placeholder; inp.autocomplete = 'off';
    inp.setAttribute('list', playersOnly ? 'pd-build-players' : 'pd-build-sels');
    function take() {
      if (!inp.value.trim()) return;
      var got = B.parseSel(inp.value, ctx.rows());
      if (got.error) { ctx.toast(got.error); return; }
      if (playersOnly && !got.sel.name) { ctx.toast('Pick a player from the list.'); return; }
      inp.value = '';
      onPick(got.sel, got.row);
    }
    inp.addEventListener('change', take);
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); take(); } });
    return inp;
  }
  function removable(text, onRemove) {
    var b = el('button', 'chip-btn on', text + ' \u00d7');
    b.type = 'button'; b.title = 'Remove';
    b.addEventListener('click', onRemove);
    return b;
  }
  function fillLists() {
    var players = document.getElementById('pd-build-players'), sels = document.getElementById('pd-build-sels');
    players.textContent = ''; sels.textContent = '';
    var rows = ctx.rows().slice().sort(function (a, b) { return a.name.localeCompare(b.name); });
    var teams = {};
    rows.forEach(function (r) {
      var o = el('option'); o.value = r.name + ' (' + r.position + (r.team ? ' ' + r.team : '') + ')';
      players.appendChild(o);
      sels.appendChild(o.cloneNode());
      if (r.team) teams[r.team] = true;
    });
    Object.keys(teams).sort().forEach(function (t) {
      ['QB', 'RB', 'WR', 'TE'].forEach(function (p) { var o = el('option'); o.value = 'Any ' + t + ' ' + p; sels.appendChild(o); });
      var d = el('option'); d.value = t + ' defense'; sels.appendChild(d);
      var a = el('option'); a.value = 'Anyone from ' + t; sels.appendChild(a);
    });
  }

  // ---------- the form ----------
  function lineupNow() { return F.lineupSummary(ctx.lineup()); }

  function draw() {
    if (!root) return;
    var r = st.rules;
    var sum = lineupNow();
    var box = document.getElementById('pd-build-form');
    box.textContent = '';

    // What to build.
    var lineupLabel = sum.filled.length >= 9 ? 'A whole lineup' : sum.filled.length ? 'Finish my lineup (' + (9 - sum.filled.length) + ' open)' : 'A whole lineup';
    box.appendChild(line('Build', chips([['piece', 'A piece'], ['lineup', lineupLabel]], st.mode, function (m) { st.mode = m; st.result = null; changed(true); run(); })));

    if (st.mode === 'piece') {
      var p = st.piece;
      var shape = el('div');
      shape.appendChild(chips([[1, 'QB + 1'], [2, 'QB + 2'], [3, 'QB + 3']], p.kind === 'qb' ? p.mates : '', function (n) { p.kind = 'qb'; p.mates = n; changed(true); if (!st.result) run(); }));
      shape.appendChild(document.createTextNode(' '));
      shape.appendChild(chips([['rbdst', 'RB + his defense']], p.kind, function () { p.kind = 'rbdst'; changed(true); if (!st.result) run(); }));
      box.appendChild(line('Piece', shape, p.kind === 'qb'
        ? 'A quarterback with ' + p.mates + ' of his own ' + (r.stackRb ? 'teammates' : 'receivers') + (p.back ? ' and ' + p.back + ' player' + (p.back === 1 ? '' : 's') + ' back from the other side of his game.' : '.')
        : 'A running back and his own team\'s defense: when one is ahead, the other usually is.'));
      if (p.kind === 'qb') {
        box.appendChild(line('Bring-back', chips([[0, 'None'], [1, '1'], [2, '2']], p.back, function (n) { p.back = n; changed(true); if (!st.result) run(); })));
      }
      box.appendChild(line('Rank by', chips([
        ['lineup', 'Best lineup it leads to', 'The most projected points of any full lineup built around the piece under your rules — it counts what the piece\'s price leaves for the other slots'],
        ['ceil', 'Ceiling (est.)', 'The estimated ceiling of that lineup — it rewards players who score together. An estimate: see Rules \u2192 Ceiling estimate'],
        ['fpts', 'Projection'], ['over', 'Pts vs $', 'Points above price, summed'], ['value', 'Pts per $1K'],
      ], p.rank, function (k) { p.rank = k; changed(true); if (!st.result) run(); })));
    } else {
      box.appendChild(line('Style', chips(Object.keys(B.PRESETS).map(function (k) { return [k, B.PRESETS[k].label, B.PRESETS[k].blurb]; }),
        B.presetOf(r), function (k) { st.rules = B.applyPreset(st.rules, k); changed(); if (!st.result) run(); }),
        B.presetOf(r) ? B.PRESETS[B.presetOf(r)].blurb : 'Your own mix of rules. A style sets the stack, the spend and the variety; everything stays editable below.'));
      box.appendChild(line('Rank by', chips([['fpts', 'Projection'], ['ceil', 'Ceiling (est.)']], r.rankBy, function (k) { r.rankBy = k; changed(); if (!st.result) run(); }),
        r.rankBy === 'ceil'
          ? 'The highest estimated ceiling: it rewards players who score together, which projection alone never does. An estimate — the numbers behind it are under Rules \u2192 Ceiling estimate.'
          : 'The most projected points — proved the best that obey your rules. Every build still shows its estimated ceiling.'));
    }

    // The rules, folded away once they are how he likes them.
    var det = el('details', 'bld-rules');
    det.open = !!st.open.rules;
    det.addEventListener('toggle', function () { st.open.rules = det.open; });
    var s = el('summary');
    s.appendChild(el('strong', null, 'Rules'));
    var phrases = B.summary(r, { mode: st.mode });
    s.appendChild(el('span', 'muted small', ' — ' + (phrases.length ? phrases.join(' · ') : 'none on')));
    det.appendChild(s);

    if (st.mode === 'lineup') {
      var stack = section('Stack', 'the players who score together');
      stack.appendChild(line('My QB\'s receivers', chips([[0, 'None needed'], [1, '1'], [2, '2'], [3, '3']], r.stack, function (n) { r.stack = n; changed(); })));
      stack.appendChild(line('Bring-backs', chips([[0, 'None'], [1, '1'], [2, '2']], r.bringBack, function (n) { r.bringBack = n; changed(); }),
        'Players from the other side of my quarterback\'s game: if he\'s throwing all day, they probably are too.'));
      stack.appendChild(tick('A running back counts as a stack partner', r.stackRb, function (v) { r.stackRb = v; changed(); }));
      stack.appendChild(tick('A running back counts as a bring-back', r.bringBackRb, function (v) { r.bringBackRb = v; changed(); }));
      det.appendChild(stack);
    } else {
      var how = section('How a piece is counted');
      how.appendChild(tick('A running back counts as a stack partner', r.stackRb, function (v) { r.stackRb = v; changed(); }));
      how.appendChild(tick('A running back counts as a bring-back', r.bringBackRb, function (v) { r.bringBackRb = v; changed(); }));
      det.appendChild(how);
    }

    var never = section('Never together', 'if I play one, don\'t play the other');
    never.appendChild(line('Defense', chips([['offense', 'Not against any of my players'], ['qb', 'Not against my QB'], ['off', 'Anything goes']], r.dst, function (v) { r.dst = v; changed(); })));
    never.appendChild(tick('Two running backs from the same team', r.oneRbPerTeam, function (v) { r.oneRbPerTeam = v; changed(); }));
    never.appendChild(tick('A running back with my own quarterback', r.noRbWithQb, function (v) { r.noRbWithQb = v; changed(); }, 'they share one team\'s touchdowns'));
    never.appendChild(tick('Two receivers from one team outside my QB\'s game', r.pairsNeedQb, function (v) { r.pairsNeedQb = v; changed(); }, 'without their quarterback they split the same targets'));
    det.appendChild(never);

    var always = section('Always together');
    always.appendChild(tick('My defense comes with a running back from its team', r.rbDst, function (v) { r.rbDst = v; changed(); }, 'a defense that is ahead hands the ball off'));
    det.appendChild(always);

    // His own if/then rules.
    var own = section('My own rules', 'if I play X, never / always Y');
    var pend = st.pend || (st.pend = { a: null, then: 'avoid', b: null });
    var form = el('div', 'bld-if');
    form.appendChild(el('span', 'small', 'If I play'));
    if (pend.a) form.appendChild(removable(B.selText(pend.a), function () { pend.a = null; draw(); }));
    else form.appendChild(selBox('player, or "any DAL WR"', function (sel) { pend.a = sel; tryAddIf(); }));
    var th = el('select', 'inline');
    [['avoid', 'never play'], ['require', 'always play']].forEach(function (o) { var op = el('option', null, o[1]); op.value = o[0]; th.appendChild(op); });
    th.value = pend.then;
    th.addEventListener('change', function () { pend.then = th.value; });
    form.appendChild(th);
    if (pend.b) form.appendChild(removable(B.selText(pend.b), function () { pend.b = null; draw(); }));
    else form.appendChild(selBox('player, or "PHI defense"', function (sel) { pend.b = sel; tryAddIf(); }));
    own.appendChild(form);
    var list = el('div', 'chip-row bld-list');
    r.ifThen.forEach(function (x, i) {
      list.appendChild(removable('If ' + B.selText(x['if']) + ' \u2192 ' + (x.then === 'avoid' ? 'never ' : 'always ') + B.selText(x.target), function () { r.ifThen.splice(i, 1); changed(); }));
    });
    own.appendChild(list);
    // Groups: at most / at least N of a set of players.
    var gform = el('div', 'bld-if');
    gform.appendChild(el('span', 'small', 'Of'));
    st.group.forEach(function (n, i) { gform.appendChild(removable(n, function () { st.group.splice(i, 1); draw(); })); });
    gform.appendChild(selBox(st.group.length ? 'add another player' : 'these players\u2026', function (sel) { if (st.group.indexOf(sel.name) < 0) st.group.push(sel.name); draw(); }, true));
    if (st.group.length >= 2) {
      var kind = el('select', 'inline');
      [['max', 'play at most'], ['min', 'play at least']].forEach(function (o) { var op = el('option', null, o[1]); op.value = o[0]; kind.appendChild(op); });
      var num = el('select', 'inline');
      for (var n = 0; n <= st.group.length; n++) { var op = el('option', null, String(n)); op.value = n; num.appendChild(op); }
      num.value = 1;
      var add = el('button', 'secondary', 'Add rule'); add.type = 'button';
      add.addEventListener('click', function () {
        var k = Number(num.value);
        r.groups.push(kind.value === 'max' ? { names: st.group.slice(), min: 0, max: k } : { names: st.group.slice(), min: k, max: st.group.length });
        st.group = [];
        changed();
      });
      gform.appendChild(kind); gform.appendChild(num); gform.appendChild(add);
    }
    own.appendChild(gform);
    var glist = el('div', 'chip-row bld-list');
    r.groups.forEach(function (g, i) {
      var what = g.min > 0 ? 'At least ' + g.min : 'At most ' + g.max;
      glist.appendChild(removable(what + ' of ' + g.names.join(' / '), function () { r.groups.splice(i, 1); changed(); }));
    });
    own.appendChild(glist);
    det.appendChild(own);

    var lim = section('Limits');
    lim.appendChild(line('From one team', chips([[2, 'Max 2'], [3, 'Max 3'], [4, 'Max 4']], r.maxPerTeam, function (n) { r.maxPerTeam = n; changed(); }), 'FanDuel itself allows four.'));
    lim.appendChild(line('From one game', chips([[0, 'Any'], [3, 'Max 3'], [4, 'Max 4'], [5, 'Max 5'], [6, 'Max 6']], r.maxPerGame, function (n) { r.maxPerGame = n; changed(); })));
    var flex = el('span', 'chip-row');
    ['RB', 'WR', 'TE'].forEach(function (pos) {
      var on = r.flex.indexOf(pos) >= 0;
      var b = el('button', 'chip-btn' + (on ? ' on' : ''), pos); b.type = 'button';
      b.addEventListener('click', function () {
        var next = on ? r.flex.filter(function (x) { return x !== pos; }) : r.flex.concat([pos]);
        if (!next.length) { ctx.toast('Flex has to be able to take somebody'); return; }
        r.flex = next; changed();
      });
      flex.appendChild(b);
    });
    lim.appendChild(line('Flex can be', flex));
    lim.appendChild(line('Spend at least', chips([[0, 'Any'], [59000, '$59,000'], [59400, '$59,400'], [59800, '$59,800']], r.minSpend, function (n) { r.minSpend = n; changed(); }),
      'Dollars left over are points left over; $59,400 is 99% of the cap.'));
    var each = el('span', 'bld-pair');
    each.appendChild(el('span', 'small muted', 'under $'));
    each.appendChild(numberBox(r.minSalaryEach, 'any', 100, function (v) { r.minSalaryEach = v; changed(); }));
    each.appendChild(el('span', 'small muted', 'or projected under'));
    each.appendChild(numberBox(r.minProjEach, 'any', 0.5, function (v) { r.minProjEach = v; changed(); }));
    lim.appendChild(line('Nobody', each, 'Defenses are never cut by these two.'));
    lim.appendChild(tick('Skip players ruled out', r.skipOut, function (v) { r.skipOut = v; changed(); }));
    lim.appendChild(tick('Skip questionable and doubtful players too', r.skipQ, function (v) { r.skipQ = v; changed(); }));
    det.appendChild(lim);

    var av = section('Avoid', 'this slate only');
    var avForm = el('div', 'bld-if');
    avForm.appendChild(selBox('Player to avoid', function (sel) { if (r.avoid.indexOf(sel.name) < 0) r.avoid.push(sel.name); changed(true); }, true));
    av.appendChild(avForm);
    var avList = el('div', 'chip-row bld-list');
    r.avoid.forEach(function (n, i) { avList.appendChild(removable(n, function () { r.avoid.splice(i, 1); changed(true); })); });
    av.appendChild(avList);
    av.appendChild(el('div', 'muted small', 'To force a player IN, tap + on him in the table: everyone in My lineup stays, and counts toward every rule.'));
    det.appendChild(av);

    if (st.mode === 'lineup') {
      var vary = section('Variety', 'how the builds differ from each other');
      vary.appendChild(line('Show', chips([[1, '1 build'], [3, '3'], [5, '5'], [10, '10']], r.count, function (n) { r.count = n; changed(); })));
      var lockedQb = sum.filled.some(function (x) { return x.position === 'QB'; });
      var opts = [[1, 'Any difference'], [2, '2 players'], [3, '3 players'], [4, '4 players']];
      if (!lockedQb) opts.push(['qb', 'A different QB each']);
      vary.appendChild(line('Differ by', chips(opts, r.vary === 'qb' && !lockedQb ? 'qb' : r.unique, function (v) {
        if (v === 'qb') r.vary = 'qb'; else { r.vary = 'players'; r.unique = v; }
        changed();
      }), 'The first build is the best one. Each one after it is the best that is different enough from those before.'));
      vary.appendChild(line('Any one player', chips([[0, 'In as many as he earns'], [60, 'Max 60%'], [40, 'Max 40%'], [20, 'Max 20%']], r.maxExposure, function (n) { r.maxExposure = n; changed(); }),
        'Of the builds shown. Players already in My lineup are in all of them.'));
      det.appendChild(vary);
    }

    // The ceiling estimate's own numbers: shown, and his to change.
    var cs = section('Ceiling estimate', 'starting numbers, yours to change');
    cs.appendChild(el('div', 'muted small', 'Ceiling (est.) is a lineup\'s projection plus 1.04 \u00d7 its swing: roughly the score it beats one week in seven. ' +
      'A player\'s swing is the number below \u00d7 the square root of his projection (a 20-point QB at 1.8 swings about 8). ' +
      'Players who score together make a lineup swing more; players who score against each other cancel out. ' +
      'This app has not measured any of these numbers — they are rough starting points from published DFS studies.'));
    function dial(label, value, step, lo, hi, onSet) {
      var lab = el('label', 'bld-dial');
      lab.appendChild(el('span', 'small', label));
      var inp = el('input', 'inline bld-num');
      inp.type = 'number'; inp.step = step; inp.min = lo; inp.max = hi; inp.inputMode = 'decimal'; inp.value = value;
      inp.addEventListener('change', function () { onSet(inp.value); });
      lab.appendChild(inp);
      return lab;
    }
    cs.appendChild(el('div', 'bld-sub small', 'Swing, by position'));
    var sg = el('div', 'bld-dials');
    Object.keys(B.CEIL_DEFAULTS.spread).forEach(function (pos) {
      sg.appendChild(dial(pos === 'DST' ? 'DEF' : pos, r.ceil.spread[pos], 0.1, 0, 6, function (v) { r.ceil.spread[pos] = v; changed(); }));
    });
    cs.appendChild(sg);
    cs.appendChild(el('div', 'bld-sub small', 'How two players move together (\u22121 to 1; 0 = no link)'));
    var cg = el('div', 'bld-dials wide');
    Object.keys(B.CEIL_DEFAULTS.corr).forEach(function (k) {
      cg.appendChild(dial(B.CORR_LABELS[k], r.ceil.corr[k], 0.05, -0.9, 0.9, function (v) { r.ceil.corr[k] = v; changed(); }));
    });
    cs.appendChild(cg);
    var back = el('button', 'link', 'Put the starting numbers back'); back.type = 'button';
    back.addEventListener('click', function () { r.ceil = null; changed(); });
    cs.appendChild(back);
    det.appendChild(cs);
    box.appendChild(det);
  }

  function tryAddIf() {
    var pend = st.pend;
    if (!pend.a || !pend.b) { draw(); return; }
    st.rules.ifThen.push({ 'if': pend.a, then: pend.then, target: pend.b });
    st.pend = { a: null, then: pend.then, b: null };
    changed();
  }

  // ---------- running ----------
  function run() {
    if (!ctx) return;
    var msg = document.getElementById('pd-build-msg'), out = document.getElementById('pd-build-out');
    var more = document.getElementById('pd-build-more');
    var pool = ctx.pool(), lineup = ctx.lineup();
    var t0 = Date.now();
    var res = st.mode === 'piece'
      ? B.pieces(pool, st.rules, { lineup: lineup, kind: st.piece.kind, mates: st.piece.mates, back: st.piece.back, rank: st.piece.rank, limit: 20 })
      : B.builds(pool, st.rules, { lineup: lineup });
    res.ms = Date.now() - t0;
    res.mode = st.mode;
    st.result = res;
    st.shown = 0;
    out.textContent = '';
    more.hidden = true;
    msg.className = 'small ' + (res.error ? 'bad' : 'muted');
    if (res.error && /already full/.test(res.error)) res.error = 'My lineup is full, so there is nothing left to build. Take a player out (or Clear it) and build again.';
    if (res.error) { msg.textContent = res.error + (ctx.poolNote() ? ' (Looking' + ctx.poolNote() + ' \u2014 ' + pool.length + ' players.)' : ''); return; }
    var n = st.mode === 'piece' ? res.pieces.length : res.lineups.length;
    var words = st.mode === 'piece'
      ? 'The best ' + n + ' of ' + res.total.toLocaleString() + ' ' + (st.piece.kind === 'qb' ? 'stacks' : 'pairs') + ctx.poolNote() + ', ' +
        (st.piece.rank === 'lineup' ? 'by the best lineup each leads to under your rules' : st.piece.rank === 'ceil' ? 'by the estimated ceiling of the lineup each leads to (of the ' + (res.candidates || n) + ' with the best-projected lineups)' : st.piece.rank === 'fpts' ? 'by projection' : st.piece.rank === 'over' ? 'by points above price' : 'by points per $1K') + '.'
      : n + ' build' + (n === 1 ? '' : 's') + ctx.poolNote() + (st.rules.rankBy === 'ceil' ? '.' : ' \u2014 the most projected points that obey every rule that is on' +
        (res.cores > 1 ? ' (' + res.cores.toLocaleString() + ' stacks weighed)' : '') + '.');
    msg.textContent = words + ' ' + (res.notes || []).join(' ');
    // Exposure, in a line: who is in the most of these builds.
    if (st.mode === 'lineup' && n >= 3 && res.exposure) {
      var mine = {};
      lineup.forEach(function (p) { if (p) mine[p.name] = true; });
      var top = res.exposure.filter(function (e) { return !mine[e.name] && e.n > 1; }).slice(0, 6);
      if (top.length) out.appendChild(el('div', 'small muted bld-expo', 'In the most builds: ' + top.map(function (e) { return e.name + ' ' + e.n + ' of ' + n; }).join(' \u00b7 ')));
    }
    showMore();
  }

  function showMore() {
    var res = st.result;
    if (!res) return;
    var out = document.getElementById('pd-build-out');
    var list = res.mode === 'piece' ? res.pieces : res.lineups;
    var to = Math.min(list.length, st.shown + PAGE);
    for (var i = st.shown; i < to; i++) out.appendChild(res.mode === 'piece' ? pieceCard(list[i], i) : lineupCard(list[i], i, res));
    st.shown = to;
    document.getElementById('pd-build-more').hidden = to >= list.length;
  }

  function playerLine(p) {
    var span = el('span', 'bld-player');
    span.appendChild(el('span', 'pos-badge pos-' + p.position, p.position === 'DST' ? 'DEF' : p.position));
    span.appendChild(el('strong', null, ' ' + p.name));
    return span;
  }

  function lineupTable(l, mark) {
    var t = el('table');
    l.players.forEach(function (p) {
      var tr = el('tr');
      var slot = el('td'); slot.appendChild(el('span', 'pos-badge pos-' + p.position, F.SLOT_LABELS[p.slot])); tr.appendChild(slot);
      var who = el('td', 'who');
      who.appendChild(el('strong', null, p.name));
      var tag = mark(p);
      if (p.injury) { who.appendChild(document.createTextNode(' ')); who.appendChild(el('span', 'pill ' + (p.injury === 'O' || p.injury === 'IR' ? 'bad' : 'warn'), p.injury)); }
      var alt = el('div', 'alt muted small', (p.slot === 'FLEX' ? p.position + ' \u00b7 ' : '') + (p.team || '') + (p.opp ? ' v ' + p.opp : ''));
      if (tag) { alt.appendChild(document.createTextNode(' ')); alt.appendChild(el('span', 'pill ' + tag[1], tag[0])); }
      who.appendChild(alt);
      tr.appendChild(who);
      tr.appendChild(el('td', 'r', money(p.salary)));
      tr.appendChild(el('td', 'r', Number(p.fpts).toFixed(1)));
      t.appendChild(tr);
    });
    return t;
  }

  // Who in a lineup is the stack, the bring-back, or was already mine.
  function marker(l) {
    var d = B.describe(l.players, st.rules);
    var mine = {};
    ctx.lineup().forEach(function (p) { if (p) mine[p.name] = true; });
    return function (p) {
      if (d.qb && (p.name === d.qb.name || d.mates.some(function (m) { return m.name === p.name; })) && d.mates.length) return ['stack', 'ok'];
      if (d.backs.some(function (b) { return b.name === p.name; })) return ['bring-back', 'warn'];
      if (mine[p.name]) return ['mine', ''];
      return null;
    };
  }

  function lineupActions(l) {
    var foot = el('div', 'row section-gap');
    var use = el('button', 'secondary', 'Use this lineup'); use.type = 'button';
    use.addEventListener('click', function () {
      ctx.setLineup(l.players);
      document.getElementById('pd-lineup-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    foot.appendChild(use);
    var save = el('button', 'link', 'Save it'); save.type = 'button';
    save.addEventListener('click', function () {
      save.disabled = true;
      ctx.saveLineup(l.players, (l.stack ? l.stack.split(' \u00b7 ')[0].replace(/ stack:.*$/, ' stack') + ' ' : '') + l.fpts.toFixed(1))
        .then(function () { save.textContent = 'Saved'; }, function () { save.disabled = false; });
    });
    foot.appendChild(save);
    return foot;
  }

  function lineupCard(l, i, res) {
    var card = el('div', 'combo' + (i === 0 ? ' best' : ''));
    var head = el('div', 'head');
    head.appendChild(el('span', 'muted', '#' + (i + 1)));
    head.appendChild(el('span', 'pts', l.fpts.toFixed(1) + ' pts'));
    head.appendChild(el('span', null, money(l.salary)));
    head.appendChild(el('span', 'muted small', l.left > 0 ? money(l.left) + ' left over' : 'every dollar used'));
    if (i > 0 && res.lineups[0]) head.appendChild(el('span', 'muted small', '\u2212' + (res.lineups[0].fpts - l.fpts).toFixed(1) + ' vs #1'));
    card.appendChild(head);
    var why = (l.stack ? l.stack : '') + (l.ceil ? (l.stack ? ' \u00b7 ' : '') + 'ceiling (est.) ' + l.ceil.toFixed(1) : '');
    if (why) card.appendChild(el('div', 'small bld-why', why));
    card.appendChild(lineupTable(l, marker(l)));
    card.appendChild(lineupActions(l));
    return card;
  }

  function pieceCard(pc, i) {
    var card = el('div', 'combo' + (i === 0 ? ' best' : ''));
    var who = el('div', 'bld-piece');
    var q = pc.players[0];
    pc.players.forEach(function (p, k) {
      if (k) who.appendChild(el('span', 'muted', ' + '));
      var one = playerLine(p);
      if (k && q.position === 'QB' && p.team !== q.team) one.appendChild(el('span', 'muted small', ' ' + p.team + ' bring-back'));
      who.appendChild(one);
    });
    card.appendChild(who);
    var sign = pc.over > 0 ? '+' : pc.over < 0 ? '\u2212' : '';
    card.appendChild(el('div', 'small muted', (q.team || '') + (q.opp ? ' v ' + q.opp : '') + ' \u00b7 ' + money(pc.salary) + ' \u00b7 ' + pc.fpts.toFixed(1) + ' proj \u00b7 ' +
      sign + Math.abs(pc.over).toFixed(1) + ' vs $ \u00b7 leaves ' + money(pc.leaves) + (pc.perSlot ? ' (' + money(pc.perSlot) + ' a slot)' : '')));
    var foot = el('div', 'row section-gap');
    if (pc.lineup) {
      foot.appendChild(el('span', 'bld-leads', '\u2192 ' + pc.lineup.fpts.toFixed(1) + ' pt lineup'));
      if (pc.lineup.ceil) foot.appendChild(el('span', 'small muted', 'ceiling (est.) ' + pc.lineup.ceil.toFixed(1)));
    }
    else foot.appendChild(el('span', 'small bad', 'No lineup around it obeys your rules'));
    var add = el('button', 'secondary', 'Add to my lineup'); add.type = 'button';
    add.addEventListener('click', function () {
      var missed = ctx.addPlayers(pc.players);
      if (missed.length) ctx.toast('No open slot for ' + missed.join(', '));
      document.getElementById('pd-lineup-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    foot.appendChild(add);
    if (pc.lineup) {
      var see = el('button', 'link', 'See the lineup'); see.type = 'button';
      var holder = el('div');
      see.addEventListener('click', function () {
        if (holder.firstChild) { holder.textContent = ''; see.textContent = 'See the lineup'; return; }
        var core = {};
        pc.players.forEach(function (p) { core[p.name] = true; });
        holder.appendChild(lineupTable(pc.lineup, function (p) { return core[p.name] ? ['piece', 'ok'] : null; }));
        holder.appendChild(el('div', 'small muted', money(pc.lineup.salary) + ' \u00b7 ' + (pc.lineup.left > 0 ? money(pc.lineup.left) + ' left over' : 'every dollar used')));
        holder.appendChild(lineupActions(pc.lineup));
        see.textContent = 'Hide the lineup';
      });
      foot.appendChild(see);
      card.appendChild(foot);
      card.appendChild(holder);
    } else card.appendChild(foot);
    return card;
  }

  // ---------- wiring ----------
  function mount(c) {
    ctx = c;
    root = document.getElementById('pd-build-card');
    document.getElementById('pd-build-go').addEventListener('click', run);
    document.getElementById('pd-build-more').addEventListener('click', showMore);
    document.getElementById('pd-build-reset').addEventListener('click', function () {
      if (!confirm('Put every Builder rule back to how it started? (Your Avoid list stays.)')) return;
      var avoid = st.rules.avoid;
      st.rules = B.clean({ avoid: avoid });
      st.pend = null; st.group = [];
      changed();
    });
    window.apiFetch('/api/paydirt/builder').then(function (saved) {
      var avoid = st.rules.avoid;
      st.rules = B.clean(saved || {});
      st.rules.avoid = avoid;
      st.loaded = true;
      draw();
    }).catch(function () { st.loaded = true; });
  }

  // The slate, the kickoff window or My lineup changed.
  function refresh(why) {
    if (!ctx || !root) return;
    root.hidden = false;
    if (why === 'slate') { loadLocal(); fillLists(); st.result = null; document.getElementById('pd-build-out').textContent = ''; document.getElementById('pd-build-msg').textContent = ''; document.getElementById('pd-build-more').hidden = true; }
    draw();
    if (st.result) { clearTimeout(st.runTimer); st.runTimer = setTimeout(run, 120); }
  }

  window.PaydirtBuilderUI = { mount: mount, refresh: refresh, run: run, rules: function () { return st.rules; } };
})();
