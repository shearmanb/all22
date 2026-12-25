// Golden tests for Pay Dirt's Builder (paydirt-build.js). Run with: node --test
//
// The claim the Builder makes is "the most projected points that obey every
// rule that is on". So the heart of this file is a brute force: every legal
// FanDuel lineup on a small slate, filtered by a rule checker written here
// from the rules' plain meaning (NOT the engine's own code), compared with what
// build() returns. If the engine's shortcuts — cores, bounds, pruning — ever
// drop a lineup they shouldn't, these fail.
const test = require('node:test');
const assert = require('node:assert');
const B = require('./paydirt-build');
const Fill = require('./paydirt-fill');

// ---------- a small slate: two games, four teams, 28 players ----------
function makeSlate(seed) {
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const rows = [];
  [['AAA', 'BBB'], ['CCC', 'DDD']].forEach(([x, y]) => {
    [[x, y], [y, x]].forEach(([team, opp]) => {
      [['QB', 1, 6500, 9000, 2.4], ['RB', 2, 4500, 9500, 1.9], ['WR', 2, 4500, 9500, 1.8], ['TE', 1, 4000, 7000, 1.7], ['DST', 1, 3000, 5000, 1.9]]
        .forEach(([pos, count, lo, hi, per]) => {
          for (let i = 1; i <= count; i++) {
            const salary = Math.round((lo + rnd() * (hi - lo)) / 100) * 100;
            const fpts = Math.round((salary / 1000 * per + (rnd() - 0.5) * 5) * 10) / 10;
            rows.push({ name: `${team} ${pos}${i}`, position: pos, team, opp, salary, fpts: Math.max(1, fpts), injury: '', over: Math.round((rnd() - 0.5) * 60) / 10, fd_id: `${team}-${pos}${i}` });
          }
        });
    });
  });
  return rows;
}

// Every legal lineup (QB, 2 RB, 3 WR, TE, Flex, DEF under the cap) as a set of
// rows, each set once: Flex takes a later player than its position's last
// dedicated pick.
function allLineups(rows) {
  const by = {};
  rows.forEach((r) => (by[r.position] = by[r.position] || []).push(r));
  const out = [];
  const pick = (list, k, start, acc, done) => {
    if (acc.length === k) { done(acc); return; }
    for (let i = start; i < list.length; i++) { acc.push(i); pick(list, k, i + 1, acc, done); acc.pop(); }
  };
  by.QB.forEach((qb) => pick(by.RB, 2, 0, [], (rb) => { const rbs = rb.slice(); pick(by.WR, 3, 0, [], (wr) => { const wrs = wr.slice();
    by.TE.forEach((te, ti) => {
      const flex = [];
      by.RB.forEach((r, i) => { if (i > rbs[1]) flex.push(r); });
      by.WR.forEach((r, i) => { if (i > wrs[2]) flex.push(r); });
      by.TE.forEach((r, i) => { if (i > ti) flex.push(r); });
      flex.forEach((fx) => by.DST.forEach((d) => {
        const players = [qb, by.RB[rbs[0]], by.RB[rbs[1]], by.WR[wrs[0]], by.WR[wrs[1]], by.WR[wrs[2]], te, fx, d];
        const salary = players.reduce((t, p) => t + p.salary, 0);
        if (salary <= 60000) out.push({ players, salary, fpts: Math.round(players.reduce((t, p) => t + p.fpts, 0) * 100) / 100 });
      }));
    });
  }); }));
  return out;
}

