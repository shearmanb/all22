// Pay Dirt's Builder — lineups, and pieces of lineups, built to the owner's
// rules. Pure math, no DOM, no DB: the browser runs it on the table it already
// holds (paydirt.html loads it as /paydirt-build.js after /paydirt-fill.js) and
// node --test runs it against golden cases, hence public/ and the UMD wrapper.
//
// What it adds to Fill the rest is the RULES — the things a player says out
// loud when he builds by hand:
//   "stack my quarterback with two of his receivers and bring one back"
//   "never a defense against my own players"       "one running back per team"
//   "if I play X, don't play Y"                    "use at least $59,400"
// and the PIECES: not a whole lineup, just the best double stack with a
// bring-back, each one shown with the best lineup that can be built around it.
//
// It does not search by itself. Every lineup still comes out of PaydirtFill.fill
// — the exact branch-and-bound, with its proof that nothing better fits the
// money — driven through that search's hooks (prune / accept / floor). What this
// file does is the part a slot-by-slot search is bad at: a stack is rare among
// all lineups, so instead of rejecting millions of lineups for lacking one, the
// stack is chosen FIRST. Every quarterback x his receivers x the bring-backs is
// a "core"; each core is priced with an upper bound on the best lineup it could
// lead to (its own points + the LP bound on the open slots), cores are taken
// best-bound first, and the moment a core's bound can't beat the lineups already
// in hand, every core after it is skipped unsearched. Same answer as trying them
// all; a fraction of the work.
//
// A rule only ever removes lineups. So the bound stays a bound, and the answer
// is exactly "the most projected points that obey every rule that is on" — or,
// when the search budget runs out first, it says so.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./paydirt-fill'));
  else root.PaydirtBuild = factory(root.PaydirtFill);
})(typeof self !== 'undefined' ? self : this, function (Fill) {
  'use strict';

  var CAP = Fill.SALARY_CAP;
  var SLOTS = Fill.LINEUP_SLOTS;                 // QB RB RB WR WR WR TE FLEX DST
  var FLEX_ALL = Fill.SLOT_POSITIONS.FLEX;       // RB WR TE
  var NODE_TOTAL = 4000000;                      // search budget for one build
  var CORE_CAP = 150000;                         // cores priced before the list is trimmed
  var nameKey = Fill.nameKey;

  // ---------------------------------------------------------------- the rules
  // Every dial, with the value a blank build starts from. FanDuel itself allows
  // at most four players from one team; maxPerTeam can only tighten that.
  var DEFAULTS = {
    stack: 1,              // QB + this many of his own receivers (0 = no stack needed)
    stackRb: false,        // ...a running back counts as one of them
    bringBack: 0,          // players from the QB's opponent, same game
    bringBackRb: false,    // ...a running back counts as one of them
    dst: 'offense',        // 'off' | 'qb' | 'offense': no defense facing my QB / any of my players
    rbDst: false,          // my defense comes with a running back from its own team
    oneRbPerTeam: true,    // never two running backs from one team
    noRbWithQb: false,     // never a running back from my quarterback's team
    pairsNeedQb: false,    // two receivers from one team only when their QB is mine
    maxPerTeam: 4,
    maxPerGame: 0,         // 0 = no limit
    flex: ['RB', 'WR', 'TE'],
    minSpend: 0,           // the lineup uses at least this many dollars
    minSalaryEach: 0,      // nobody cheaper than this (defenses excepted)
    minProjEach: 0,        // nobody projected under this (defenses excepted)
    skipOut: true,         // FanDuel O / IR
    skipQ: false,          // FanDuel Q / D as well
    lock: [],              // must be in
    avoid: [],             // never
    ifThen: [],            // [{ if: sel, then: 'avoid' | 'require', target: sel }]
    groups: [],            // [{ names: [], min, max }]
    count: 5,              // builds to show
    unique: 1,             // each build differs from every other by this many players
    vary: 'players',       // 'players' | 'qb' (one build per quarterback)
    maxExposure: 0,        // no player in more than this % of the builds (0 = no cap)
    rankBy: 'fpts',        // 'fpts' (proved best) | 'ceil' (estimated ceiling)
  };

  // The ceiling estimate. NONE of this is measured by the app: the two tables
  // are provisional starting points, shown and editable on the page, and every
  // number built from them is labelled an estimate there.
  //   spread  how much a player's score swings: SD = spread x sqrt(projection)
  //           (a 20-point QB at 1.8 swings about 8; a 12-point WR at 2.3, 8)
  //   corr    how two players' scores move together, -1..1, by relationship
  // A lineup's swing is sqrt(sum of SD^2 + 2 x sum of corr x SD x SD) and its
  // ceiling is projection + 1.04 swings: the score it beats about 15% of the
  // time, the same line FantasyLabs draws for a player's ceiling.
  var CEIL_Z = 1.04;
  var CEIL_DEFAULTS = {
    spread: { QB: 1.8, RB: 2.2, WR: 2.3, TE: 2.2, DST: 2.2 },
    corr: {
      qbWr: 0.40, qbTe: 0.30, qbRb: 0.10, recRec: 0.05, rbRb: -0.20, rbRec: -0.05, rbDst: 0.20,
      qbOppQb: 0.25, qbOppRec: 0.20, recOppRec: 0.10, dstOppQb: -0.35, dstOppSkill: -0.20,
    },
  };
  var CORR_LABELS = {
    qbWr: 'QB and his own WR', qbTe: 'QB and his own TE', qbRb: 'QB and his own RB',
    recRec: 'Two receivers on one team', rbRb: 'Two RBs on one team', rbRec: 'RB and a receiver on his team',
    rbDst: 'RB and his own defense', qbOppQb: 'The two QBs in a game', qbOppRec: 'QB and a receiver on the other side',
    recOppRec: 'Receivers on opposite sides', dstOppQb: 'Defense and the QB it faces', dstOppSkill: 'Defense and anyone else it faces',
  };

  // Starting points, not strategies the app vouches for: each is the shape the
  // published studies of winning lineups describe for that kind of contest, and
  // every value stays editable.
  var PRESETS = {
    cash: {
      label: 'Cash',
      blurb: 'Head-to-heads and 50/50s: the most projected points, nothing forced. No stack needed.',
      rules: { stack: 0, bringBack: 0, dst: 'offense', oneRbPerTeam: true, pairsNeedQb: false, minSpend: 0, unique: 1, vary: 'players' },
    },
    gpp: {
      label: 'Tournament',
      blurb: 'QB with one of his receivers and one player back from the other side of that game.',
      rules: { stack: 1, bringBack: 1, dst: 'offense', oneRbPerTeam: true, pairsNeedQb: true, minSpend: 59400, unique: 2, vary: 'players' },
    },
    big: {
      label: 'Big field',
      blurb: 'Double stack with a bring-back, one build per quarterback so the builds are truly different.',
      rules: { stack: 2, bringBack: 1, dst: 'offense', oneRbPerTeam: true, pairsNeedQb: true, minSpend: 59400, unique: 3, vary: 'qb' },
    },
  };

  function int(v, lo, hi, dflt) {
    var n = Math.round(Number(v));
    if (!isFinite(n) || v === null || v === undefined || v === '') return dflt;
    return Math.min(hi, Math.max(lo, n));
  }
  function names(list, max) {
    var seen = {}, out = [];
    (Array.isArray(list) ? list : []).forEach(function (n) {
      var s = String(n == null ? '' : n).trim().slice(0, 80), k = nameKey(s);
      if (!k || seen[k] || out.length >= max) return;
      seen[k] = true; out.push(s);
    });
    return out;
  }
  // A selector names who a rule is about: one player, or everyone at a
  // position and/or on a team ("any DAL WR").
  function cleanSel(s) {
    if (!s || typeof s !== 'object') return null;
    if (s.name && nameKey(s.name)) return { name: String(s.name).trim().slice(0, 80) };
    var team = String(s.team || '').trim().toUpperCase().slice(0, 4);
    var pos = String(s.pos || '').trim().toUpperCase();
    if (['QB', 'RB', 'WR', 'TE', 'DST'].indexOf(pos) < 0) pos = '';
    if (!team && !pos) return null;
    var out = {};
    if (team) out.team = team;
    if (pos) out.pos = pos;
    return out;
  }
  function selText(s) {
    if (!s) return '';
    if (s.name) return s.name;
    var pos = s.pos === 'DST' ? 'defense' : s.pos;
    if (s.team && s.pos) return (s.pos === 'DST' ? 'the ' + s.team + ' defense' : 'any ' + s.team + ' ' + pos);
    return s.team ? 'anyone from ' + s.team : 'any ' + pos;
  }

  // Whatever arrives (settings JSON, a form, a preset, nothing) -> a complete,
  // in-range rule set. The one place a rule's limits are written down.
  function clean(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    function bool(k) { return r[k] === undefined || r[k] === null ? DEFAULTS[k] : !!r[k]; }
    var flex = (Array.isArray(r.flex) ? r.flex : DEFAULTS.flex).map(function (p) { return String(p).toUpperCase(); })
      .filter(function (p, i, a) { return FLEX_ALL.indexOf(p) >= 0 && a.indexOf(p) === i; });
    if (!flex.length) flex = DEFAULTS.flex.slice();
    var ifThen = [];
    (Array.isArray(r.ifThen) ? r.ifThen : []).forEach(function (x) {
      if (!x || ifThen.length >= 30) return;
      var a = cleanSel(x['if']), b = cleanSel(x.target);
      if (!a || !b) return;
      ifThen.push({ 'if': a, then: x.then === 'require' ? 'require' : 'avoid', target: b });
    });
    var groups = [];
    (Array.isArray(r.groups) ? r.groups : []).forEach(function (g) {
      if (!g || groups.length >= 12) return;
      var ns = names(g.names, 12);
      if (ns.length < 2) return;
      var min = int(g.min, 0, ns.length, 0), max = int(g.max, 0, ns.length, ns.length);
      if (max < min) max = min;
      if (min === 0 && max >= ns.length) return;        // says nothing
      groups.push({ names: ns, min: min, max: max });
    });
    return {
      stack: int(r.stack, 0, 3, DEFAULTS.stack),
      stackRb: bool('stackRb'),
      bringBack: int(r.bringBack, 0, 2, DEFAULTS.bringBack),
      bringBackRb: bool('bringBackRb'),
      dst: ['off', 'qb', 'offense'].indexOf(r.dst) >= 0 ? r.dst : DEFAULTS.dst,
      rbDst: bool('rbDst'),
      oneRbPerTeam: bool('oneRbPerTeam'),
      noRbWithQb: bool('noRbWithQb'),
      pairsNeedQb: bool('pairsNeedQb'),
      maxPerTeam: int(r.maxPerTeam, 1, 4, DEFAULTS.maxPerTeam),
      maxPerGame: int(r.maxPerGame, 0, 8, DEFAULTS.maxPerGame),
      flex: flex,
      minSpend: int(r.minSpend, 0, CAP, DEFAULTS.minSpend),
      minSalaryEach: int(r.minSalaryEach, 0, 20000, DEFAULTS.minSalaryEach),
      minProjEach: Math.min(40, Math.max(0, Math.round((Number(r.minProjEach) || 0) * 10) / 10)),
      skipOut: bool('skipOut'),
      skipQ: bool('skipQ'),
      lock: names(r.lock, 9),
      avoid: names(r.avoid, 60),
      ifThen: ifThen,
      groups: groups,
      count: int(r.count, 1, 20, DEFAULTS.count),
      unique: int(r.unique, 1, 6, DEFAULTS.unique),
      vary: r.vary === 'qb' ? 'qb' : 'players',
      maxExposure: (function (n) { n = Math.round(Number(n)) || 0; return n <= 0 || n >= 100 ? 0 : Math.max(10, n); })(r.maxExposure),
      rankBy: r.rankBy === 'ceil' ? 'ceil' : 'fpts',
      ceil: cleanCeil(r.ceil),
    };
  }
  function cleanCeil(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    var out = { spread: {}, corr: {} };
    function num(v, lo, hi, dflt) { var n = Number(v); return v === '' || v === null || v === undefined || !isFinite(n) ? dflt : Math.round(Math.min(hi, Math.max(lo, n)) * 100) / 100; }
    Object.keys(CEIL_DEFAULTS.spread).forEach(function (k) { out.spread[k] = num((raw.spread || {})[k], 0, 6, CEIL_DEFAULTS.spread[k]); });
    Object.keys(CEIL_DEFAULTS.corr).forEach(function (k) { out.corr[k] = num((raw.corr || {})[k], -0.9, 0.9, CEIL_DEFAULTS.corr[k]); });
    return out;
  }

  // ------------------------------------------------------------ the ceiling
  function isRec(p) { return p.position === 'WR' || p.position === 'TE'; }
  // Which relationship two players have ('' = none the model knows).
  function relation(a, b) {
    if (!a.team || !b.team) return '';
    var pa = a.position, pb = b.position;
    function has(x, y) { return (pa === x && pb === y) || (pa === y && pb === x); }
    if (a.team === b.team) {
      if (has('QB', 'WR')) return 'qbWr';
      if (has('QB', 'TE')) return 'qbTe';
      if (has('QB', 'RB')) return 'qbRb';
      if (pa === 'RB' && pb === 'RB') return 'rbRb';
      if (has('RB', 'DST')) return 'rbDst';
      if ((pa === 'RB' && isRec(b)) || (pb === 'RB' && isRec(a))) return 'rbRec';
      if (isRec(a) && isRec(b)) return 'recRec';
      return '';
    }
    if (a.opp !== b.team && b.opp !== a.team) return '';
    if (pa === 'QB' && pb === 'QB') return 'qbOppQb';
    if (pa === 'DST' || pb === 'DST') {
      if (pa === pb) return '';
      return has('DST', 'QB') ? 'dstOppQb' : 'dstOppSkill';
    }
    if ((pa === 'QB' && isRec(b)) || (pb === 'QB' && isRec(a))) return 'qbOppRec';
    if (isRec(a) && isRec(b)) return 'recOppRec';
    return '';
  }
  // { mean, sd, ceil, floor, pairs } for a set of players. `pairs` is how many
  // pairs the model had a relationship for — the stack, in a number.
  function ceiling(players, model) {
    var m = cleanCeil(model);
    var list = (players || []).filter(Boolean);
    var mean = 0, variance = 0, pairs = 0, sds = [];
    list.forEach(function (p) {
      var f = Math.max(0, Number(p.fpts) || 0);
      var sd = (m.spread[p.position] || 0) * Math.sqrt(f);
      sds.push(sd); mean += Number(p.fpts) || 0; variance += sd * sd;
    });
    for (var i = 0; i < list.length; i++) for (var j = i + 1; j < list.length; j++) {
      var rel = relation(list[i], list[j]);
      if (!rel || !m.corr[rel]) continue;
      pairs++;
      variance += 2 * m.corr[rel] * sds[i] * sds[j];
    }
    var sd = Math.sqrt(Math.max(0, variance));
    return { mean: round2(mean), sd: round2(sd), ceil: round2(mean + CEIL_Z * sd), floor: round2(mean - CEIL_Z * sd), pairs: pairs };
  }
  function stamp(l, R) {
    if (!l || !l.players) return l;
    var c = ceiling(l.players, R.ceil);
    l.ceil = c.ceil; l.sd = c.sd;
    return l;
  }

  // A preset laid over the rules in hand: it sets the dials it has an opinion
  // on and leaves the owner's own players, pairs and groups alone.
  function applyPreset(rules, key) {
    var base = clean(rules), p = PRESETS[key];
    if (!p) return base;
    Object.keys(p.rules).forEach(function (k) { base[k] = p.rules[k]; });
    return clean(base);
  }
  // Which preset the rules currently equal on the dials a preset sets ('' = none).
  function presetOf(rules) {
    var r = clean(rules), hit = '';
    Object.keys(PRESETS).forEach(function (key) {
      if (hit) return;
      var p = PRESETS[key].rules;
      if (Object.keys(p).every(function (k) { return String(r[k]) === String(p[k]); })) hit = key;
    });
    return hit;
  }

  // The rules in a few plain phrases, for the line above the Build button.
  function summary(rules, opts) {
    var r = clean(rules), out = [];
    var lineupMode = !opts || opts.mode !== 'piece';
    if (lineupMode) {
      if (r.stack) out.push('QB + ' + r.stack + ' of his ' + (r.stackRb ? 'teammates' : 'receivers'));
      else if (!r.bringBack) out.push('no stack needed');
      if (r.bringBack) out.push(r.bringBack + ' bring-back' + (r.bringBack === 1 ? '' : 's'));
    }
    if (r.dst === 'offense') out.push('no defense against my players');
    else if (r.dst === 'qb') out.push('no defense against my QB');
    if (r.oneRbPerTeam) out.push('one RB per team');
    if (r.noRbWithQb) out.push('no RB with my QB');
    if (r.pairsNeedQb) out.push('receiver pairs only in my QB\'s game');
    if (r.rbDst) out.push('defense with its own RB');
    if (r.maxPerTeam < 4) out.push('max ' + r.maxPerTeam + ' per team');
    if (r.maxPerGame) out.push('max ' + r.maxPerGame + ' per game');
    if (r.flex.length < 3) out.push('Flex is ' + r.flex.join(' or '));
    if (r.minSpend) out.push('spend $' + r.minSpend.toLocaleString() + '+');
    if (r.minSalaryEach) out.push('nobody under $' + r.minSalaryEach.toLocaleString());
    if (r.minProjEach) out.push('nobody projected under ' + r.minProjEach);
    if (r.skipQ) out.push('no questionable players');
    if (r.avoid.length) out.push(r.avoid.length + ' avoided');
    var own = r.ifThen.length + r.groups.length;
    if (own) out.push(own + ' of my own rule' + (own === 1 ? '' : 's'));
    if (lineupMode && r.rankBy === 'ceil') out.push('ranked by ceiling (est.)');
    if (lineupMode && r.count > 1 && r.maxExposure) out.push('nobody in more than ' + r.maxExposure + '% of builds');
    if (lineupMode && r.count > 1) out.push(r.vary === 'qb' ? 'a different QB each build' : r.unique > 1 ? r.unique + ' different players per build' : '');
    return out.filter(Boolean);
  }

  // What the owner typed into a rule box -> a selector. "Any DAL WR", "any WR",
  // "DAL defense", "anyone from DAL", or a player (the list's "Name (POS TEAM)"
  // form, a full name, or the start of exactly one name). Returns
  // { sel } or { error } in words.
  function parseSel(text, rows) {
    var raw = String(text || '').trim();
    if (!raw) return { error: 'Type a player, or something like "any DAL WR".' };
    var teams = {};
    (rows || []).forEach(function (r) { if (r && r.team) teams[r.team] = true; });
    var m;
    function team(t) { t = String(t).toUpperCase(); return teams[t] ? t : null; }
    if ((m = raw.match(/^any(?:one)?\s+(?:from\s+)?([A-Za-z]{2,3})\s+(QB|RB|WR|TE)s?$/i)) && team(m[1])) return { sel: { team: team(m[1]), pos: m[2].toUpperCase() } };
    if ((m = raw.match(/^any\s+(QB|RB|WR|TE)s?$/i))) return { sel: { pos: m[1].toUpperCase() } };
    if ((m = raw.match(/^any\s+(?:defense|def|dst)$/i))) return { sel: { pos: 'DST' } };
    if ((m = raw.match(/^(?:the\s+)?([A-Za-z]{2,3})\s+(?:defense|def|dst|d\/st)$/i)) && team(m[1])) return { sel: { team: team(m[1]), pos: 'DST' } };
    if ((m = raw.match(/^any(?:one|body)?\s+(?:from|on)\s+([A-Za-z]{2,3})$/i)) && team(m[1])) return { sel: { team: team(m[1]) } };
    var q = nameKey(raw.replace(/\s*\([^)]*\)\s*$/, ''));
    if (!q) return { error: 'Type a player, or something like "any DAL WR".' };
    var list = (rows || []).filter(Boolean);
    var exact = list.filter(function (r) { return nameKey(r.name) === q || (r.fd_name && nameKey(r.fd_name) === q); });
    var hits = exact.length ? exact : list.filter(function (r) { return nameKey(r.name).indexOf(q) === 0 || (r.fd_name && nameKey(r.fd_name).indexOf(q) === 0); });
    if (!hits.length) return { error: 'No player on this slate is named "' + raw + '".' };
    if (hits.length > 1) return { error: hits.length + ' players match "' + raw + '" — pick one from the list.' };
    return { sel: { name: hits[0].name }, row: hits[0] };
  }

  // ------------------------------------------------------- rules -> checks
  function isCatcher(r) { return r.position === 'WR' || r.position === 'TE'; }
  function gameOf(r) {
    if (!r.team || !r.opp) return '';
    return r.team < r.opp ? r.team + '@' + r.opp : r.opp + '@' + r.team;
  }
  function isQuestionable(r) { var i = String(r.injury || '').toUpperCase(); return i === 'Q' || i === 'D'; }

  function compile(raw) {
    var R = clean(raw);
    // A row's name key is asked for at every node of the search; rows are the
    // same objects throughout, so it is worked out once per row.
    var kcache = typeof WeakMap === 'function' ? new WeakMap() : null;
    function keysOf(r) {
      var k = kcache && kcache.get(r);
      if (!k) { k = [nameKey(r.name), r.fd_name ? nameKey(r.fd_name) : '']; if (kcache) kcache.set(r, k); }
      return k;
    }
    function matcher(sel) {
      if (sel.name) { var k = nameKey(sel.name); return function (r) { var ks = keysOf(r); return ks[0] === k || ks[1] === k; }; }
      return function (r) { return (!sel.team || r.team === sel.team) && (!sel.pos || r.position === sel.pos); };
    }
    var ifs = R.ifThen.map(function (x) { return { a: matcher(x['if']), b: matcher(x.target), then: x.then, src: x }; });
    var avoidIfs = ifs.filter(function (x) { return x.then === 'avoid'; });
    var needIfs = ifs.filter(function (x) { return x.then === 'require'; });
    var groups = R.groups.map(function (g) {
      var keys = {}; g.names.forEach(function (n) { keys[nameKey(n)] = true; });
      return { has: function (r) { var ks = keysOf(r); return !!(keys[ks[0]] || (ks[1] && keys[ks[1]])); }, min: g.min, max: g.max, src: g };
    });
    var maxGroups = groups.filter(function (g) { return g.max < g.src.names.length; });
    var minGroups = groups.filter(function (g) { return g.min > 0; });

    function isMate(r) { return isCatcher(r) || (R.stackRb && r.position === 'RB'); }
    function isBack(r) { return isCatcher(r) || (R.bringBackRb && r.position === 'RB'); }

    // Can `row` join the players in `a` (and `b`, a second list, so the search
    // never has to glue two arrays together at every node)? Every test here is
    // true of the pair, or of the count, no matter who is added later — which
    // is what lets the search drop the whole branch. Returns 0 when he can;
    // with `text`, '' or the reason in the owner's words.
    function clash(row, a, b, text) {
      var pos = row.position, team = row.team, opp = row.opp;
      var n1 = a.length, n = n1 + (b ? b.length : 0), i, o;
      var teamN = 0, gameN = 0, qb = pos === 'QB' ? row : null;
      var isDst = pos === 'DST', isRb = pos === 'RB';
      for (i = 0; i < n; i++) {
        o = i < n1 ? a[i] : b[i - n1];
        if (team && o.team === team) teamN++;
        if (R.maxPerGame && team && opp && ((o.team === team && o.opp === opp) || (o.team === opp && o.opp === team))) gameN++;
        if (!qb && o.position === 'QB') qb = o;
        if (R.dst !== 'off') {
          if (isDst) {
            if (opp && o.position !== 'DST' && o.team === opp && (R.dst === 'offense' || o.position === 'QB')) return text ? 'the ' + row.name + ' defense faces ' + o.name : 1;
          } else if (o.position === 'DST' && team && o.opp === team && (R.dst === 'offense' || pos === 'QB')) return text ? 'the ' + o.name + ' defense faces ' + row.name : 1;
        }
        if (R.oneRbPerTeam && isRb && team && o.position === 'RB' && o.team === team) return text ? 'two running backs from ' + team + ' (' + both(o.name, row.name) + ')' : 1;
        if (R.noRbWithQb && team && o.team === team && ((isRb && o.position === 'QB') || (pos === 'QB' && o.position === 'RB'))) return text ? 'a running back with his own quarterback (' + both(o.name, row.name) + ')' : 1;
      }
      if (team && teamN >= R.maxPerTeam) return text ? 'more than ' + R.maxPerTeam + ' players from ' + team : 1;
      if (R.maxPerGame && gameN >= R.maxPerGame) return text ? 'more than ' + R.maxPerGame + ' players from ' + gameOf(row).replace('@', ' @ ') : 1;
      // Two receivers from one team want their quarterback: without him they
      // split the same targets. The quarterback's own game is the exception —
      // both sides of it are the stack.
      if (R.pairsNeedQb && qb) {
        if (pos === 'QB') {
          var seen = {};
          for (i = 0; i < n; i++) {
            o = i < n1 ? a[i] : b[i - n1];
            if (!isCatcher(o) || !o.team || o.team === team || o.team === opp) continue;
            if (seen[o.team]) return text ? 'two ' + o.team + ' receivers (' + both(seen[o.team], o.name) + ') outside your quarterback\'s game' : 1;
            seen[o.team] = o.name;
          }
        } else if (isCatcher(row) && team && team !== qb.team && team !== qb.opp) {
          for (i = 0; i < n; i++) {
            o = i < n1 ? a[i] : b[i - n1];
            if (isCatcher(o) && o.team === team) return text ? 'two ' + team + ' receivers (' + both(o.name, row.name) + ') outside your quarterback\'s game' : 1;
          }
        }
      }
      for (var x = 0; x < avoidIfs.length; x++) {
        var rule = avoidIfs[x], isA = rule.a(row), isB = rule.b(row);
        if (!isA && !isB) continue;
        for (i = 0; i < n; i++) {
          o = i < n1 ? a[i] : b[i - n1];
          if ((isA && rule.b(o)) || (isB && rule.a(o))) return text ? 'your rule: with ' + selText(rule.src['if']) + ', never ' + selText(rule.src.target) + ' (' + both(row.name, o.name) + ')' : 1;
        }
      }
      for (var y = 0; y < maxGroups.length; y++) {
        var grp = maxGroups[y];
        if (!grp.has(row)) continue;
        var cnt = 0;
        for (i = 0; i < n; i++) if (grp.has(i < n1 ? a[i] : b[i - n1])) cnt++;
        if (cnt >= grp.max) return text ? 'more than ' + grp.max + ' of ' + grp.src.names.join(' / ') : 1;
      }
      return text ? '' : 0;
    }

    // What a FINISHED set of players still owes: rules that are about having
    // something, which no single pair can show. `players` is everyone.
    function owes(players, spent) {
      var out = [], i, p;
      var qb = null;
      for (i = 0; i < players.length; i++) if (players[i].position === 'QB') { qb = players[i]; break; }
      if (R.stack > 0 || R.bringBack > 0) {
        if (!qb) out.push('no quarterback to stack');
        else {
          var m = 0, bk = 0;
          for (i = 0; i < players.length; i++) {
            p = players[i];
            if (p === qb) continue;
            if (p.team && p.team === qb.team && isMate(p)) m++;
            else if (qb.opp && p.team === qb.opp && isBack(p)) bk++;
          }
          if (m < R.stack) out.push(qb.name + ' has ' + m + ' of his own receivers, the stack rule wants ' + R.stack);
          if (bk < R.bringBack) out.push(bk + ' bring-back' + (bk === 1 ? '' : 's') + ' from ' + (qb.opp || 'the other side') + ', the rule wants ' + R.bringBack);
        }
      }
      if (R.rbDst) {
        var d = null;
        for (i = 0; i < players.length; i++) if (players[i].position === 'DST') { d = players[i]; break; }
        if (d && !players.some(function (q) { return q.position === 'RB' && q.team && q.team === d.team; })) out.push('the ' + d.name + ' defense has no running back from its own team');
      }
      for (var x = 0; x < needIfs.length; x++) {
        var rule = needIfs[x];
        for (var k = 0; k < players.length; k++) {
          if (!rule.a(players[k])) continue;
          var who = players[k], met = false;
          for (var q2 = 0; q2 < players.length; q2++) if (players[q2] !== who && rule.b(players[q2])) { met = true; break; }
          if (!met) { out.push('your rule: ' + who.name + ' needs ' + selText(rule.src.target)); break; }
        }
      }
      for (var y = 0; y < minGroups.length; y++) {
        var cnt = 0;
        for (var g2 = 0; g2 < players.length; g2++) if (minGroups[y].has(players[g2])) cnt++;
        if (cnt < minGroups[y].min) out.push('needs ' + minGroups[y].min + ' of ' + minGroups[y].src.names.join(' / ') + ', has ' + cnt);
      }
      if (R.minSpend && spent < R.minSpend) out.push('spends $' + spent.toLocaleString() + ', under your $' + R.minSpend.toLocaleString() + ' minimum');
      return out;
    }

    return { rules: R, clash: clash, owes: owes, isMate: isMate, isBack: isBack, keysOf: keysOf };
  }

  // Everything wrong with a lineup under the rules, in words. A partial lineup
  // is only checked for what is already broken (two players who can't share a
  // lineup); what it still OWES — its stack, its dollars — is listed once full.
  // Two names, always in the same order, so one broken pair is one sentence
  // whichever of the two the check happened to reach first.
  function both(a, b) { return a < b ? a + ', ' + b : b + ', ' + a; }

  function check(players, rawRules) {
    var C = compile(rawRules);
    var list = (players || []).filter(Boolean);
    var out = [], seen = {};
    function add(t) { if (t && !seen[t]) { seen[t] = true; out.push(t); } }
    // Each player against everyone else, so the answer doesn't depend on the
    // order they were added in (the receivers rule reads the quarterback).
    for (var i = 0; i < list.length; i++) add(C.clash(list[i], list.slice(0, i), list.slice(i + 1), true));
    var salary = 0;
    list.forEach(function (p) { salary += Number(p.salary) || 0; });
    if (salary > CAP) add('over FanDuel\'s $' + CAP.toLocaleString() + ' cap by $' + (salary - CAP).toLocaleString());
    if (list.length >= SLOTS.length) C.owes(list, salary).forEach(add);
    return out;
  }

  // ------------------------------------------------------------- the lineup
  // Where a player goes in the nine slots: his own position first, then Flex
  // when the rules let his position flex. -1 = no room.
  function place(lineup, row, flexOk) {
    var flex = -1;
    for (var j = 0; j < SLOTS.length; j++) {
      if (lineup[j]) continue;
      if (SLOTS[j] === 'FLEX') { if (flex < 0 && flexOk.indexOf(row.position) >= 0) flex = j; continue; }
      if (SLOTS[j] === row.position) return j;
    }
    return flex;
  }
  function openSlots(lineup) {
    var out = [];
    for (var j = 0; j < SLOTS.length; j++) if (!lineup[j]) out.push(SLOTS[j]);
    return out;
  }
  function combos(list, k) {
    var out = [];
    if (k <= 0) return [[]];
    if (list.length < k) return out;
    (function go(start, acc) {
      if (acc.length === k) { out.push(acc.slice()); return; }
      for (var i = start; i <= list.length - (k - acc.length); i++) { acc.push(list[i]); go(i + 1, acc); acc.pop(); }
    })(0, []);
    return out;
  }
  function round2(n) { return Math.round(n * 100) / 100; }
  function setKey(players) { return players.map(function (p) { return nameKey(p.name); }).sort().join('|'); }

  // What a lineup IS, for the line under it: its quarterback's stack, the
  // bring-backs, and how the money and the teams fall.
  function describe(players, rawRules) {
    var C = compile(rawRules);
    var list = (players || []).filter(Boolean);
    var qb = list.filter(function (p) { return p.position === 'QB'; })[0] || null;
    var mates = [], backs = [];
    if (qb) list.forEach(function (p) {
      if (p === qb) return;
      if (p.team && p.team === qb.team && C.isMate(p)) mates.push(p);
      else if (qb.opp && p.team === qb.opp && C.isBack(p)) backs.push(p);
    });
    var teams = {}, games = {};
    list.forEach(function (p) { if (p.team) teams[p.team] = (teams[p.team] || 0) + 1; var g = gameOf(p); if (g) games[g] = (games[g] || 0) + 1; });
    var text = !qb ? '' : mates.length
      ? qb.team + ' stack: ' + [qb].concat(mates).map(function (p) { return p.name; }).join(' + ') +
        (backs.length ? ' · bring-back ' + backs.map(function (p) { return p.name; }).join(', ') : '')
      : qb.name + ' with no receiver of his own' + (backs.length ? ' · ' + backs.map(function (p) { return p.name; }).join(', ') + ' from the other side' : '');
    return { qb: qb, mates: mates, backs: backs, teams: Object.keys(teams).length, games: Object.keys(games).length, text: text, rules: C.rules };
  }

  // ---------------------------------------------------------------- build()
  // rows  Pay Dirt's table rows (the kickoff window's pool, when one is chosen).
  // opts  { lineup: [9 rows|null]  players already in — they stay, and count
  //                                toward every rule,
  //         limit                  lineups wanted (default rules.count),
  //         group: 'core'          best lineup per core instead of best overall
  //                                (pieces() uses it),
  //         floor                  only lineups projecting more than this,
  //         differFrom: [[rows]]   each lineup must differ from these by
  //                                rules.unique players }
  // Returns { lineups: [{ players (FanDuel slot order, each with .slot), salary,
  //   fpts, left, stack }], error, notes: [], truncated, cores, searched }
  function build(rows, rawRules, opts) {
    opts = opts || {};
    var C = compile(rawRules), R = C.rules;
    var out = { lineups: [], error: null, notes: [], truncated: false, rules: R, cores: 0, searched: 0, nodes: 0 };
    var lineup = SLOTS.map(function (s, i) { return (opts.lineup && opts.lineup[i]) || null; });

    var byName = {};
    (rows || []).forEach(function (r) {
      if (!r) return;
      byName[nameKey(r.name)] = r;
      if (r.fd_name) byName[nameKey(r.fd_name)] = byName[nameKey(r.fd_name)] || r;
    });
    function inLineup(r) { var k = nameKey(r.name); return lineup.some(function (x) { return x && nameKey(x.name) === k; }); }

    // Locked players go in first; they are the owner's call, so the injury and
    // price filters don't apply to them.
    for (var li = 0; li < R.lock.length; li++) {
      var lr = byName[nameKey(R.lock[li])];
      if (!lr) { out.notes.push(R.lock[li] + ' is locked but isn\'t in this pool, so he was left out.'); continue; }
      if (inLineup(lr)) continue;
      var at = place(lineup, lr, FLEX_ALL);
      if (at < 0) { out.error = 'No open slot for ' + lr.name + ' — you have locked more ' + lr.position + 's than a lineup holds.'; return out; }
      lineup[at] = lr;
    }
    var fixed = lineup.filter(Boolean);
    for (var fi = 1; fi < fixed.length; fi++) {
      var why = C.clash(fixed[fi], fixed.slice(0, fi), null, true);
      if (why) { out.error = 'The players already in break a rule that is on: ' + why + '. Turn that rule off, or take one of them out.'; return out; }
    }
    var spent = 0, basePts = 0;
    fixed.forEach(function (p) { spent += Number(p.salary) || 0; basePts += Number(p.fpts) || 0; });
    var budget = CAP - spent;
    if (budget < 0) { out.error = 'The players already in cost $' + spent.toLocaleString() + ', over FanDuel\'s $' + CAP.toLocaleString() + ' cap.'; return out; }
    if (!openSlots(lineup).length) { out.error = 'The lineup is already full.'; return out; }

    var avoid = {};
    R.avoid.forEach(function (n) { avoid[nameKey(n)] = true; });
    (opts.exclude || []).forEach(function (n) { avoid[nameKey(n)] = true; });
    var pool = (rows || []).filter(function (r) {
      if (!r || !isFinite(Number(r.salary)) || !isFinite(Number(r.fpts))) return false;
      if (inLineup(r)) return false;
      if (avoid[nameKey(r.name)] || (r.fd_name && avoid[nameKey(r.fd_name)])) return false;
      if (R.skipOut && Fill.isOut(r)) return false;
      if (R.skipQ && isQuestionable(r)) return false;
      if (r.position !== 'DST') {
        if (R.minSalaryEach && r.salary < R.minSalaryEach) return false;
        if (R.minProjEach && r.fpts < R.minProjEach) return false;
      }
      return true;
    });

    // ---- cores: the stack, chosen before the search rather than hoped for ----
    var lockedQb = fixed.filter(function (p) { return p.position === 'QB'; })[0] || null;
    var needStack = R.stack > 0 || R.bringBack > 0;
    var cores = [];
    if (opts.cores) cores = opts.cores.map(function (c) { return { players: c.slice() }; });
    else if (!needStack) cores.push({ players: [] });
    else {
      var qbs = lockedQb ? [lockedQb] : pool.filter(function (r) { return r.position === 'QB'; });
      if (!qbs.length) { out.error = 'No quarterback is left to stack.'; return out; }
      var trimmed = false;
      qbs.forEach(function (qb) {
        var mates = [], opps = [], haveM = 0, haveB = 0;
        fixed.forEach(function (p) {
          if (p === qb) return;
          if (p.team && p.team === qb.team && C.isMate(p)) haveM++;
          else if (qb.opp && p.team === qb.opp && C.isBack(p)) haveB++;
        });
        var needM = Math.max(0, R.stack - haveM), needB = Math.max(0, R.bringBack - haveB);
        pool.forEach(function (r) {
          if (needM && r.team && r.team === qb.team && C.isMate(r)) mates.push(r);
          else if (needB && qb.opp && r.team === qb.opp && C.isBack(r)) opps.push(r);
        });
        if (mates.length < needM || opps.length < needB) return;
        // A team's fifteenth receiver is never the stack; the cut only bites on
        // a triple stack with two bring-backs, and it is reported when it does.
        var byPts = function (a, b) { return b.fpts - a.fpts; };
        if (mates.length > 12) { mates.sort(byPts); mates.length = 12; trimmed = true; }
        if (opps.length > 12) { opps.sort(byPts); opps.length = 12; trimmed = true; }
        var ms = combos(mates, needM), bs = combos(opps, needB);
        for (var a = 0; a < ms.length && cores.length < CORE_CAP; a++) {
          for (var b = 0; b < bs.length && cores.length < CORE_CAP; b++) {
            cores.push({ qb: qb, players: (lockedQb ? [] : [qb]).concat(ms[a], bs[b]) });
          }
        }
      });
      if (cores.length >= CORE_CAP) { trimmed = true; }
      if (trimmed) out.notes.push('Only each team\'s twelve best-projected receivers were tried as stack partners.');
      if (!cores.length) {
        out.error = (lockedQb ? lockedQb.name + ' doesn\'t have ' : 'No quarterback in this pool has ') +
          (R.stack ? R.stack + ' projected receiver' + (R.stack === 1 ? '' : 's') + ' of his own' : '') +
          (R.stack && R.bringBack ? ' and ' : '') +
          (R.bringBack ? R.bringBack + ' bring-back' + (R.bringBack === 1 ? '' : 's') + ' on the other side' : '') +
          ' left to choose from. Loosen the stack, or check Avoid and the kickoff filter.';
        return out;
      }
    }

    // ---- price every core: place it, test it, bound the best lineup it leads to
    var upperBySig = {};
    function upperFor(sig) {
      if (!upperBySig[sig]) {
        var b = Fill.fill(pool, { budget: CAP, slots: sig.split(','), boundOnly: true, skipOut: false, flex: R.flex });
        upperBySig[sig] = b.upper;
      }
      return upperBySig[sig];
    }
    var ready = [];
    cores.forEach(function (core, ci) {
      var lu = lineup.slice(), sal = 0, pts = 0, ok = true, sofar = fixed.slice();
      for (var i = 0; i < core.players.length && ok; i++) {
        var p = core.players[i];
        if (C.clash(p, sofar, null, false)) { ok = false; break; }
        var slot = place(lu, p, R.flex);
        if (slot < 0) { ok = false; break; }
        lu[slot] = p; sofar.push(p);
        sal += Number(p.salary); pts += Number(p.fpts);
      }
      if (!ok || sal > budget) return;
      var open = openSlots(lu);
      var ub = basePts + pts + (open.length ? upperFor(open.join(','))(budget - sal) : 0);
      if (!(ub > -Infinity)) return;
      ready.push({ id: ci, core: core, lineup: lu, open: open, salary: sal, fpts: pts, all: sofar, ub: ub });
    });
    out.cores = ready.length;
    if (!ready.length) {
      out.error = needStack && !opts.cores
        ? 'No stack fits: every quarterback\'s stack either costs more than the $' + budget.toLocaleString() + ' you have, has no open slot, or breaks a rule that is on.'
        : 'Nothing fits the open slots for $' + budget.toLocaleString() + ' under the rules that are on.';
      return out;
    }
    ready.sort(function (a, b) { return b.ub - a.ub; });
    if (opts.priceOnly) { out.priced = ready; return out; }

    // ---- search, best bound first ----
    var want = Math.max(1, Math.round(Number(opts.limit)) || R.count);
    var byGroup = opts.group === 'core' ? function (c) { return 'c' + c.id; }
      : opts.group === 'qb' ? function (c, players) { var q = players.filter(function (p) { return p.position === 'QB'; })[0]; return q ? nameKey(q.name) : 'c' + c.id; }
      : null;
    var kept = [];                 // best first; one per set (and per group, when grouping)
    var keys = {}, groupAt = {};
    var floor0 = isFinite(Number(opts.floor)) && opts.floor !== undefined && opts.floor !== null ? Number(opts.floor) : -Infinity;
    function threshold() { return kept.length >= want ? Math.max(floor0, kept[want - 1].fpts) : floor0; }
    function better(a, b) { return a.fpts > b.fpts || (a.fpts === b.fpts && a.salary < b.salary); }
    function keep(entry, group) {
      var key = setKey(entry.players);
      if (keys[key]) return;
      if (group !== null && groupAt[group]) {
        if (!better(entry, groupAt[group])) return;
        var old = kept.indexOf(groupAt[group]);
        if (old >= 0) { delete keys[setKey(kept[old].players)]; kept.splice(old, 1); }
      }
      var at = kept.length;
      while (at > 0 && better(entry, kept[at - 1])) at--;
      kept.splice(at, 0, entry);
      keys[key] = true;
      if (group !== null) groupAt[group] = entry;
      if (kept.length > want) {
        var gone = kept.pop();
        delete keys[setKey(gone.players)];
        if (group !== null) Object.keys(groupAt).forEach(function (gk) { if (groupAt[gk] === gone) delete groupAt[gk]; });
      }
    }
    // Variety: a lineup too like one already chosen. Shared players only ever
    // grow as a lineup fills, so this cuts a branch as soon as it is true.
    var differ = (opts.differFrom || []).map(function (l) { var s = {}; l.forEach(function (p) { if (p) s[nameKey(p.name)] = true; }); return s; });
    var maxShared = SLOTS.length - R.unique;
    function tooAlike(a, b, extra) {
      for (var d = 0; d < differ.length; d++) {
        var n = extra && differ[d][C.keysOf(extra)[0]] ? 1 : 0, i;
        for (i = 0; i < a.length; i++) if (differ[d][C.keysOf(a[i])[0]]) n++;
        if (b) for (i = 0; i < b.length; i++) if (differ[d][C.keysOf(b[i])[0]]) n++;
        if (n > maxShared) return true;
      }
      return false;
    }
    function finish(c, picks) {
      var lu = c.lineup.slice();
      picks.forEach(function (p) {
        for (var j = 0; j < SLOTS.length; j++) if (!lu[j] && SLOTS[j] === p.slot) { lu[j] = p; return; }
      });
      var players = lu.map(function (p, j) { var q = {}; Object.keys(p).forEach(function (k) { q[k] = p[k]; }); q.slot = SLOTS[j]; return q; });
      var sal = 0, pts = 0;
      players.forEach(function (p) { sal += Number(p.salary); pts += Number(p.fpts); });
      return { players: players, salary: sal, fpts: round2(pts), left: CAP - sal, core: c.core.players.map(function (p) { return p.name; }) };
    }

    var nodesLeft = NODE_TOTAL;
    for (var r = 0; r < ready.length; r++) {
      var c = ready[r];
      var thr = threshold();
      if (c.ub <= thr) break;                      // sorted: nothing after this can beat what's kept
      var gfloor = thr;
      // One build per quarterback: a core only matters if it beats the build
      // that quarterback already has.
      if (opts.group === 'qb' && c.core.qb && groupAt[nameKey(c.core.qb.name)]) {
        gfloor = Math.max(gfloor, groupAt[nameKey(c.core.qb.name)].fpts);
        if (c.ub <= gfloor) continue;
      }
      if (!c.open.length) {
        if ((differ.length && tooAlike(c.all)) || C.owes(c.all, spent + c.salary).length) continue;
        if (basePts + c.fpts > gfloor) keep(finish(c, []), byGroup ? byGroup(c, c.all) : null);
        continue;
      }
      out.searched++;
      var coreNames = c.core.players.map(function (p) { return p.name; });
      var base = basePts + c.fpts;
      var res = Fill.fill(pool, {
        budget: budget - c.salary, slots: c.open, exclude: coreNames, skipOut: false, flex: R.flex,
        limit: byGroup ? 1 : want,
        minSalary: Math.max(0, R.minSpend - spent - c.salary),
        floor: gfloor - base,
        nodeCap: Math.max(1000, nodesLeft),
        prune: (function (all) {
          return function (row, picked) {
            if (C.clash(row, all, picked, false)) return true;
            return differ.length ? tooAlike(all, picked, row) : false;
          };
        })(c.all),
        accept: (function (all, sal) {
          return function (picked) {
            var every = all.concat(picked);
            var s = sal;
            for (var i = 0; i < picked.length; i++) s += picked[i].salary;
            return !C.owes(every, s).length;
          };
        })(c.all, spent + c.salary),
      });
      nodesLeft -= res.nodes || 0;
      out.nodes += res.nodes || 0;
      if (res.truncated) out.truncated = true;
      (res.combos || []).forEach(function (combo) {
        var entry = finish(c, combo.players);
        keep(entry, byGroup ? byGroup(c, entry.players) : null);
      });
      if (nodesLeft <= 0) { out.truncated = true; break; }
    }
    out.lineups = kept.map(function (l) { l.stack = describe(l.players, R).text; return l; });
    if (!out.lineups.length && !out.error) {
      out.error = floor0 > -Infinity ? null
        : 'No lineup obeys every rule that is on' + (R.minSpend ? ' and spends $' + R.minSpend.toLocaleString() : '') + '. Loosen one — the usual culprits are the minimum spend, a pair rule and the bring-back.';
    }
    if (out.truncated) out.notes.push('The search ran out of its budget on this slate with these rules, so these are the best found, not proven best.');
    return out;
  }

  // ------------------------------------------------------------- variety
  // The builds to show: `count` lineups, each differing from every other by
  // rules.unique players — or, with vary: 'qb', the best lineup for each of the
  // best quarterbacks. The first is the true best; each next is the best lineup
  // that is different enough from the ones before it.
  // How many builds one player may appear in (Infinity = no cap).
  function exposureCap(R, count) { return R.maxExposure ? Math.max(1, Math.floor(count * R.maxExposure / 100 + 1e-9)) : Infinity; }
  function shares(a, b) {
    var k = {}, n = 0;
    a.forEach(function (p) { k[nameKey(p.name)] = true; });
    b.forEach(function (p) { if (k[nameKey(p.name)]) n++; });
    return n;
  }

  // builds(): the lineups the owner sees. Three things can shape the list
  // beyond "the best N": variety (differ by `unique` players, or a different
  // quarterback each), an exposure cap, and ranking by estimated ceiling.
  //  - Ranked by projection, every build is PROVED: the best lineup that obeys
  //    the rules and is different enough from the builds before it.
  //  - Ranked by ceiling, the estimate is not something the search can prove a
  //    best for, so it ranks a wide candidate list (the best build for each of
  //    the 300 best stacks, plus the 100 best builds overall) — and says so.
  // Every lineup carries .ceil and .sd either way.
  function builds(rows, rawRules, opts) {
    opts = opts || {};
    var R = clean(rawRules);
    var count = Math.max(1, Math.round(Number(opts.limit)) || R.count);
    var mine = {};
    (opts.lineup || []).forEach(function (p) { if (p) mine[nameKey(p.name)] = true; });
    var hasQb = (opts.lineup || []).some(function (p) { return p && p.position === 'QB'; });
    var cap = exposureCap(R, count);
    var out;
    if (R.rankBy === 'ceil') {
      var wide = build(rows, R, { lineup: opts.lineup, limit: 300, group: 'core' });
      if (wide.error) { wide.vary = R.vary; return wide; }
      var top = build(rows, R, { lineup: opts.lineup, limit: 100 });
      var seen = {}, cands = [];
      wide.lineups.concat(top.lineups || []).forEach(function (l) {
        var k = setKey(l.players);
        if (seen[k]) return;
        seen[k] = true; cands.push(stamp(l, R));
      });
      cands.sort(function (a, b) { return (b.ceil - a.ceil) || (b.fpts - a.fpts); });
      var chosen = [], uses = {}, qbs = {};
      for (var ci = 0; ci < cands.length && chosen.length < count; ci++) {
        var c = cands[ci], qb = c.players[0];
        if (R.vary === 'qb' && !hasQb && qbs[nameKey(qb.name)]) continue;
        if (chosen.some(function (x) { return 9 - shares(x.players, c.players) < R.unique; })) continue;
        if (c.players.some(function (p) { var k = nameKey(p.name); return !mine[k] && (uses[k] || 0) >= cap; })) continue;
        chosen.push(c);
        qbs[nameKey(qb.name)] = true;
        c.players.forEach(function (p) { var k = nameKey(p.name); uses[k] = (uses[k] || 0) + 1; });
      }
      out = wide;
      out.candidates = cands.length;
      out.lineups = chosen;
      out.truncated = wide.truncated || top.truncated;
      out.notes.push('Ranked by ceiling (est.) among the ' + cands.length.toLocaleString() + ' best-projected builds under your rules — an estimate from the spreads and correlations shown under Rules, not a proved best.');
      // The candidate list ran dry before the variety and exposure settings
      // were satisfied: finish with the proved search, which can always look
      // further (the best-projected build that still fits), and say so.
      var fromList = chosen.length;
      while (chosen.length < count) {
        var ex = Object.keys(uses).filter(function (k) { return !mine[k] && uses[k] >= cap; });
        if (R.vary === 'qb' && !hasQb) ex = ex.concat(Object.keys(qbs));
        var more = build(rows, R, { lineup: opts.lineup, limit: 1, exclude: ex, differFrom: chosen.map(function (l) { return l.players; }) });
        out.nodes += more.nodes; out.searched += more.searched;
        if (more.truncated) out.truncated = true;
        if (more.error || !more.lineups.length) break;
        var add = stamp(more.lineups[0], R);
        chosen.push(add);
        qbs[nameKey(add.players[0].name)] = true;
        add.players.forEach(function (p) { var k = nameKey(p.name); uses[k] = (uses[k] || 0) + 1; });
      }
      out.lineups = chosen;
      if (chosen.length > fromList) out.notes.push('Builds ' + (fromList + 1) + (chosen.length > fromList + 1 ? '\u2013' + chosen.length : '') + ' are past that list: each is the best-projected build that still fits your variety' + (R.maxExposure ? ' and exposure' : '') + ' settings.');
      if (chosen.length < count) out.notes.push('Only ' + chosen.length + ' build' + (chosen.length === 1 ? '' : 's') + ' fit your variety' + (R.maxExposure ? ' and exposure' : '') + ' settings.');
    } else if (cap !== Infinity && count > 1) {
      out = null;
      var picked = [], used = {}, usedQb = [];
      while (picked.length < count) {
        var exclude = Object.keys(used).filter(function (k) { return used[k].n >= cap; }).map(function (k) { return used[k].name; });
        if (R.vary === 'qb' && !hasQb) exclude = exclude.concat(usedQb);
        var next = build(rows, R, { lineup: opts.lineup, limit: 1, exclude: exclude, differFrom: picked.map(function (l) { return l.players; }) });
        if (!out) { out = next; if (next.error) break; } else { out.nodes += next.nodes; out.searched += next.searched; if (next.truncated) out.truncated = true; }
        if (next.error || !next.lineups.length) {
          out.error = null;
          out.notes.push('Only ' + picked.length + ' build' + (picked.length === 1 ? '' : 's') + ' fit with nobody in more than ' + R.maxExposure + '% of them (' + cap + ' of ' + count + ').');
          break;
        }
        var got = next.lineups[0];
        picked.push(got);
        usedQb.push(got.players[0].name);
        got.players.forEach(function (p) { var k = nameKey(p.name); if (mine[k]) return; (used[k] = used[k] || { n: 0, name: p.name }).n++; });
      }
      if (!out.error) out.lineups = picked;
    } else {
      out = buildsPlain(rows, R, opts);
    }
    out.vary = R.vary;
    (out.lineups || []).forEach(function (l) { stamp(l, R); });
    // Who is in how many of these builds, most first — exposure, in a list.
    var tally = {};
    (out.lineups || []).forEach(function (l) { l.players.forEach(function (p) { (tally[p.name] = tally[p.name] || { name: p.name, position: p.position, team: p.team, n: 0 }).n++; }); });
    out.exposure = Object.keys(tally).map(function (k) { return tally[k]; }).sort(function (a, b) { return (b.n - a.n) || a.name.localeCompare(b.name); });
    return out;
  }
  function buildsPlain(rows, rawRules, opts) {
    opts = opts || {};
    var R = clean(rawRules);
    var count = Math.max(1, Math.round(Number(opts.limit)) || R.count);
    var hasQb = !!((opts.lineup || []).filter(function (p) { return p && p.position === 'QB'; })[0]) ||
      R.lock.some(function (n) { var k = nameKey(n); return (rows || []).some(function (r) { return r && r.position === 'QB' && nameKey(r.name) === k; }); });
    if (R.vary === 'qb' && !hasQb) {
      var per = build(rows, R, { lineup: opts.lineup, limit: count, group: 'qb' });
      per.vary = 'qb';
      return per;
    }
    if (R.unique <= 1) { var plain = build(rows, R, { lineup: opts.lineup, limit: count }); plain.vary = 'players'; return plain; }
    var first = build(rows, R, { lineup: opts.lineup, limit: 1 });
    first.vary = 'players';
    if (first.error || !first.lineups.length) return first;
    var chosen = first.lineups.slice();
    while (chosen.length < count) {
      var next = build(rows, R, { lineup: opts.lineup, limit: 1, differFrom: chosen.map(function (l) { return l.players; }) });
      first.nodes += next.nodes; first.searched += next.searched;
      if (next.truncated) first.truncated = true;
      if (next.error || !next.lineups.length) {
        first.notes.push('Only ' + chosen.length + ' build' + (chosen.length === 1 ? '' : 's') + ' differ by ' + R.unique + ' players under these rules.');
        break;
      }
      chosen.push(next.lineups[0]);
    }
    if (first.truncated && first.notes.every(function (n) { return n.indexOf('ran out') < 0; })) first.notes.push('The search ran out of its budget on this slate with these rules, so these are the best found, not proven best.');
    first.lineups = chosen;
    return first;
  }

  // ------------------------------------------------------------- pieces()
  // Not a lineup — a piece of one. opts:
  //   kind    'qb' (default): a quarterback, `mates` of his receivers (1-3),
  //           `back` players from the other side (0-2)
  //           'rbdst': a running back and his own team's defense
  //   rank    'lineup' (default): by the best full lineup the piece leads to
  //           under the rules — what a piece is really worth, because it counts
  //           what its salary leaves for the other slots
  //           'fpts' | 'over' (points above price) | 'value' (points per $1K)
  //   lineup  players already in; a piece only adds to them
  //   limit   pieces to return (default 10)
  // Each piece: { players, salary, fpts, over, value, leaves, perSlot,
  //               lineup: { fpts, salary, players } | null }
  //   rank 'ceil': by the estimated ceiling of the lineup each leads to, among
  //           the 4 x limit (at least 60) pieces with the best-projected lineups.
  function pieces(rows, rawRules, opts) {
    opts = opts || {};
    var R = clean(rawRules);
    var byCeil = opts.rank === 'ceil';
    var limit = Math.max(1, Math.round(Number(opts.limit)) || 10);
    var o = {};
    Object.keys(opts).forEach(function (k) { o[k] = opts[k]; });
    if (byCeil) { o.rank = 'lineup'; o.limit = Math.max(60, limit * 4); }
    var out = piecesBy(rows, R, o);
    (out.pieces || []).forEach(function (pc) { if (pc.lineup) stamp(pc.lineup, R); pc.ceil = pc.lineup ? pc.lineup.ceil : null; });
    if (byCeil && !out.error) {
      out.rank = 'ceil';
      out.candidates = out.pieces.length;
      out.pieces.sort(function (a, b) { return ((b.ceil === null ? -1 : b.ceil) - (a.ceil === null ? -1 : a.ceil)) || (b.fpts - a.fpts); });
      out.pieces.length = Math.min(out.pieces.length, limit);
    }
    return out;
  }
  function piecesBy(rows, rawRules, opts) {
    opts = opts || {};
    var kind = opts.kind === 'rbdst' ? 'rbdst' : 'qb';
    var base = clean(rawRules);
    var mates = Math.max(0, Math.min(3, Math.round(Number(opts.mates)) || 0));
    var back = Math.max(0, Math.min(2, Math.round(Number(opts.back)) || 0));
    if (kind === 'qb' && !mates && !back) mates = 1;
    var limit = Math.max(1, Math.round(Number(opts.limit)) || 10);
    var rank = ['lineup', 'fpts', 'over', 'value'].indexOf(opts.rank) >= 0 ? opts.rank : 'lineup';
    // The piece IS the stack while it is being ranked, so the lineup around it
    // owes exactly the piece's shape — not the Builder's own stack dial on top.
    var R = clean(base);
    if (kind === 'qb') { R.stack = mates; R.bringBack = back; }
    var C = compile(R);
    var out = { pieces: [], error: null, notes: [], truncated: false, kind: kind, mates: mates, back: back, rank: rank, total: 0 };

    var locked = SLOTS.map(function (s, i) { return (opts.lineup && opts.lineup[i]) || null; });
    var lockedN = locked.filter(Boolean).length, lockedSal = 0;
    locked.forEach(function (p) { if (p) lockedSal += Number(p.salary) || 0; });
    function measure(players, lineup) {
      var sal = 0, pts = 0, ov = 0;
      players.forEach(function (p) { sal += Number(p.salary); pts += Number(p.fpts); ov += isFinite(Number(p.over)) && p.over !== null ? Number(p.over) : 0; });
      var open = SLOTS.length - lockedN - players.length, leaves = CAP - lockedSal - sal;
      return {
        players: players, salary: sal, fpts: Math.round(pts * 10) / 10, over: Math.round(ov * 10) / 10,
        value: sal > 0 ? Math.round(pts / (sal / 1000) * 100) / 100 : 0,
        leaves: leaves, perSlot: open > 0 ? Math.round(leaves / open / 100) * 100 : 0,
        lineup: lineup ? { fpts: lineup.fpts, salary: lineup.salary, left: lineup.left, players: lineup.players } : null,
      };
    }
    function byRank(a, b) {
      if (rank === 'lineup') return ((b.lineup ? b.lineup.fpts : -1) - (a.lineup ? a.lineup.fpts : -1)) || (b.fpts - a.fpts);
      return (b[rank] - a[rank]) || (b.fpts - a.fpts) || (a.salary - b.salary);
    }
    function note(res) {
      (res.notes || []).forEach(function (n) { if (out.notes.indexOf(n) < 0) out.notes.push(n); });
      if (res.truncated) out.truncated = true;
    }

    if (kind === 'qb') {
      if (rank === 'lineup') {
        // One search for all of them: every core is a piece, and the search
        // keeps the best lineup for each of the best `limit` cores.
        var all = build(rows, R, { lineup: opts.lineup, limit: limit, group: 'core' });
        if (all.error) { out.error = all.error; return out; }
        note(all); out.total = all.cores;
        out.pieces = all.lineups.map(function (l) {
          var core = {};
          l.core.forEach(function (n) { core[nameKey(n)] = true; });
          return measure(l.players.filter(function (p) { return core[nameKey(p.name)]; }), l);
        });
        return out;
      }
      var priced = build(rows, R, { lineup: opts.lineup, priceOnly: true });
      if (priced.error) { out.error = priced.error; return out; }
      note(priced); out.total = priced.cores;
      var ranked = priced.priced.map(function (c) { return measure(c.core.players, null); }).sort(byRank).slice(0, limit);
      ranked.forEach(function (pc) {
        var one = build(rows, R, { lineup: opts.lineup, limit: 1, cores: [pc.players] });
        note(one);
        if (one.lineups[0]) pc.lineup = { fpts: one.lineups[0].fpts, salary: one.lineups[0].salary, left: one.lineups[0].left, players: one.lineups[0].players };
      });
      out.pieces = ranked;
      return out;
    }

    // A running back and his own defense: when one is ahead, the other is too.
    // The lineup around it obeys the Builder's own rules, stack included, so
    // each pair is finished by a full build with the pair already in.
    var taken = {}, avoid = {};
    locked.forEach(function (p) { if (p) taken[nameKey(p.name)] = true; });
    R.avoid.forEach(function (n) { avoid[nameKey(n)] = true; });
    var ok = (rows || []).filter(function (r) {
      return r && isFinite(Number(r.salary)) && isFinite(Number(r.fpts)) && !taken[nameKey(r.name)] && !avoid[nameKey(r.name)] &&
        !(R.skipOut && Fill.isOut(r)) && !(R.skipQ && isQuestionable(r));
    });
    var pairs = [];
    ok.forEach(function (d) {
      if (d.position !== 'DST' || !d.team) return;
      ok.forEach(function (rb) {
        if (rb.position !== 'RB' || rb.team !== d.team) return;
        var lu = locked.slice(), a1 = place(lu, rb, R.flex);
        if (a1 < 0) return;
        lu[a1] = rb;
        var a2 = place(lu, d, R.flex);
        if (a2 < 0) return;
        lu[a2] = d;
        if (lockedSal + rb.salary + d.salary > CAP) return;
        pairs.push({ players: [rb, d], lineup: lu, m: measure([rb, d], null) });
      });
    });
    if (!pairs.length) { out.error = 'No defense in this pool has a projected running back of its own that fits the open slots.'; return out; }
    out.total = pairs.length;
    function finishPair(pr, floor) {
      var one = build(rows, R, { lineup: pr.lineup, limit: 1, floor: floor });
      note(one);
      if (one.lineups[0]) pr.m.lineup = { fpts: one.lineups[0].fpts, salary: one.lineups[0].salary, left: one.lineups[0].left, players: one.lineups[0].players };
      return pr.m.lineup;
    }
    if (rank === 'lineup') {
      // Most-projected pairs first, so the bar the later ones must clear is
      // set early and most of them are dismissed on their bound.
      pairs.sort(function (a, b) { return b.m.fpts - a.m.fpts; });
      var got = [];
      pairs.forEach(function (pr) {
        var floor = got.length >= limit ? got[limit - 1].lineup.fpts : undefined;
        if (finishPair(pr, floor)) { got.push(pr.m); got.sort(byRank); if (got.length > limit) got.length = limit; }
      });
      out.pieces = got;
      if (!got.length) out.error = 'No running back + defense pair leads to a lineup that obeys every rule that is on.';
      return out;
    }
    out.pieces = pairs.map(function (pr) { return pr; }).sort(function (a, b) { return byRank(a.m, b.m); }).slice(0, limit)
      .map(function (pr) { finishPair(pr); return pr.m; });
    return out;
  }

  return {
    DEFAULTS: DEFAULTS,
    PRESETS: PRESETS,
    clean: clean,
    applyPreset: applyPreset,
    presetOf: presetOf,
    selText: selText,
    ceiling: ceiling,
    relation: relation,
    CEIL_DEFAULTS: CEIL_DEFAULTS,
    CORR_LABELS: CORR_LABELS,
    summary: summary,
    parseSel: parseSel,
    compile: compile,
    check: check,
    describe: describe,
    place: place,
    build: build,
    builds: builds,
    pieces: pieces,
  };
});
