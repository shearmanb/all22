const test = require('node:test');
const assert = require('node:assert/strict');
const { describe } = require('./slategames');

// Sunday 2026-12-20: 1:00 PM ET = 18:00Z, 4:25 PM ET = 21:25Z, 8:20 PM ET = 01:20Z next day.
const SCHEDULE = [
  { away: 'ATL', home: 'WAS', kickoff: '2026-12-20T18:00:00.000Z' },
  { away: 'DAL', home: 'LAR', kickoff: '2026-12-20T21:25:00.000Z' },
  { away: 'DET', home: 'MIN', kickoff: '2026-12-21T01:20:00.000Z' },
];
const fd = (name, team, opp) => ({ name, team, opp, salary: 6000 });
const fp = (name, team, opp) => ({ name, team, opp: opp || '', fpts: 10 });
// A joined row the way value.build makes it: Fantasy Points' team, FanDuel's opponent.
const row = (fdIdx, team, opp) => ({ fd_idx: fdIdx, team, opp });

test('a game in FanDuel\'s file with no projected player is still a game on the slate', () => {
  const salaries = [fd('A', 'ATL', 'WAS'), fd('B', 'WAS', 'ATL'), fd('C', 'DAL', 'LAR'), fd('D', 'LAR', 'DAL')];
  const projections = [fp('A', 'ATL'), fp('B', 'WAS')];
  const rows = [row(0, 'ATL', 'WAS'), row(1, 'WAS', 'ATL')];
  const out = describe({ rows, salaries, projections, games: SCHEDULE, overrides: null });
  assert.deepEqual(out.games.map((g) => [g.label, g.window, g.players, g.listed, g.projected]), [
    ['ATL @ WAS', 'early', 2, 2, 2],
    ['DAL @ LAR', 'late', 0, 2, 0],
  ]);
  assert.deepEqual(out.files.fanduel, { players: 4, teams: 4, games: 2 });
  assert.deepEqual(out.files.table, { players: 2, games: 1 });
  assert.deepEqual(out.files.unprojected.map((g) => [g.label, g.projected]), [['DAL @ LAR', 0]]);
  assert.deepEqual(out.files.fp_only.teams, []);
  assert.equal(rows[0].window, 'early');
  assert.equal(out.unknown, 0);
});

test('teams Fantasy Points projects that FanDuel\'s file does not list are named, with their window', () => {
  const salaries = [fd('A', 'ATL', 'WAS'), fd('B', 'WAS', 'ATL')];
  const projections = [fp('A', 'ATL'), fp('B', 'WAS'), fp('C', 'DAL'), fp('D', 'LA'), fp('E', 'DET'), fp('F', 'FA')];
  const rows = [row(0, 'ATL', 'WAS'), row(1, 'WAS', 'ATL')];
  const out = describe({ rows, salaries, projections, games: SCHEDULE, overrides: null });
  assert.deepEqual(out.games.map((g) => g.label), ['ATL @ WAS']);
  assert.deepEqual(out.files.unprojected, []);
  assert.deepEqual(out.files.fp_only.teams, ['DAL', 'DET', 'LAR']);
  assert.equal(out.files.fp_only.players, 3);
  assert.deepEqual(out.files.fp_only.games.map((g) => [g.label, g.window, g.players]), [
    ['DAL @ LAR', 'late', 2],
    ['DET @ MIN', 'other', 1],
  ]);
});

test('projected on both sides but nobody matched is reported as that, not as a missing file', () => {
  const salaries = [fd('C', 'DAL', 'LAR'), fd('D', 'LAR', 'DAL')];
  const projections = [fp('Someone Else', 'DAL'), fp('Another', 'LA')];
  const out = describe({ rows: [], salaries, projections, games: SCHEDULE, overrides: null });
  assert.deepEqual(out.files.unprojected.map((g) => [g.label, g.listed, g.projected]), [['DAL @ LAR', 2, 2]]);
});

test('the game is FanDuel\'s team and opponent, even when Fantasy Points files the player elsewhere', () => {
  // Traded on Tuesday: Fantasy Points still says ATL, FanDuel has him on DAL at LAR.
  const salaries = [fd('Mover', 'DAL', 'LAR'), fd('Stayer', 'LAR', 'DAL')];
  const projections = [fp('Mover', 'ATL'), fp('Stayer', 'LA')];
  const rows = [row(0, 'ATL', 'LAR'), row(1, 'LAR', 'DAL')];
  const out = describe({ rows, salaries, projections, games: SCHEDULE, overrides: null });
  assert.deepEqual(out.games.map((g) => [g.label, g.players]), [['DAL @ LAR', 2]]);
  assert.equal(rows[0].window, 'late');
});

test('no schedule: games still come from FanDuel\'s team/opponent pairs, and a pasted list borrows the opponent', () => {
  const salaries = [{ name: 'A', team: 'ATL', opp: '' }, { name: 'B', team: 'WAS', opp: '' }];
  const projections = [fp('A', 'ATL', 'WAS'), fp('B', 'WAS', 'ATL')];
  const rows = [row(0, 'ATL', 'WAS'), row(1, 'WAS', 'ATL')];
  const out = describe({ rows, salaries, projections, games: [], overrides: { 'ATL|WAS': 'late' } });
  assert.deepEqual(out.games.map((g) => [g.key, g.window, g.players, g.set_by_you]), [['ATL|WAS', 'late', 2, true]]);
  assert.equal(rows[1].window, 'late');
});