// The rules, read literally. Deliberately its own code.
function legal(l, r) {
  const ps = l.players;
  const qb = ps.find((p) => p.position === 'QB');
  const dst = ps.find((p) => p.position === 'DST');
  const catcher = (p) => p.position === 'WR' || p.position === 'TE';
  const mate = (p) => catcher(p) || (r.stackRb && p.position === 'RB');
  const back = (p) => catcher(p) || (r.bringBackRb && p.position === 'RB');
  const count = (f) => ps.filter(f).length;
  if (count((p) => p !== qb && p.team === qb.team && mate(p)) < (r.stack || 0)) return false;
  if (count((p) => p.team === qb.opp && back(p)) < (r.bringBack || 0)) return false;
  const teams = {};
  ps.forEach((p) => { teams[p.team] = (teams[p.team] || 0) + 1; });
  if (Object.values(teams).some((n) => n > (r.maxPerTeam || 4))) return false;
  if (r.maxPerGame) {
    const games = {};
    ps.forEach((p) => { const g = [p.team, p.opp].sort().join('@'); games[g] = (games[g] || 0) + 1; });
    if (Object.values(games).some((n) => n > r.maxPerGame)) return false;
  }
  if (r.dst === 'offense' && ps.some((p) => p !== dst && p.team === dst.opp)) return false;
  if (r.dst === 'qb' && qb.team === dst.opp) return false;
  if (r.oneRbPerTeam) { const t = {}; for (const p of ps) if (p.position === 'RB') { if (t[p.team]) return false; t[p.team] = 1; } }
  if (r.noRbWithQb && ps.some((p) => p.position === 'RB' && p.team === qb.team)) return false;
  if (r.pairsNeedQb) {
    const t = {};
    for (const p of ps) if (catcher(p) && p.team !== qb.team && p.team !== qb.opp) { if (t[p.team]) return false; t[p.team] = 1; }
  }
  if (r.rbDst && !ps.some((p) => p.position === 'RB' && p.team === dst.team)) return false;
  if (r.flex && !r.flex.includes(ps[7].position)) {
    // The set is what matters, not which of two same-position players sits in
    // Flex: legal when SOME allowed position has one more than its own slots.
    const n = { RB: count((p) => p.position === 'RB') - 2, WR: count((p) => p.position === 'WR') - 3, TE: count((p) => p.position === 'TE') - 1 };
    if (!r.flex.some((pos) => n[pos] === 1)) return false;
  }
  if (r.minSpend && l.salary < r.minSpend) return false;
  if (r.minSalaryEach && ps.some((p) => p.position !== 'DST' && p.salary < r.minSalaryEach)) return false;
  if (r.avoid && ps.some((p) => r.avoid.includes(p.name))) return false;
  const hit = (sel, p) => (sel.name ? p.name === sel.name : (!sel.team || p.team === sel.team) && (!sel.pos || p.position === sel.pos));
  for (const x of r.ifThen || []) {
    for (const a of ps) {
      if (!hit(x.if, a)) continue;
      const other = ps.some((b) => b !== a && hit(x.target, b));
      if (x.then === 'avoid' && other) return false;
      if (x.then === 'require' && !other) return false;
    }
  }
  for (const g of r.groups || []) {
    const n = count((p) => g.names.includes(p.name));
    if (n < (g.min || 0) || n > (g.max === undefined ? 99 : g.max)) return false;
  }
  return true;
}

const SLATE = makeSlate(20261);
const EVERY = allLineups(SLATE);
const key = (l) => l.players.map((p) => p.name).sort().join('|');
function bruteTop(rules, n, filter) {
  return EVERY.filter((l) => legal(l, rules) && (!filter || filter(l)))
    .sort((a, b) => (b.fpts - a.fpts) || (a.salary - b.salary)).slice(0, n);
}

test('the slate is big enough to mean something', () => {
  assert.equal(SLATE.length, 28);
  assert.ok(EVERY.length > 100000, `${EVERY.length} legal lineups`);
});

const OFF = { stack: 0, bringBack: 0, dst: 'off', oneRbPerTeam: false, count: 5 };
const SCENARIOS = {
  'no rules at all': {},
  'QB + 1': { stack: 1 },
  'QB + 2': { stack: 2 },
  'QB + 2, a running back counts': { stack: 2, stackRb: true },
  'QB + 1 with a bring-back': { stack: 1, bringBack: 1 },
  'QB + 2 with a bring-back': { stack: 2, bringBack: 1 },
  'QB + 2 with two bring-backs, RB allowed back': { stack: 2, bringBack: 2, bringBackRb: true },
  'bring-back alone': { bringBack: 1 },
  'no defense against my players': { dst: 'offense' },
  'no defense against my QB': { dst: 'qb' },
  'one running back per team': { oneRbPerTeam: true },
  'no running back with my QB': { noRbWithQb: true },
  'receiver pairs only in my QB\'s game': { pairsNeedQb: true, stack: 1 },
  'defense with its own running back': { rbDst: true },
  'max 2 per team': { maxPerTeam: 2 },
  'max 3 per team with a double stack': { maxPerTeam: 3, stack: 2 },
  'max 5 per game': { maxPerGame: 5 },
  'Flex is a running back': { flex: ['RB'] },
  'Flex is not a tight end': { flex: ['RB', 'WR'] },
  'spend at least $59,500': { minSpend: 59500 },
  'nobody under $5,000': { minSalaryEach: 5000 },
  'avoid two players': { avoid: ['AAA QB1', 'CCC WR1'] },
  'if AAA QB then never the DDD defense': { ifThen: [{ if: { name: 'AAA QB1' }, then: 'avoid', target: { team: 'DDD', pos: 'DST' } }] },
  'if any CCC WR then never any DDD WR': { ifThen: [{ if: { team: 'CCC', pos: 'WR' }, then: 'avoid', target: { team: 'DDD', pos: 'WR' } }] },
  'if BBB RB1 then always BBB DST': { ifThen: [{ if: { name: 'BBB RB1' }, then: 'require', target: { team: 'BBB', pos: 'DST' } }] },
  'if any WR from AAA then always another AAA player': { ifThen: [{ if: { team: 'AAA', pos: 'WR' }, then: 'require', target: { team: 'AAA' } }] },
  'at most one of three players': { groups: [{ names: ['AAA RB1', 'BBB RB1', 'CCC RB1'], min: 0, max: 1 }] },
  'at least two of three players': { groups: [{ names: ['AAA WR2', 'BBB TE1', 'DDD RB2'], min: 2, max: 3 }] },
  'everything at once': { stack: 2, bringBack: 1, dst: 'offense', oneRbPerTeam: true, pairsNeedQb: true, maxPerTeam: 3, minSpend: 59000, flex: ['RB', 'WR'] },
};

