// Tests for Pay Dirt's results check. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { fdPoints, pointsAllowedTier, parseSleeperStats, compact, score, bestWeight } = require('./results');

test('fdPoints scores FanDuel half-PPR for offense', () => {
  // 300 pass yds, 2 TD, 1 INT, 20 rush yds = 12 + 8 - 1 + 2
  assert.equal(fdPoints({ pass_yd: 300, pass_td: 2, pass_int: 1, rush_yd: 20 }, 'QB'), 21);
  // 6 catches, 80 yds, 1 TD, a lost fumble = 3 + 8 + 6 - 2
  assert.equal(fdPoints({ rec: 6, rec_yd: 80, rec_td: 1, fum_lost: 1 }, 'WR'), 15);
  // Sleeper's own half-PPR total stands in only when nothing else is there.
  assert.equal(fdPoints({ pts_half_ppr: 7.4 }, 'RB'), 7.4);
  assert.equal(fdPoints({ gp: 1 }, 'RB'), null);
});

test('fdPoints scores a defense with FanDuel\'s points-allowed tiers', () => {
  assert.equal(pointsAllowedTier(0), 10);
  assert.equal(pointsAllowedTier(17), 1);
  assert.equal(pointsAllowedTier(24), 0);
  assert.equal(pointsAllowedTier(38), -4);
  // 3 sacks, 1 INT, 1 fumble recovery, a pick-six, 10 allowed = 3 + 2 + 2 + 6 + 4
  assert.equal(fdPoints({ sack: 3, int: 1, fum_rec: 1, def_td: 1, pts_allow: 10 }, 'DST'), 17);
  // Return TDs published both ways are counted once.
  assert.equal(fdPoints({ pts_allow: 24, def_st_td: 1, def_kr_td: 1 }, 'DST'), 6);
});

test('parseSleeperStats reads both shapes Sleeper serves', () => {
  const arr = parseSleeperStats([
    { player_id: '4034', team: 'DET', player: { first_name: 'Jahmyr', last_name: 'Gibbs', position: 'RB' }, stats: { rush_yd: 100, rush_td: 1, rec: 2, rec_yd: 10 } },
    { player_id: 'BAL', team: 'BAL', player: { position: 'DEF' }, stats: { sack: 2, pts_allow: 14 } },
    { player_id: '99', player: { first_name: 'Kick', last_name: 'Er', position: 'K' }, stats: { fgm: 3 } },
  ]);
  assert.deepEqual(compact(arr), [
    { name: 'Jahmyr Gibbs', position: 'RB', team: 'DET', pts: 18 },
    { name: 'Baltimore Ravens', position: 'DST', team: 'BAL', pts: 3 },   // 2 sacks + 14 allowed
  ]);
  // Older form: object keyed by id, values are the stats; no names.
  const obj = parseSleeperStats({ 4034: { rush_yd: 50 }, BAL: { pts_allow: 0 } });
  assert.equal(obj.find((r) => r.sleeper_id === '4034').pts, 5);
  assert.equal(obj.find((r) => r.sleeper_id === 'BAL').position, 'DST');
  assert.equal(obj.find((r) => r.sleeper_id === 'BAL').pts, 10);
  assert.throws(() => parseSleeperStats([]), /no stat lines/);
  assert.throws(() => parseSleeperStats('nope'), /unexpected shape/);
});

test('score joins actuals to the slate, grades the projection, and checks the value columns', () => {
  const rows = [
    { name: 'Jahmyr Gibbs', position: 'RB', team: 'DET', salary: 9000, fpts: 22, fp_fpts: 24, fppg: 20, value: 2.44, over: 1 },
    { name: 'Marquise Brown', position: 'WR', team: 'KC', salary: 5500, fpts: 11, fp_fpts: 11, fppg: null, value: 2, over: 2 },
    { name: 'Baltimore Ravens', position: 'DST', team: 'BAL', salary: 4200, fpts: 8, fp_fpts: 8, fppg: 7, value: 1.9, over: null },
    { name: 'Late Scratch', position: 'WR', team: 'KC', salary: 6000, fpts: 12, fp_fpts: 12, fppg: 10, value: 2, over: 0 },
  ];
  const actuals = [
    { name: 'Jahmyr Gibbs', position: 'RB', team: 'DET', pts: 18 },
    { name: 'Hollywood Brown', position: 'WR', team: 'KC', pts: 16.5 },   // alias still joins
    { name: 'Baltimore Ravens', position: 'DST', team: 'BAL', pts: 6 },
  ];
  const rep = score(rows, actuals);
  assert.equal(rows[0].actual, 18);
  assert.equal(rows[0].actual_value, 2);
  assert.equal(rows[1].actual, 16.5);
  assert.equal(rows[3].dnp, true);
  assert.deepEqual(rep.dnp.map((r) => r.name), ['Late Scratch']);
  assert.equal(rep.scored, 3);
  // Used projection: |22-18| + |11-16.5| + |8-6| = 11.5 over 3
  assert.equal(rep.overall.used.mae, 3.83);
  assert.equal(rep.overall.fp.mae, 4.5);
  assert.equal(rep.overall.fppg.n, 2);           // Brown has no FanDuel average
  assert.equal(rep.by_position.RB.used.bias, 4);
  assert.equal(rep.picks.by_over.names[0], 'Marquise Brown');
  assert.equal(rep.picks.slate_actual_per_k, round(40.5 / 18.7));
});
function round(x) { return Math.round(x * 100) / 100; }

test('bestWeight finds the blend that would have been closest', () => {
  // Fantasy Points always 4 high, FanDuel's average always 4 low: half and half is exact.
  const t = [[24, 16, 20], [14, 6, 10], [9, 1, 5]];
  const b = bestWeight(t);
  assert.equal(b.weight, 0.5);
  assert.equal(b.mae, 0);
  assert.equal(b.fp_mae, 4);
  // Without FanDuel averages, nothing to learn: weight 0 wins ties.
  assert.equal(bestWeight([[10, null, 8]]).weight, 0);
  assert.equal(bestWeight([]), null);
});
