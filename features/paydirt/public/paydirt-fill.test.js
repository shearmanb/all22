// Golden tests for Pay Dirt's "Fill the rest" search. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { fill, expandSlots, describeSlots } = require('./paydirt-fill');

function row(name, position, salary, fpts, extra) {
  return Object.assign({ name, position, team: 'XX', opp: 'YY', salary, fpts, injury: '' }, extra || {});
}

const SLATE = [
  row('Josh Allen', 'QB', 9200, 24.0),
  row('Bo Nix', 'QB', 6800, 17.5),
  row('Jahmyr Gibbs', 'RB', 9000, 24.5),
  row('Derrick Henry', 'RB', 8000, 17.6),
  row('Kenneth Walker', 'RB', 6800, 13.0),
  row('Tony Pollard', 'RB', 5200, 9.9),
  row('Puka Nacua', 'WR', 8400, 21.0),
  row('Hollywood Brown', 'WR', 5500, 11.2, { fd_name: 'Hollywood Brown', name: 'Marquise Brown' }),
  row('Tony Brown', 'WR', 4500, 3.0),
  row('Jalen Coker', 'WR', 4800, 9.1),
  row('Trey McBride', 'TE', 6500, 14.2),
  row('Cade Otton', 'TE', 4400, 7.0),
  row('Baltimore Ravens', 'DST', 4200, 8.0),
  row('Hurt Guy', 'WR', 5000, 15.0, { injury: 'O' }),
];

function names(combo) { return combo.players.map((p) => p.name).sort(); }

test('expandSlots accepts counts or a list and fills dedicated slots before FLEX', () => {
  assert.deepEqual(expandSlots({ FLEX: 1, WR: 2, rb: 1 }), ['RB', 'WR', 'WR', 'FLEX']);
  assert.deepEqual(expandSlots(['flex', 'WR', 'bogus']), ['WR', 'FLEX']);
  assert.equal(describeSlots({ WR: 2, FLEX: 1, DST: 1 }), '2 WR + Flex + DEF');
});

test('two open slots: the most projected points that fit, best first, distinct sets', () => {
  const out = fill(SLATE, { budget: 12000, slots: ['WR', 'FLEX'], limit: 5 });
  assert.equal(out.error, null);
  assert.ok(out.combos.length > 0);
  // Every combo fits, and they come best-first.
  out.combos.forEach((c) => assert.ok(c.salary <= 12000, `${c.salary} over budget`));
  for (let i = 1; i < out.combos.length; i++) assert.ok(out.combos[i - 1].fpts >= out.combos[i].fpts);
  // Nacua ($8,400) leaves nothing for a second player. Brown + McBride is
  // 25.4 for exactly $12,000; the next best is Coker + McBride (23.3).
  assert.deepEqual(names(out.combos[0]), ['Marquise Brown', 'Trey McBride']);
  assert.equal(out.combos[0].fpts, 25.4);
  assert.equal(out.combos[0].left, 0);
  assert.deepEqual(names(out.combos[1]), ['Jalen Coker', 'Trey McBride']);
  // The WR slot took the WR and the flex went to the TE.
  assert.equal(out.combos[0].players.find((p) => p.slot === 'WR').name, 'Marquise Brown');
  assert.equal(out.combos[0].players.find((p) => p.slot === 'FLEX').name, 'Trey McBride');
  // No player set appears twice (WR=A/FLEX=B vs WR=B/FLEX=A).
  const keys = out.combos.map((c) => names(c).join('|'));
  assert.equal(new Set(keys).size, keys.length);
  // Ruled-out players are skipped by default …
  assert.ok(!keys.some((k) => k.includes('Hurt Guy')));
  // … and included on request.
  const withOut = fill(SLATE, { budget: 12000, slots: ['WR', 'FLEX'], skipOut: false });
  assert.deepEqual(names(withOut.combos[0]), ['Hurt Guy', 'Trey McBride']);
});

test('excluded players are matched by either name the slate knows them by', () => {
  const a = fill(SLATE, { budget: 12000, slots: ['WR', 'FLEX'], exclude: ['Kenneth Walker'] });
  assert.ok(!a.combos.some((c) => names(c).includes('Kenneth Walker')));
  const b = fill(SLATE, { budget: 20000, slots: ['WR', 'WR'], exclude: ['hollywood brown'] });
  assert.ok(!b.combos.some((c) => names(c).includes('Marquise Brown')));
});

test('the same player set is never offered twice for two same-type slots', () => {
  const out = fill(SLATE, { budget: 20000, slots: { WR: 2 }, limit: 10 });
  const keys = out.combos.map((c) => names(c).join('|'));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(names(out.combos[0]), ['Marquise Brown', 'Puka Nacua']);
});