for (const [name, patch] of Object.entries(SCENARIOS)) {
  test(`build() is the brute-force best: ${name}`, () => {
    const rules = Object.assign({}, OFF, patch);
    const want = bruteTop(rules, 5);
    const got = B.build(SLATE, rules, { limit: 5 });
    assert.equal(got.truncated, false);
    if (!want.length) { assert.ok(got.error, 'nothing is legal, so it must say so'); return; }
    assert.equal(got.error, null);
    assert.deepEqual(got.lineups.map((l) => l.fpts), want.map((l) => l.fpts));
    got.lineups.forEach((l) => {
      assert.equal(l.players.length, 9);
      assert.equal(new Set(l.players.map((p) => p.name)).size, 9, 'a player twice');
      l.players.forEach((p, i) => assert.ok(Fill.SLOT_POSITIONS[Fill.LINEUP_SLOTS[i]].includes(p.position), `${p.name} in ${Fill.LINEUP_SLOTS[i]}`));
      assert.ok(legal({ players: l.players, salary: l.salary }, rules), 'breaks a rule by the literal reading');
      assert.deepEqual(B.check(l.players, rules), [], 'check() agrees it is clean');
      assert.ok(l.salary <= 60000);
    });
    assert.equal(new Set(got.lineups.map(key)).size, got.lineups.length, 'the same lineup twice');
  });
}

test('other slates, same proof', () => {
  for (const seed of [3, 99, 4242]) {
    const rows = makeSlate(seed);
    const every = allLineups(rows);
    for (const patch of [{ stack: 2, bringBack: 1 }, { stack: 1, dst: 'offense', oneRbPerTeam: true, minSpend: 59000 }, { stack: 3 }]) {
      const rules = Object.assign({}, OFF, patch);
      const want = every.filter((l) => legal(l, rules)).sort((a, b) => (b.fpts - a.fpts) || (a.salary - b.salary)).slice(0, 5);
      const got = B.build(rows, rules, { limit: 5 });
      if (!want.length) { assert.ok(got.error); continue; }
      assert.deepEqual(got.lineups.map((l) => l.fpts), want.map((l) => l.fpts), `seed ${seed} ${JSON.stringify(patch)}`);
    }
  }
});

// ---------- players already in the lineup ----------
function lineupWith(...names) {
  const lu = Fill.emptyLineup();
  names.forEach((n) => { const r = SLATE.find((x) => x.name === n); lu[Fill.placeFor(lu, r)] = r; });
  return lu;
}

test('players already in stay in, and count toward the stack', () => {
  const rules = Object.assign({}, OFF, { stack: 2 });
  const lu = lineupWith('BBB QB1', 'BBB WR2');
  const got = B.build(SLATE, rules, { lineup: lu, limit: 3 });
  const want = bruteTop(rules, 3, (l) => ['BBB QB1', 'BBB WR2'].every((n) => l.players.some((p) => p.name === n)));
  assert.deepEqual(got.lineups.map((l) => l.fpts), want.map((l) => l.fpts));
  got.lineups.forEach((l) => { assert.equal(l.players[0].name, 'BBB QB1'); assert.ok(l.players.some((p) => p.name === 'BBB WR2')); });
});

test('a lineup whose own players break a rule says which rule, and builds nothing', () => {
  const got = B.build(SLATE, Object.assign({}, OFF, { oneRbPerTeam: true }), { lineup: lineupWith('AAA RB1', 'AAA RB2') });
  assert.match(got.error, /two running backs from AAA/);
  assert.match(got.error, /Turn that rule off/);
  assert.equal(got.lineups.length, 0);
});

