// Tests for the NFL week schedule: reading ESPN's scoreboard, naming a
// kickoff's window in Eastern time, and stamping a slate's rows with it.
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { scoreboardUrl, eastern, windowOf, kickLabel, parseScoreboard, weekOver, gameKey, cleanOverrides, annotate } = require('./nfl-schedule');

// One ESPN scoreboard event, as their API ships it.
function ev(away, home, date, extra) {
  return {
    id: '1', date, name: `${away} at ${home}`, shortName: `${away} @ ${home}`,
    competitions: [Object.assign({
      date,
      competitors: [
        { homeAway: 'home', team: { abbreviation: home } },
        { homeAway: 'away', team: { abbreviation: away } },
      ],
    }, extra || {})],
  };
}

// Week 15 of 2026, in December (Eastern = UTC-5): a Thursday night game, a
// Saturday game, Sunday at 1:00 / 4:05 / 4:25 / 8:20, and Monday night.
const WEEK = {
  events: [
    ev('SF', 'SEA', '2026-12-18T01:15Z'),   // Thu 8:15 PM ET
    ev('DEN', 'LAC', '2026-12-19T21:30Z'),  // Sat 4:30 PM ET
    ev('IND', 'BAL', '2026-12-20T18:00Z'),  // Sun 1:00 PM ET
    ev('DET', 'NO', '2026-12-20T18:00Z'),   // Sun 1:00 PM ET
    ev('WSH', 'LAR', '2026-12-20T21:05Z'),  // Sun 4:05 PM ET
    ev('LV', 'KC', '2026-12-20T21:25Z'),    // Sun 4:25 PM ET
    ev('DAL', 'PHI', '2026-12-21T01:20Z'),  // Sun 8:20 PM ET
    ev('BUF', 'NYJ', '2026-12-22T01:15Z'),  // Mon 8:15 PM ET
  ],
};

test('scoreboardUrl asks for the season, the regular-season type and the week', () => {
  assert.match(scoreboardUrl(2026, 15), /scoreboard\?dates=2026&seasontype=2&week=15$/);
  // Postseason weeks restart at 1; ESPN's week 4 is the Pro Bowl.
  assert.match(scoreboardUrl(2026, 19), /seasontype=3&week=1$/);
  assert.match(scoreboardUrl(2026, 22), /seasontype=3&week=5$/);
});

test('eastern reads an instant on the Eastern wall clock, daylight time included', () => {
  assert.deepEqual(eastern('2026-12-20T18:00Z'), { day: 'Sun', hour: 13, minute: 0 });
  // September is daylight time (UTC-4): 17:00Z is still 1:00 PM.
  assert.deepEqual(eastern('2026-09-13T17:00Z'), { day: 'Sun', hour: 13, minute: 0 });
  // A Sunday-night game is Monday in UTC but Sunday in the East.
  assert.deepEqual(eastern('2026-12-21T01:20Z'), { day: 'Sun', hour: 20, minute: 20 });
  assert.equal(eastern('not a date'), null);
});

test('windowOf: Sunday 1:00 is early, 4:05/4:25 is late, everything else is other', () => {
  assert.equal(windowOf('2026-12-20T18:00Z'), 'early');
  assert.equal(windowOf('2026-09-13T17:00Z'), 'early');
  assert.equal(windowOf('2026-12-20T21:05Z'), 'late');
  assert.equal(windowOf('2026-12-20T21:25Z'), 'late');
  assert.equal(windowOf('2026-12-21T01:20Z'), 'other'); // Sunday night
  assert.equal(windowOf('2026-12-20T14:30Z'), 'other'); // Sunday 9:30 AM, London
  assert.equal(windowOf('2026-12-19T18:00Z'), 'other'); // Saturday 1:00 is not the Sunday slate
  assert.equal(windowOf('2026-12-22T01:15Z'), 'other'); // Monday night
  assert.equal(windowOf(''), null);
});

test('kickLabel writes the Eastern day and time', () => {
  assert.equal(kickLabel('2026-12-20T18:00Z'), 'Sun 1:00 PM');
  assert.equal(kickLabel('2026-12-20T21:25Z'), 'Sun 4:25 PM');
  assert.equal(kickLabel('2026-12-20T14:30Z'), 'Sun 9:30 AM');
  assert.equal(kickLabel('2026-12-18T01:15Z'), 'Thu 8:15 PM');
  assert.equal(kickLabel(null), '');
});

test('parseScoreboard reads every game, folding ESPN\'s team codes', () => {
  const games = parseScoreboard(WEEK);
  assert.equal(games.length, 8);
  assert.deepEqual(games[0], { away: 'SF', home: 'SEA', kickoff: '2026-12-18T01:15:00.000Z' });
  // ESPN writes Washington as WSH; the rest of the app says WAS.
  assert.deepEqual(games.find((g) => g.home === 'LAR'), { away: 'WAS', home: 'LAR', kickoff: '2026-12-20T21:05:00.000Z' });
  // In kickoff order.
  assert.deepEqual(games.map((g) => g.home), ['SEA', 'LAC', 'BAL', 'NO', 'LAR', 'KC', 'PHI', 'NYJ']);
});

test('parseScoreboard leaves out a game with no real time or no real teams', () => {
  const games = parseScoreboard({ events: [
    ev('IND', 'BAL', '2026-12-20T18:00Z'),
    ev('DET', 'NO', '2026-12-20T05:00Z', { timeValid: false }), // time to be announced
    ev('AFC', 'NFC', '2027-02-07T20:00Z'),                      // Pro Bowl
    { id: '9', date: 'soon', competitions: [] },
  ] });
  assert.deepEqual(games.map((g) => g.home), ['BAL']);
});