test('readable errors instead of an empty answer', () => {
  assert.match(fill(SLATE, { budget: 0, slots: ['QB'] }).error, /dollars you have left/);
  assert.match(fill(SLATE, { budget: 5000, slots: [] }).error, /at least one open slot/);
  assert.match(fill(SLATE, { budget: 5000, slots: ['K'] }).error, /at least one open slot/);
  assert.match(fill(SLATE, { budget: 70000, slots: ['QB'] }).error, /cap is \$60,000/);
  const tight = fill(SLATE, { budget: 9000, slots: ['QB', 'DST'] });
  assert.match(tight.error, /Nothing fits.*\$11,000.*\$9,000/);
  assert.equal(tight.cheapest, 11000);
  const none = fill(SLATE.filter((r) => r.position !== 'DST'), { budget: 9000, slots: ['DST'] });
  assert.match(none.error, /No DEF on this slate/);
});

// Cross-check the branch-and-bound against a brute-force enumeration on a
// random slate: the top-5 (points, salary) pairs must agree exactly.
function brute(rows, budget, slots, limit) {
  const SP = { QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], FLEX: ['RB', 'WR', 'TE'], DST: ['DST'] };
  const n = slots.length;
  const found = new Map();
  function canFill(set) {
    // Tiny bipartite check by trying every slot permutation (n <= 5 here).
    const used = new Array(n).fill(false);
    function go(i) {
      if (i === set.length) return true;
      for (let s = 0; s < n; s++) {
        if (!used[s] && SP[slots[s]].includes(set[i].position)) {
          used[s] = true;
          if (go(i + 1)) return true;
          used[s] = false;
        }
      }
      return false;
    }
    return go(0);
  }
  function combos(start, set) {
    if (set.length === n) {
      const salary = set.reduce((a, r) => a + r.salary, 0);
      if (salary > budget || !canFill(set)) return;
      const fpts = Math.round(set.reduce((a, r) => a + r.fpts, 0) * 100) / 100;
      found.set(set.map((r) => r.name).sort().join('|'), { fpts, salary });
      return;
    }
    for (let i = start; i < rows.length; i++) combos(i + 1, set.concat(rows[i]));
  }
  combos(0, []);
  return [...found.values()].sort((a, b) => (b.fpts - a.fpts) || (a.salary - b.salary)).slice(0, limit);
}

test('matches a brute-force enumeration on a random slate', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const positions = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'DST'];
  for (let trial = 0; trial < 6; trial++) {
    const rows = [];
    for (let i = 0; i < 26; i++) {
      const pos = positions[Math.floor(rnd() * positions.length)];
      rows.push(row('P' + trial + '_' + i, pos, 3000 + Math.round(rnd() * 70) * 100, Math.round(rnd() * 250) / 10));
    }
    const slots = [['RB', 'WR', 'WR', 'FLEX'], ['TE', 'FLEX', 'DST'], ['QB', 'RB', 'RB'], ['WR', 'WR', 'WR']][trial % 4];
    const budget = 12000 + Math.round(rnd() * 120) * 100;
    const mine = fill(rows, { budget, slots, limit: 5 });
    const ref = brute(rows, budget, slots, 5);
    assert.equal(mine.truncated, false);
    if (!ref.length) { assert.ok(mine.error || mine.combos.length === 0); continue; }
    assert.deepEqual(mine.combos.map((c) => [c.fpts, c.salary]), ref.map((c) => [c.fpts, c.salary]), `trial ${trial}`);
    mine.combos.forEach((c) => {
      const set = new Set(c.players.map((p) => p.name));
      assert.equal(set.size, c.players.length, 'a player used twice');
      c.players.forEach((p) => assert.ok({ QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], FLEX: ['RB', 'WR', 'TE'], DST: ['DST'] }[p.slot].includes(p.position)));
    });
  }
});

test('a whole lineup on a full-size slate finishes exactly and fast', () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const rows = [];
  const make = (pos, count, lo, hi) => {
    for (let i = 0; i < count; i++) {
      const sal = lo + Math.round(rnd() * (hi - lo) / 100) * 100;
      // Projection loosely tracks salary, with noise — like a real slate.
      rows.push(row(pos + i, pos, sal, Math.round((sal / 400 + rnd() * 8) * 10) / 10));
    }
  };
  make('QB', 28, 6000, 9500); make('RB', 70, 4000, 10000); make('WR', 110, 4000, 9500); make('TE', 40, 4000, 8000); make('DST', 28, 3000, 5000);
  const t0 = Date.now();
  const out = fill(rows, { budget: 60000, slots: { QB: 1, RB: 2, WR: 3, TE: 1, FLEX: 1, DST: 1 }, limit: 5 });
  const ms = Date.now() - t0;
  assert.equal(out.error, null);
  assert.equal(out.truncated, false);
  assert.equal(out.combos.length, 5);
  assert.equal(out.combos[0].players.length, 9);
  assert.ok(ms < 5000, `took ${ms}ms`);
});