test('readable errors: full lineup, no stack possible, nothing legal', () => {
  const full = bruteTop(OFF, 1)[0].players;
  assert.match(B.build(SLATE, OFF, { lineup: full }).error, /already full/);
  // Every team here has exactly three receivers (2 WR + 1 TE); a triple stack
  // exists, a triple stack of a team with its tight end avoided does not.
  const none = B.build(SLATE, Object.assign({}, OFF, { stack: 3, avoid: ['AAA TE1', 'BBB TE1', 'CCC TE1', 'DDD TE1'] }));
  assert.match(none.error, /No quarterback in this pool has 3 projected receivers/);
  const tight = B.build(SLATE, Object.assign({}, OFF, { minSpend: 60000, minSalaryEach: 9000 }));
  assert.ok(tight.error, 'says so rather than returning nothing');
});

// ---------- variety ----------
test('builds(): each build is the best lineup different enough from those before it', () => {
  const rules = Object.assign({}, OFF, { stack: 1, unique: 3, count: 4 });
  const got = B.builds(SLATE, rules);
  assert.equal(got.lineups.length, 4);
  const legalOnes = EVERY.filter((l) => legal(l, rules)).sort((a, b) => (b.fpts - a.fpts) || (a.salary - b.salary));
  const chosen = [];
  while (chosen.length < 4) {
    const next = legalOnes.find((l) => chosen.every((c) => l.players.filter((p) => c.players.includes(p)).length <= 6));
    chosen.push(next);
  }
  assert.deepEqual(got.lineups.map((l) => l.fpts), chosen.map((l) => l.fpts));
  for (let i = 0; i < 4; i++) for (let j = 0; j < i; j++) {
    const shared = got.lineups[i].players.filter((p) => got.lineups[j].players.some((q) => q.name === p.name)).length;
    assert.ok(shared <= 6, `builds ${j + 1} and ${i + 1} share ${shared}`);
  }
});

test('builds(): a different quarterback each', () => {
  const rules = Object.assign({}, OFF, { stack: 1, bringBack: 1, vary: 'qb', count: 4 });
  const got = B.builds(SLATE, rules);
  const qbs = got.lineups.map((l) => l.players[0].name);
  assert.equal(new Set(qbs).size, qbs.length);
  // Each is that quarterback's own best lineup under the rules.
  got.lineups.forEach((l) => {
    const best = bruteTop(rules, 1, (x) => x.players[0].name === l.players[0].name)[0];
    assert.equal(l.fpts, best.fpts, l.players[0].name);
  });
  assert.deepEqual(got.lineups.map((l) => l.fpts), got.lineups.map((l) => l.fpts).slice().sort((a, b) => b - a), 'best first');
});

test('builds(): says so when the slate runs out of different-enough lineups', () => {
  const got = B.builds(SLATE, Object.assign({}, OFF, { groups: [{ names: ['AAA QB1', 'AAA RB1', 'AAA WR1', 'AAA TE1', 'BBB RB1', 'BBB WR1', 'CCC WR1', 'DDD DST1'], min: 8, max: 8 }], unique: 4, count: 5 }));
  assert.ok(got.lineups.length >= 1 && got.lineups.length < 5);
  assert.ok(got.notes.some((n) => /differ by 4 players/.test(n)));
});

// ---------- pieces ----------
test('pieces(): ranked by the best lineup each leads to — which is the brute-force truth', () => {
  const got = B.pieces(SLATE, OFF, { kind: 'qb', mates: 2, back: 1, rank: 'lineup', limit: 6 });
  assert.equal(got.error, null);
  assert.equal(got.pieces.length, 6);
  const rules = Object.assign({}, OFF, { stack: 2, bringBack: 1 });
  got.pieces.forEach((pc) => {
    assert.equal(pc.players.length, 4);
    assert.equal(pc.players[0].position, 'QB');
    const names = pc.players.map((p) => p.name);
    const best = bruteTop(rules, 1, (l) => names.every((n) => l.players.some((p) => p.name === n)))[0];
    assert.equal(pc.lineup.fpts, best.fpts, names.join(' + '));
    assert.equal(pc.salary, pc.players.reduce((t, p) => t + p.salary, 0));
    assert.equal(pc.leaves, 60000 - pc.salary);
  });
  assert.deepEqual(got.pieces.map((p) => p.lineup.fpts), got.pieces.map((p) => p.lineup.fpts).slice().sort((a, b) => b - a));
  // And nothing better was left out: the top piece's lineup is the best stacked lineup there is.
  assert.equal(got.pieces[0].lineup.fpts, bruteTop(rules, 1)[0].fpts);
});

test('pieces(): the old Best stacks list is still here — QB + 1 by points above price', () => {
  const got = B.pieces(SLATE, OFF, { kind: 'qb', mates: 1, back: 0, rank: 'over', limit: 50 });
  const old = Fill.bestStacks(SLATE, { size: 1, limit: 50 });
  assert.deepEqual(got.pieces.map((p) => p.over), old.map((s) => s.over));
  assert.deepEqual(got.pieces.map((p) => p.over), got.pieces.map((p) => p.over).slice().sort((a, b) => b - a));
  got.pieces.forEach((p) => assert.ok(p.lineup, 'each still shows the lineup it leads to'));
});

