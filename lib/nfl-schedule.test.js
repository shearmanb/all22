// Tests for the NFL week schedule: reading ESPN's scoreboard, naming a
// kickoff's window in Eastern time, and stamping a slate's rows with it.
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const schedule = require('./nfl-schedule');
const { scoreboardUrl, eastern, windowOf, kickLabel, parseScoreboard, weekOver, gameKey, cleanOverrides, annotate, easternToIso, parseNflverse, fetchWeek, slateShape } = require('./nfl-schedule');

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

// nflverse's games.csv, as published: columns found by name, times Eastern,
// the Rams as "LA", a quoted stadium name further along the row.
const NFLVERSE =
  'game_id,season,game_type,week,gameday,weekday,gametime,away_team,away_score,home_team,home_score,location,stadium\n' +
  '2025_15_DAL_LA,2025,REG,15,2025-12-14,Sunday,16:25,DAL,20,LA,27,Home,"SoFi Stadium, Inglewood"\n' +
  '2026_01_NE_SEA,2026,REG,1,2026-09-09,Wednesday,20:20,NE,,SEA,,Home,Lumen Field\n' +
  '2026_01_MIA_GB,2026,REG,1,2026-09-13,Sunday,13:00,MIA,,GB,,Home,Lambeau Field\n' +
  '2026_15_DAL_LA,2026,REG,15,2026-12-20,Sunday,16:25,DAL,,LA,,Home,"SoFi Stadium, Inglewood"\n' +
  '2026_15_IND_BAL,2026,REG,15,2026-12-20,Sunday,13:00,IND,,BAL,,Home,M&T Bank Stadium\n' +
  '2026_15_SF_SEA,2026,REG,15,2026-12-17,Thursday,20:15,SF,31,SEA,21,Home,Lumen Field\n' +
  '2026_15_NYG_WAS,2026,REG,15,2026-12-20,Sunday,,NYG,,WAS,,Home,Northwest Stadium\n' +
  '2026_19_LA_CAR,2026,WC,19,2027-01-16,Saturday,16:30,LA,,CAR,,Home,Bank of America Stadium\n';

test('easternToIso turns an Eastern date and time into the instant, winter and summer', () => {
  assert.equal(easternToIso('2026-12-20', '13:00'), '2026-12-20T18:00:00.000Z'); // EST, UTC-5
  assert.equal(easternToIso('2026-09-13', '13:00'), '2026-09-13T17:00:00.000Z'); // EDT, UTC-4
  assert.equal(easternToIso('2026-12-20', '20:20'), '2026-12-21T01:20:00.000Z'); // Sunday night is Monday in UTC
  assert.equal(easternToIso('2026-12-20', ''), null);
  assert.equal(easternToIso('', '13:00'), null);
});

test('parseNflverse reads one week of one season, in kickoff order', () => {
  const games = parseNflverse(NFLVERSE, 2026, 15);
  // Last season's week 15 and this season's other weeks are not this week; a
  // game with no time yet is left out rather than given one.
  assert.deepEqual(games, [
    { away: 'SF', home: 'SEA', kickoff: '2026-12-18T01:15:00.000Z' },
    { away: 'IND', home: 'BAL', kickoff: '2026-12-20T18:00:00.000Z' },
    { away: 'DAL', home: 'LAR', kickoff: '2026-12-20T21:25:00.000Z' }, // "LA" folds to LAR
  ]);
  assert.deepEqual(games.map((g) => windowOf(g.kickoff)), ['other', 'early', 'late']);
  // September is daylight time; the postseason simply continues at week 19.
  assert.equal(parseNflverse(NFLVERSE, 2026, 1)[1].kickoff, '2026-09-13T17:00:00.000Z');
  assert.deepEqual(parseNflverse(NFLVERSE, 2026, 19), [{ away: 'LAR', home: 'CAR', kickoff: '2027-01-16T21:30:00.000Z' }]);
});

test('parseNflverse throws a readable error rather than inventing a schedule', () => {
  assert.throws(() => parseNflverse('', 2026, 15), /not in the shape expected/);
  assert.throws(() => parseNflverse('game_id,season,week,away_team,home_team\n', 2026, 15), /no "gameday" column/);
  assert.throws(() => parseNflverse(NFLVERSE, 2026, 9), /lists no games for week 9 of 2026/);
  const untimed = NFLVERSE.split('\n')[0] + '\n2026_16_NYG_WAS,2026,REG,16,2026-12-27,Sunday,,NYG,,WAS,,Home,X\n';
  assert.throws(() => parseNflverse(untimed, 2026, 16), /no kickoff times yet/);
});