// ---------- stacks ----------
const { bestStacks, defenseConflicts } = require('./paydirt-fill');
const STACK_SLATE = [
  row('Pat QB', 'QB', 8000, 22, { team: 'KC', opp: 'LV' }),
  row('Joe QB', 'QB', 7000, 20, { team: 'CIN', opp: 'PIT' }),
  row('KC WR1', 'WR', 7000, 15, { team: 'KC', opp: 'LV', over: 1 }),
  row('KC TE', 'TE', 6000, 13, { team: 'KC', opp: 'LV', over: 2 }),
  row('KC WR2', 'WR', 5000, 8, { team: 'KC', opp: 'LV', over: -1 }),
  row('CIN WR1', 'WR', 8000, 19, { team: 'CIN', opp: 'PIT', over: 3 }),
  row('CIN WR2', 'WR', 6500, 14, { team: 'CIN', opp: 'PIT', over: 1.5 }),
  row('Other WR', 'WR', 7000, 18, { team: 'NYJ', opp: 'BUF', over: 4 }),
  row('Other WR2', 'WR', 6800, 17, { team: 'NYJ', opp: 'BUF', over: 3 }),
];

test('fill without a stack takes the best points; with one, the QB brings a receiver', () => {
  const plain = fill(STACK_SLATE, { budget: 22000, slots: { QB: 1, WR: 1, FLEX: 1 }, limit: 1 });
  assert.deepEqual(names(plain.combos[0]), ['Other WR', 'Other WR2', 'Pat QB'].sort());
  const one = fill(STACK_SLATE, { budget: 22000, slots: { QB: 1, WR: 1, FLEX: 1 }, limit: 3, stack: { min: 1 } });
  assert.equal(one.stack, 1);
  one.combos.forEach((c) => {
    const qb = c.players.find((p) => p.position === 'QB');
    assert.ok(c.players.some((p) => p.team === qb.team && (p.position === 'WR' || p.position === 'TE')), names(c).join(','));
  });
  // Best stacked lineup: Joe + CIN WR1 + Other WR (57 for $22,000).
  assert.deepEqual(names(one.combos[0]), ['CIN WR1', 'Joe QB', 'Other WR'].sort());
  const two = fill(STACK_SLATE, { budget: 22000, slots: { QB: 1, WR: 1, FLEX: 1 }, limit: 3, stack: { min: 2 } });
  two.combos.forEach((c) => {
    const qb = c.players.find((p) => p.position === 'QB');
    assert.equal(c.players.filter((p) => p.team === qb.team && p.position !== 'QB').length, 2);
  });
});

test('a stack counts the players already in the lineup', () => {
  const locked = [STACK_SLATE[0], STACK_SLATE[3]];   // Pat QB + KC TE already in
  const out = fill(STACK_SLATE, { budget: 15000, slots: { WR: 1, FLEX: 1 }, exclude: locked.map((r) => r.name), stack: { min: 1, locked } });
  assert.equal(out.error, null);
  assert.deepEqual(names(out.combos[0]), ['CIN WR1', 'Other WR']);      // already stacked: free choice
  const dbl = fill(STACK_SLATE, { budget: 15000, slots: { WR: 1, FLEX: 1 }, exclude: locked.map((r) => r.name), stack: { min: 2, locked } });
  dbl.combos.forEach((c) => assert.ok(c.players.some((p) => p.team === 'KC')));
  // No QB anywhere: say so rather than ignore the stack.
  const noQb = fill(STACK_SLATE, { budget: 15000, slots: { WR: 1, FLEX: 1 }, stack: { min: 1 } });
  assert.match(noQb.error, /quarterback/);
});

test('bestStacks ranks QB stacks by points above price, singles and doubles', () => {
  const singles = bestStacks(STACK_SLATE, { size: 1, limit: 3 });
  assert.deepEqual(singles[0].players.map((p) => p.name), ['Joe QB', 'CIN WR1']);
  assert.equal(singles[0].over, 3);
  assert.equal(singles[0].salary, 15000);
  const doubles = bestStacks(STACK_SLATE, { size: 2 });
  assert.deepEqual(doubles[0].players.map((p) => p.name), ['Joe QB', 'CIN WR1', 'CIN WR2']);
  assert.equal(doubles.length, 4);       // CIN: 1 pair; KC: 3 pairs
  // Ruled-out receivers never anchor a stack.
  const hurt = STACK_SLATE.map((r) => (r.name === 'CIN WR1' ? Object.assign({}, r, { injury: 'O' }) : r));
  assert.ok(!bestStacks(hurt, { size: 1 }).some((s) => s.players.some((p) => p.name === 'CIN WR1')));
});