test('pieces(): a running back with his own defense, finished under the Builder\'s own stack rule', () => {
  const rules = Object.assign({}, OFF, { stack: 1 });
  const got = B.pieces(SLATE, rules, { kind: 'rbdst', rank: 'lineup', limit: 4 });
  assert.equal(got.pieces.length, 4);
  got.pieces.forEach((pc) => {
    assert.deepEqual(pc.players.map((p) => p.position), ['RB', 'DST']);
    assert.equal(pc.players[0].team, pc.players[1].team);
    const names = pc.players.map((p) => p.name);
    const best = bruteTop(rules, 1, (l) => names.every((n) => l.players.some((p) => p.name === n)))[0];
    assert.equal(pc.lineup.fpts, best.fpts, names.join(' + '));
  });
});

test('pieces(): with a quarterback already in, the piece is his receivers', () => {
  const got = B.pieces(SLATE, OFF, { kind: 'qb', mates: 2, back: 0, rank: 'fpts', lineup: lineupWith('CCC QB1'), limit: 10 });
  assert.ok(got.pieces.length >= 1);
  got.pieces.forEach((pc) => { assert.equal(pc.players.length, 2); pc.players.forEach((p) => assert.equal(p.team, 'CCC')); });
});

// ---------- check(), the words ----------
test('check(): a partial lineup is only told what is already broken', () => {
  const rules = Object.assign({}, OFF, { stack: 2, oneRbPerTeam: true, dst: 'offense' });
  assert.deepEqual(B.check(lineupWith('AAA QB1').filter(Boolean), rules), [], 'one player owes nothing yet');
  const two = B.check(lineupWith('AAA RB1', 'AAA RB2', 'BBB DST1').filter(Boolean), rules);
  assert.ok(two.some((t) => /two running backs from AAA/.test(t)));
  assert.ok(two.some((t) => /BBB DST1 defense faces AAA RB/.test(t)));
});

test('check(): a full lineup is told what it still owes', () => {
  const naked = bruteTop(Object.assign({}, OFF), 400, (l) => !l.players.some((p) => p !== l.players[0] && p.team === l.players[0].team && (p.position === 'WR' || p.position === 'TE')))[0];
  const said = B.check(naked.players, Object.assign({}, OFF, { stack: 1, minSpend: 60000 }));
  assert.ok(said.some((t) => /has 0 of his own receivers, the stack rule wants 1/.test(t)));
  if (naked.salary < 60000) assert.ok(said.some((t) => /under your \$60,000 minimum/.test(t)));
});

test('check(): the receivers rule is the same whatever order the players went in', () => {
  const rules = Object.assign({}, OFF, { pairsNeedQb: true });
  const a = SLATE.filter((r) => ['CCC WR1', 'CCC WR2', 'AAA QB1'].includes(r.name));
  assert.equal(B.check(a, rules).length, 1);
  assert.equal(B.check(a.slice().reverse(), rules).length, 1);
  // The quarterback's own game is the stack, both sides of it.
  assert.deepEqual(B.check(SLATE.filter((r) => ['BBB WR1', 'BBB WR2', 'AAA QB1'].includes(r.name)), rules), []);
});

// ---------- rules in, rules out ----------
test('clean(): anything in, a complete in-range rule set out', () => {
  const r = B.clean({ stack: 9, bringBack: -1, maxPerTeam: 7, flex: ['K', 'wr'], dst: 'nope', minSpend: 999999, unique: 0, count: 500,
    ifThen: [{ if: { name: 'A B' }, then: 'require', target: { team: 'dal', pos: 'wr' } }, { if: {}, then: 'avoid', target: { name: 'X' } }],
    groups: [{ names: ['A', 'B', 'A'], min: 5, max: 1 }, { names: ['Solo'] }, { names: ['A', 'B'], min: 0, max: 2 }] });
  assert.equal(r.stack, 3); assert.equal(r.bringBack, 0); assert.equal(r.maxPerTeam, 4);
  assert.deepEqual(r.flex, ['WR']); assert.equal(r.dst, 'offense'); assert.equal(r.minSpend, 60000);
  assert.equal(r.unique, 1); assert.equal(r.count, 20);
  assert.deepEqual(r.ifThen, [{ if: { name: 'A B' }, then: 'require', target: { team: 'DAL', pos: 'WR' } }]);
  assert.deepEqual(r.groups, [{ names: ['A', 'B'], min: 2, max: 2 }], 'duplicates dropped, a one-name group and a rule that says nothing are not rules');
  assert.deepEqual(B.clean(null), B.clean({}));
  assert.deepEqual(B.clean(B.clean(r)), B.clean(r), 'cleaning twice changes nothing');
});