test('parseNflverse refuses a week that only carries a placeholder time', () => {
  // Before the league sets the final week, every game sits at Sunday 1:00.
  const teams = ['ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET', 'GB', 'HOU', 'IND', 'JAX', 'KC', 'LV', 'LAC', 'LA', 'MIA', 'MIN', 'NE', 'NO', 'NYG'];
  let text = NFLVERSE.split('\n')[0] + '\n';
  for (let i = 0; i < teams.length; i += 2) text += `2026_18_${teams[i]}_${teams[i + 1]},2026,REG,18,2027-01-10,Sunday,13:00,${teams[i]},,${teams[i + 1]},,Home,X\n`;
  assert.throws(() => parseNflverse(text, 2026, 18), /placeholder time/);
});

test('fetchWeek takes the first source that answers and names it', async () => {
  const games = [{ away: 'IND', home: 'BAL', kickoff: '2026-12-20T18:00:00.000Z' }];
  const refused = { fetch: async () => { throw new Error('ESPN refused this server (HTTP 403).'); }, label: () => 'ESPN' };
  const answers = { fetch: async () => ({ games, url: 'u' }), label: (s, w) => `second source, week ${w} (${s})` };
  const got = await fetchWeek(2026, 15, [refused, answers]);
  assert.deepEqual(got, { games, url: 'u', source: 'second source, week 15 (2026)' });
});

test('fetchWeek: when no source answers, the error carries every reason', async () => {
  const a = { fetch: async () => { throw new Error('Could not reach the NFL schedule file on GitHub (timed out).'); }, label: () => 'a' };
  const b = { fetch: async () => { throw new Error('ESPN refused this server (HTTP 403).'); }, label: () => 'b' };
  await assert.rejects(() => fetchWeek(2026, 15, [a, b]), /GitHub \(timed out\)\. ESPN refused this server/);
});

test('slateShape names a slate from the windows its games fall in', () => {
  const g = (...wins) => wins.map((window, i) => ({ key: 'G' + i, window }));
  assert.deepEqual(slateShape(g('early', 'early')), { label: '1:00 slate', counts: { early: 2, late: 0, other: 0, none: 0 }, games: 2 });
  assert.equal(slateShape(g('late', 'late', 'late')).label, 'Late slate');
  assert.equal(slateShape(g('early', 'late', 'early')).label, 'Main slate (1:00 + Late)');
  assert.equal(slateShape(g('other')).label, 'Other games');
  assert.equal(slateShape(g('early', 'late', 'other')).label, '1:00 + Late + Other');
  assert.equal(slateShape(g('late', 'other')).label, 'Late + Other');
});

test('slateShape gives no name while any game is unplaced, or there are no games', () => {
  const shape = slateShape([{ key: 'A', window: 'early' }, { key: 'B', window: null }]);
  assert.equal(shape.label, null);
  assert.deepEqual(shape.counts, { early: 1, late: 0, other: 0, none: 1 });
  assert.deepEqual(slateShape([]), { label: null, counts: { early: 0, late: 0, other: 0, none: 0 }, games: 0 });
  assert.equal(slateShape(null).label, null);
});

test('slateShape reads the real thing: annotate\'s games for a 1:00-only file', () => {
  const rows = [{ team: 'BAL', opp: 'IND' }, { team: 'IND', opp: 'BAL' }, { team: 'DET', opp: 'NO' }];
  assert.equal(slateShape(annotate(rows, parseScoreboard(WEEK), null).games).label, '1:00 slate');
  // The same file before any schedule is known has no name yet.
  assert.equal(slateShape(annotate(rows, [], null).games).label, null);
});

test('the built-in copy answers when no live source does, and matches the real week', async () => {
  const dead = { fetch: async () => { throw new Error('refused'); }, label: () => 'dead' };
  const builtIn = { fetch: schedule.fetchBundled, label: () => 'built-in' };
  const got = await schedule.fetchWeek(2026, 15, [dead, builtIn]);
  assert.equal(got.source, 'built-in');
  assert.equal(got.games.length, 16);
  const byWindow = { early: 0, late: 0, other: 0 };
  got.games.forEach((g) => { byWindow[schedule.windowOf(g.kickoff)]++; });
  assert.deepEqual(byWindow, { early: 8, late: 3, other: 5 });
  assert.deepEqual(got.games.filter((g) => schedule.windowOf(g.kickoff) === 'late').map((g) => `${g.away}@${g.home}`).sort(), ['DAL@LAR', 'DEN@LV', 'NYJ@ARI']);
});

test('a season with no built-in copy says so instead of inventing one', async () => {
  await assert.rejects(() => schedule.fetchBundled(1990, 1), /no built-in copy of the 1990 schedule/);
});