test('parseScoreboard throws a readable error rather than inventing a schedule', () => {
  assert.throws(() => parseScoreboard(null), /not in the shape expected/);
  assert.throws(() => parseScoreboard({ leagues: [] }), /not in the shape expected/);
  assert.throws(() => parseScoreboard({ events: [] }), /no games for that week/);
  assert.throws(() => parseScoreboard({ events: [{ id: '1' }] }), /none could be read/);
});

test('weekOver: only once the last game kicked off half a day ago', () => {
  const games = parseScoreboard(WEEK);
  assert.equal(weekOver(games, Date.parse('2026-12-20T20:00Z')), false);
  assert.equal(weekOver(games, Date.parse('2026-12-22T03:00Z')), false);
  assert.equal(weekOver(games, Date.parse('2026-12-23T00:00Z')), true);
});

test('gameKey is the same from either side; overrides keep only real windows', () => {
  assert.equal(gameKey('KC', 'BUF'), 'BUF|KC');
  assert.equal(gameKey('BUF', 'KC'), 'BUF|KC');
  assert.deepEqual(cleanOverrides({ 'BUF|KC': 'late', 'DET|NO': 'sometime', nope: 'early' }), { 'BUF|KC': 'late' });
  assert.deepEqual(cleanOverrides(null), {});
});

const ROWS = () => [
  { name: 'Lamar Jackson', team: 'BAL', opp: 'IND' },
  { name: 'Jonathan Taylor', team: 'IND', opp: 'BAL' },
  { name: 'Jahmyr Gibbs', team: 'DET', opp: 'NO' },
  { name: 'Puka Nacua', team: 'LA', opp: 'WSH' },      // the sites' own codes
  { name: 'Patrick Mahomes', team: 'KC', opp: 'LV' },
  { name: 'Josh Allen', team: 'BUF', opp: 'NYJ' },
];

test('annotate stamps each row with its game, kickoff and window', () => {
  const rows = ROWS();
  const out = annotate(rows, parseScoreboard(WEEK), null);
  assert.deepEqual(rows.map((r) => [r.name, r.game, r.kick, r.window]), [
    ['Lamar Jackson', 'BAL|IND', 'Sun 1:00 PM', 'early'],
    ['Jonathan Taylor', 'BAL|IND', 'Sun 1:00 PM', 'early'],
    ['Jahmyr Gibbs', 'DET|NO', 'Sun 1:00 PM', 'early'],
    ['Puka Nacua', 'LAR|WAS', 'Sun 4:05 PM', 'late'],
    ['Patrick Mahomes', 'KC|LV', 'Sun 4:25 PM', 'late'],
    ['Josh Allen', 'BUF|NYJ', 'Mon 8:15 PM', 'other'],
  ]);
  assert.equal(rows[0].kickoff, '2026-12-20T18:00:00.000Z');
  assert.equal(out.unknown, 0);
  // Only the slate's own games, in kickoff order (same time: by name),
  // away @ home, with a head count.
  assert.deepEqual(out.games.map((g) => [g.label, g.window, g.players]), [
    ['DET @ NO', 'early', 1], ['IND @ BAL', 'early', 2], ['WAS @ LAR', 'late', 1], ['LV @ KC', 'late', 1], ['BUF @ NYJ', 'other', 1],
  ]);
  assert.equal(out.games[0].set_by_you, false);
});

test('annotate: the owner\'s override wins over the schedule and is marked', () => {
  const rows = ROWS();
  const out = annotate(rows, parseScoreboard(WEEK), { 'KC|LV': 'other', 'XX|YY': 'early' });
  const mahomes = rows.find((r) => r.name === 'Patrick Mahomes');
  assert.equal(mahomes.window, 'other');
  assert.equal(mahomes.kick, 'Sun 4:25 PM'); // the real time is still shown
  const game = out.games.find((g) => g.key === 'KC|LV');
  assert.deepEqual([game.window, game.auto, game.set_by_you], ['other', 'late', true]);
});

test('annotate with no schedule: games still listed, nobody guessed into a window', () => {
  const rows = ROWS();
  const out = annotate(rows, [], { 'DET|NO': 'early' });
  assert.equal(out.games.length, 5);
  assert.deepEqual(out.games.map((g) => g.label).sort(), ['BAL vs IND', 'BUF vs NYJ', 'DET vs NO', 'KC vs LV', 'LAR vs WAS']);
  assert.equal(out.unknown, 5);
  assert.deepEqual(rows.map((r) => r.window), [null, null, 'early', null, null, null]);
  assert.ok(rows.every((r) => r.kickoff === null && r.kick === ''));
});

test('annotate: a schedule that pairs his team with someone else gives him no time', () => {
  // The slate says DET plays CHI; this schedule (another week's) says DET @ NO.
  const rows = [{ name: 'Jahmyr Gibbs', team: 'DET', opp: 'CHI' }, { name: 'No Team', team: '', opp: '' }];
  const out = annotate(rows, parseScoreboard(WEEK), null);
  assert.deepEqual([rows[0].game, rows[0].kickoff, rows[0].window], ['CHI|DET', null, null]);
  assert.deepEqual([rows[1].game, rows[1].window], [null, null]);
  assert.equal(out.unknown, 2);
  assert.deepEqual(out.games.map((g) => g.label), ['CHI vs DET']);
});

test('annotate: a row with a team but no opponent takes the schedule\'s word', () => {
  const rows = [{ name: 'Josh Allen', team: 'BUF', opp: '' }];
  annotate(rows, parseScoreboard(WEEK), null);
  assert.deepEqual([rows[0].game, rows[0].window], ['BUF|NYJ', 'other']);
});