test('presets set their dials and leave the owner\'s own rules alone', () => {
  const mine = { avoid: ['AAA QB1'], ifThen: [{ if: { name: 'A' }, then: 'avoid', target: { name: 'B' } }], maxPerGame: 5 };
  const big = B.applyPreset(mine, 'big');
  assert.equal(big.stack, 2); assert.equal(big.bringBack, 1); assert.equal(big.vary, 'qb');
  assert.deepEqual(big.avoid, ['AAA QB1']); assert.equal(big.ifThen.length, 1); assert.equal(big.maxPerGame, 5);
  assert.equal(B.presetOf(big), 'big');
  assert.equal(B.presetOf(B.applyPreset({}, 'cash')), 'cash');
  big.stack = 3;
  assert.equal(B.presetOf(big), '', 'one dial off and it is the owner\'s own mix');
});

test('summary() says the rules in a line; parseSel() reads what was typed', () => {
  const s = B.summary(B.applyPreset({}, 'gpp')).join(' · ');
  assert.match(s, /QB \+ 1 of his receivers/); assert.match(s, /1 bring-back/); assert.match(s, /spend \$59,400\+/);
  assert.ok(!/QB \+/.test(B.summary({ stack: 2 }, { mode: 'piece' }).join(' ')), 'a piece is its own stack');
  assert.deepEqual(B.parseSel('any ccc wr', SLATE).sel, { team: 'CCC', pos: 'WR' });
  assert.deepEqual(B.parseSel('DDD defense', SLATE).sel, { team: 'DDD', pos: 'DST' });
  assert.deepEqual(B.parseSel('Anyone from AAA', SLATE).sel, { team: 'AAA' });
  assert.deepEqual(B.parseSel('any TE', SLATE).sel, { pos: 'TE' });
  assert.deepEqual(B.parseSel('BBB QB1 (QB BBB)', SLATE).sel, { name: 'BBB QB1' });
  assert.match(B.parseSel('AAA', SLATE).error, /players match/);
  assert.match(B.parseSel('Nobody Here', SLATE).error, /No player on this slate/);
  assert.equal(B.selText({ team: 'DAL', pos: 'DST' }), 'the DAL defense');
  assert.equal(B.selText({ team: 'DAL', pos: 'WR' }), 'any DAL WR');
});

// ---------- exposure ----------
test('exposure cap: nobody in more than his share, and each build is still the proved best that fits', () => {
  const rules = Object.assign({}, OFF, { stack: 1, count: 6, maxExposure: 50 });
  const got = B.builds(SLATE, rules);
  assert.equal(got.lineups.length, 6);
  got.exposure.forEach((e) => assert.ok(e.n <= 3, `${e.name} is in ${e.n} of 6`));
  assert.equal(got.exposure[0].n, 3, 'the cap is reached, or it was not needed');
  // The same greedy, by brute force: best legal lineup not using anyone at his cap.
  const legalOnes = EVERY.filter((l) => legal(l, rules)).sort((a, b) => (b.fpts - a.fpts) || (a.salary - b.salary));
  const uses = {}, want = [];
  while (want.length < 6) {
    const next = legalOnes.find((l) => !want.includes(l) && l.players.every((p) => (uses[p.name] || 0) < 3));
    want.push(next); next.players.forEach((p) => { uses[p.name] = (uses[p.name] || 0) + 1; });
  }
  assert.deepEqual(got.lineups.map((l) => l.fpts), want.map((l) => l.fpts));
});

test('exposure cap: players already in my lineup are in every build and are not counted', () => {
  const got = B.builds(SLATE, Object.assign({}, OFF, { count: 4, maxExposure: 50 }), { lineup: lineupWith('AAA QB1') });
  assert.equal(got.lineups.length, 4);
  got.lineups.forEach((l) => assert.equal(l.players[0].name, 'AAA QB1'));
  assert.equal(got.exposure[0].name, 'AAA QB1'); assert.equal(got.exposure[0].n, 4);
  got.exposure.slice(1).forEach((e) => assert.ok(e.n <= 2, `${e.name} is in ${e.n} of 4`));
  // Eight wide receivers, three a build: at one build each, only two builds exist.
  const two = B.builds(SLATE, Object.assign({}, OFF, { count: 4, maxExposure: 25 }), { lineup: lineupWith('AAA QB1') });
  assert.equal(two.lineups.length, 2);
  assert.ok(two.notes.some((n) => /Only 2 builds fit/.test(n)));
});