test('defenseConflicts names players facing the lineup\'s own defense', () => {
  const lineup = [row('Pat QB', 'QB', 8000, 22, { team: 'KC', opp: 'LV' }), row('Raiders D', 'DST', 3500, 6, { team: 'LV', opp: 'KC' })];
  assert.deepEqual(defenseConflicts(lineup), ['Pat QB']);
  assert.deepEqual(defenseConflicts(lineup.slice(0, 1)), []);
});

// ---------- the lineup being built ----------
const { emptyLineup, placeFor, lineupSummary, fanduelCsv, LINEUP_SLOTS } = require('./paydirt-fill');

test('placeFor fills a player\'s own slots before Flex, and never twice', () => {
  const l = emptyLineup();
  const rb = (n) => row(n, 'RB', 6000, 12);
  l[placeFor(l, rb('A'))] = rb('A');
  l[placeFor(l, rb('B'))] = rb('B');
  assert.equal(placeFor(l, rb('C')), LINEUP_SLOTS.indexOf('FLEX'));   // both RB slots taken
  l[placeFor(l, rb('C'))] = rb('C');
  assert.equal(placeFor(l, rb('D')), -1);                              // nowhere left for an RB
  assert.equal(placeFor(l, rb('A')), -1);                              // already in
  assert.equal(placeFor(l, row('Q', 'QB', 8000, 20)), 0);
  assert.equal(placeFor(l, row('Bills', 'DST', 4000, 8)), 8);
});

test('lineupSummary totals the money and reports open slots in fill()\'s shape', () => {
  const l = emptyLineup();
  l[0] = row('Q', 'QB', 8000, 20);
  l[7] = row('F', 'WR', 6000, 12.5);
  const s = lineupSummary(l);
  assert.equal(s.salary, 14000);
  assert.equal(s.left, 46000);
  assert.equal(s.fpts, 32.5);
  assert.deepEqual(s.open, { RB: 2, WR: 3, TE: 1, DST: 1 });
  assert.equal(s.full, false);
});

test('fanduelCsv writes slot headers and FanDuel Ids, and lists what it could not', () => {
  const full = LINEUP_SLOTS.map((slot, i) => ({ name: 'P' + i, fd_id: '100-' + i }));
  const partial = full.slice(); partial[3] = null;
  const noId = full.slice(); noId[8] = { name: 'Bills' };
  const out = fanduelCsv([{ name: 'A', players: full }, { name: 'B', players: partial }, { name: 'C', players: noId }]);
  assert.equal(out.csv, 'QB,RB,RB,WR,WR,WR,TE,FLEX,DEF\r\n100-0,100-1,100-2,100-3,100-4,100-5,100-6,100-7,100-8\r\n');
  assert.equal(out.count, 1);
  assert.deepEqual(out.skipped, [{ name: 'B', why: 'an empty WR slot' }, { name: 'C', why: 'no FanDuel Id for Bills' }]);
});

test('noDefenseClash keeps a defense away from the players it faces', () => {
  const slate = [
    row('Pat QB', 'QB', 8000, 22, { team: 'KC', opp: 'LV' }),
    row('Raiders D', 'DST', 3000, 12, { team: 'LV', opp: 'KC' }),
    row('Bills D', 'DST', 3500, 8, { team: 'BUF', opp: 'MIA' }),
  ];
  const plain = fill(slate, { budget: 12000, slots: { QB: 1, DST: 1 } });
  assert.deepEqual(names(plain.combos[0]), ['Pat QB', 'Raiders D']);
  const safe = fill(slate, { budget: 12000, slots: { QB: 1, DST: 1 }, noDefenseClash: true });
  assert.deepEqual(names(safe.combos[0]), ['Bills D', 'Pat QB']);
  // A locked defense rules out the players it faces, too.
  const locked = fill(slate.concat([row('Joe QB', 'QB', 7000, 18, { team: 'CIN', opp: 'PIT' })]),
    { budget: 9000, slots: { QB: 1 }, exclude: ['Raiders D'], noDefenseClash: true, stack: { locked: [slate[1]] } });
  assert.deepEqual(names(locked.combos[0]), ['Joe QB']);
});