test('exposure cap: says so when the slate cannot supply that many builds', () => {
  const got = B.builds(SLATE, Object.assign({}, OFF, { count: 10, maxExposure: 10 }));
  assert.ok(got.lineups.length >= 1 && got.lineups.length < 10, 'four defenses cannot fill ten builds once each');
  assert.equal(got.error, null);
  assert.ok(got.notes.some((n) => /nobody in more than 10%/.test(n)));
});

// ---------- the ceiling estimate ----------
const P = (name, position, team, opp, fpts) => ({ name, position, team, opp, fpts, salary: 5000 });
test('ceiling(): the arithmetic, by hand', () => {
  const qb = P('Q', 'QB', 'AAA', 'BBB', 16), wr = P('W', 'WR', 'AAA', 'BBB', 9);
  const model = { spread: { QB: 2, WR: 2 }, corr: { qbWr: 0.5 } };
  // SDs: 2*4 = 8 and 2*3 = 6. Variance 64 + 36 + 2*0.5*8*6 = 148.
  const c = B.ceiling([qb, wr], model);
  assert.equal(c.mean, 25);
  assert.equal(c.sd, Math.round(Math.sqrt(148) * 100) / 100);
  assert.equal(c.ceil, Math.round((25 + 1.04 * Math.sqrt(148)) * 100) / 100);
  assert.equal(c.pairs, 1);
  // No link: strangers add in quadrature.
  const lone = B.ceiling([qb, P('X', 'WR', 'CCC', 'DDD', 9)], model);
  assert.equal(lone.sd, 10);
  assert.ok(c.ceil > lone.ceil, 'the same points, stacked, have the higher ceiling');
  // A defense against its own quarterback cancels.
  const against = B.ceiling([qb, P('D', 'DST', 'BBB', 'AAA', 9)], { spread: { QB: 2, DST: 2 }, corr: { dstOppQb: -0.5 } });
  assert.equal(against.sd, Math.round(Math.sqrt(64 + 36 - 48) * 100) / 100);
});

test('relation(): every pairing the model knows, and none it does not', () => {
  const q = P('q', 'QB', 'AAA', 'BBB'), w = P('w', 'WR', 'AAA', 'BBB'), t = P('t', 'TE', 'AAA', 'BBB'), r = P('r', 'RB', 'AAA', 'BBB'), d = P('d', 'DST', 'AAA', 'BBB');
  const oq = P('oq', 'QB', 'BBB', 'AAA'), ow = P('ow', 'WR', 'BBB', 'AAA'), or = P('or', 'RB', 'BBB', 'AAA'), od = P('od', 'DST', 'BBB', 'AAA');
  const far = P('far', 'WR', 'CCC', 'DDD');
  const rel = (a, b) => { assert.equal(B.relation(a, b), B.relation(b, a), 'same either way round'); return B.relation(a, b); };
  assert.equal(rel(q, w), 'qbWr'); assert.equal(rel(q, t), 'qbTe'); assert.equal(rel(q, r), 'qbRb');
  assert.equal(rel(w, t), 'recRec'); assert.equal(rel(r, P('r2', 'RB', 'AAA', 'BBB')), 'rbRb'); assert.equal(rel(r, w), 'rbRec');
  assert.equal(rel(r, d), 'rbDst'); assert.equal(rel(q, oq), 'qbOppQb'); assert.equal(rel(q, ow), 'qbOppRec');
  assert.equal(rel(w, ow), 'recOppRec'); assert.equal(rel(od, q), 'dstOppQb'); assert.equal(rel(od, w), 'dstOppSkill'); assert.equal(rel(od, r), 'dstOppSkill');
  assert.equal(rel(q, far), ''); assert.equal(rel(w, far), ''); assert.equal(rel(q, d), ''); assert.equal(rel(d, od), ''); assert.equal(rel(r, or), '');
  Object.keys(B.CEIL_DEFAULTS.corr).forEach((k) => assert.ok(B.CORR_LABELS[k], `${k} has a label for the page`));
});

test('ranked by ceiling: every build obeys the rules, best ceiling first, and it says it is an estimate', () => {
  const rules = Object.assign({}, OFF, { stack: 1, rankBy: 'ceil', count: 5 });
  const got = B.builds(SLATE, rules);
  assert.equal(got.lineups.length, 5);
  got.lineups.forEach((l) => {
    assert.ok(legal({ players: l.players, salary: l.salary }, rules));
    assert.equal(l.ceil, B.ceiling(l.players, got.rules.ceil).ceil);
  });
  assert.deepEqual(got.lineups.map((l) => l.ceil), got.lineups.map((l) => l.ceil).slice().sort((a, b) => b - a));
  assert.ok(got.notes.some((n) => /estimate/.test(n) && /not a proved best/.test(n)));
  // It can only do as well or better on ceiling than the projection ranking's own top build.
  const byPts = B.builds(SLATE, Object.assign({}, rules, { rankBy: 'fpts' }));
  assert.ok(got.lineups[0].ceil >= byPts.lineups[0].ceil);
  byPts.lineups.forEach((l) => assert.ok(l.ceil > l.fpts, 'projection builds carry the estimate too'));
});

test('ranked by ceiling: when the candidate list runs dry the proved search finishes the job, and says so', () => {
  const got = B.builds(SLATE, Object.assign({}, OFF, { stack: 2, bringBack: 1, rankBy: 'ceil', count: 6, unique: 4, maxExposure: 50 }));
  assert.ok(got.lineups.length >= 2);
  got.exposure.forEach((e) => assert.ok(e.n <= 3));
  for (let i = 0; i < got.lineups.length; i++) for (let j = 0; j < i; j++) {
    assert.ok(got.lineups[i].players.filter((p) => got.lineups[j].players.some((q) => q.name === p.name)).length <= 5);
  }
});

test('pieces by ceiling, and the ceiling dials are cleaned like every other rule', () => {
  const got = B.pieces(SLATE, OFF, { mates: 2, back: 1, rank: 'ceil', limit: 5 });
  assert.equal(got.rank, 'ceil');
  assert.equal(got.pieces.length, 5);
  assert.deepEqual(got.pieces.map((p) => p.ceil), got.pieces.map((p) => p.ceil).slice().sort((a, b) => b - a));
  const r = B.clean({ ceil: { spread: { QB: 99, WR: 'x' }, corr: { qbWr: 5, rbRb: -3, made_up: 1 } }, maxExposure: 5, rankBy: 'nonsense' });
  assert.equal(r.ceil.spread.QB, 6); assert.equal(r.ceil.spread.WR, B.CEIL_DEFAULTS.spread.WR);
  assert.equal(r.ceil.corr.qbWr, 0.9); assert.equal(r.ceil.corr.rbRb, -0.9); assert.equal(r.ceil.corr.made_up, undefined);
  assert.equal(r.maxExposure, 10); assert.equal(r.rankBy, 'fpts');
  assert.equal(B.clean({ maxExposure: 100 }).maxExposure, 0, '100% is no cap');
  assert.deepEqual(B.clean({ ceil: null }).ceil, B.CEIL_DEFAULTS);
});

test('describe(): a stack is named the way the rules count it', () => {
  const pick = (...n) => SLATE.filter((r) => n.includes(r.name));
  const ps = pick('AAA QB1', 'AAA WR1', 'AAA RB1', 'BBB RB1', 'BBB TE1');
  const d = B.describe(ps, OFF);
  assert.deepEqual(d.mates.map((p) => p.name), ['AAA WR1'], 'his running back is not a receiver');
  assert.deepEqual(d.backs.map((p) => p.name), ['BBB TE1'], 'an opposing running back is not a bring-back');
  const d2 = B.describe(ps, Object.assign({}, OFF, { stackRb: true, bringBackRb: true }));
  assert.equal(d2.mates.length, 2); assert.equal(d2.backs.length, 2);
  assert.match(d.text, /AAA stack: AAA QB1 \+ AAA WR1 · bring-back BBB TE1/);
});

// ---------- a real-size slate stays quick ----------
test('a 26-team slate: the heaviest stack still answers in well under a second', () => {
  let seed = 5;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const rows = [];
  for (let g = 0; g < 13; g++) {
    [[`H${g}`, `V${g}`], [`V${g}`, `H${g}`]].forEach(([team, opp]) => {
      [['QB', 1, 6600, 9300, 2.35], ['RB', 3, 4000, 9600, 1.9], ['WR', 5, 4000, 9600, 1.8], ['TE', 2, 4000, 7600, 1.7], ['DST', 1, 3000, 5000, 1.9]].forEach(([pos, count, lo, hi, per]) => {
        for (let i = 1; i <= count; i++) {
          const salary = Math.round((lo + rnd() * (hi - lo) / i) / 100) * 100;
          rows.push({ name: `${team} ${pos}${i}`, position: pos, team, opp, salary, fpts: Math.max(0.5, Math.round((salary / 1000 * per + (rnd() - 0.5) * 5) * 10) / 10), injury: '' });
        }
      });
    });
  }
  const t0 = Date.now();
  const got = B.builds(rows, { stack: 3, bringBack: 2, minSpend: 59400, pairsNeedQb: true, unique: 3, count: 5 });
  const ms = Date.now() - t0;
  assert.equal(got.error, null);
  assert.equal(got.truncated, false);
  assert.equal(got.lineups.length, 5);
  got.lineups.forEach((l) => assert.deepEqual(B.check(l.players, got.rules), []));
  assert.ok(ms < 3000, `took ${ms}ms`);
});
