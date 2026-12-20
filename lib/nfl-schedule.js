// NFL kickoff times, a week at a time — and which Sunday window a game is in.
//
// Nothing the owner uploads says when a game starts (Fantasy Points' export
// and FanDuel's players list name the opponent, never the hour), so the week's
// schedule is looked up. Two public sources, tried in this order:
//   1. nflverse's game file — the open NFL data project's games.csv, kept on
//      GitHub and refreshed as the league changes its schedule:
//        https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv
//        game_id,season,game_type,week,gameday,weekday,gametime,away_team,…,home_team,…
//      gameday is the date and gametime the EASTERN kickoff ("13:00"). It is
//      first because GitHub answers any server; ESPN refuses Railway's (HTTP
//      403, found the day this shipped). Postseason weeks simply continue (19+).
//   2. ESPN's public scoreboard, the backup:
//        https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard
//          ?dates=<season>&seasontype=2&week=<n>
//        -> { events: [{ date, competitions: [{ date, timeValid,
//           competitors: [{ homeAway, team: { abbreviation } }] }] }] }
// No login, no key, for either. Neither is a contract, so both parsers
// shape-check and throw a readable error rather than inventing a schedule (the
// same stance as Edge Rush's ESPN feed and Pay Dirt's DraftKings fetch), and a
// failure names every source that was tried.
//
// A week is stored once (nfl_week_games) and shared by everything that asks.
// A week still to be played is re-checked every few hours — the NFL flexes
// games between windows late in the season — and a finished week never again.
//
// Windows are read in EASTERN time, because that is how the slates are named:
//   early  Sunday, kicking off from noon up to 3:00 PM ET   (the 1:00 games)
//   late   Sunday, 3:00 PM up to 6:00 PM ET                 (4:05 / 4:25)
//   other  everything else — Thursday, Saturday, Sunday morning (London),
//          Sunday night, Monday
// A game whose time isn't known has NO window; it is never guessed into one.
const fs = require('fs');
const path = require('path');
const pool = require('../db/pool');
const players = require('./players');

const FETCH_TIMEOUT_MS = 8000;
// The nflverse file is every game since 1999 (~2 MB), so it gets longer.
const NFLVERSE_TIMEOUT_MS = 15000;
const NFLVERSE_URL = 'https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv';
const RECHECK_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
const USER_AGENT = 'Mozilla/5.0 (compatible; All22/1.0; personal fantasy tool)';
const hasDb = () => Boolean(process.env.DATABASE_URL);

const WINDOWS = ['early', 'late', 'other'];
const WINDOW_LABELS = { early: '1:00', late: 'Late', other: 'Other' };

// Weeks 19+ are the postseason, which ESPN numbers from 1 again (and gives
// the Pro Bowl week 4, so the Super Bowl is week 5).
function scoreboardUrl(season, week) {
  const post = week > 18;
  const w = post ? (week - 18 >= 4 ? 5 : week - 18) : week;
  return `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${encodeURIComponent(season)}&seasontype=${post ? 3 : 2}&week=${w}`;
}

const ET_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: false,
});

// An instant -> its Eastern wall clock { day: 'Sun', hour: 13, minute: 0 }.
function eastern(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const parts = {};
  for (const p of ET_PARTS.formatToParts(new Date(t))) parts[p.type] = p.value;
  // hour12:false writes midnight as "24" on some ICU versions.
  return { day: parts.weekday, hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

function windowOf(iso) {
  const e = eastern(iso);
  if (!e) return null;
  if (e.day !== 'Sun') return 'other';
  if (e.hour >= 12 && e.hour < 15) return 'early';
  if (e.hour >= 15 && e.hour < 18) return 'late';
  return 'other';
}

// "Sun 1:00 PM" — Eastern, the way the slate is talked about.
function kickLabel(iso) {
  const e = eastern(iso);
  if (!e) return '';
  const h = e.hour % 12 || 12;
  return `${e.day} ${h}:${String(e.minute).padStart(2, '0')} ${e.hour >= 12 ? 'PM' : 'AM'}`;
}

// Scoreboard JSON -> [{ away, home, kickoff }] in kickoff order. A game ESPN
// lists without a real time (timeValid false: postponed, or not yet scheduled)
// is left out, so its players show as "no kickoff time" rather than under a
// placeholder hour.
function parseScoreboard(json) {
  if (!json || !Array.isArray(json.events)) {
    throw new Error('ESPN\'s schedule answered, but not in the shape expected (no list of games) — they may have changed it.');
  }
  const games = [];
  for (const ev of json.events) {
    const comp = ev && Array.isArray(ev.competitions) ? ev.competitions[0] : null;
    const sides = comp && Array.isArray(comp.competitors) ? comp.competitors : [];
    const abbr = (side) => {
      const c = sides.find((s) => s && s.homeAway === side);
      return c && c.team ? players.primaryTeam(c.team.abbreviation) : '';
    };
    const home = abbr('home'), away = abbr('away');
    const t = Date.parse((comp && comp.date) || (ev && ev.date) || '');
    if (!home || !away || home === away || !Number.isFinite(t)) continue;
    if (comp && comp.timeValid === false) continue;
    games.push({ away, home, kickoff: new Date(t).toISOString() });
  }
  if (!games.length) {
    throw new Error(json.events.length
      ? 'ESPN\'s schedule listed games but none could be read (no teams or kickoff times) — they may have changed it.'
      : 'ESPN lists no games for that week.');
  }
  games.sort((a, b) => a.kickoff.localeCompare(b.kickoff) || a.home.localeCompare(b.home));
  return games;
}

// An Eastern wall-clock date and time ("2026-12-20", "13:00") -> the instant,
// as ISO. Eastern is UTC-5 in winter and UTC-4 in summer; whichever of the two
// reads back as the hour that was written is the right one.
function easternToIso(day, time) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || '').trim());
  const t = /^(\d{1,2}):(\d{2})/.exec(String(time || '').trim());
  if (!d || !t) return null;
  for (const offset of [5, 4]) {
    const iso = new Date(Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1] + offset, +t[2])).toISOString();
    const e = eastern(iso);
    if (e && e.hour === +t[1] % 24 && e.minute === +t[2]) return iso;
  }
  return null;
}

// One CSV line -> its cells (quotes honoured; the file quotes stadium names).
function csvCells(line) {
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

// nflverse's games.csv -> one week's [{ away, home, kickoff }] in kickoff
// order. Columns are found by name. A game with no time yet is left out, as
// with ESPN, so its players read "no kickoff time" instead of a made-up hour.
function parseNflverse(text, season, week) {
  const lines = String(text || '').split(/\r?\n/);
  const head = csvCells(lines[0] || '').map((c) => c.trim().toLowerCase());
  const col = {};
  for (const name of ['season', 'week', 'gameday', 'gametime', 'away_team', 'home_team']) {
    col[name] = head.indexOf(name);
    if (col[name] < 0) throw new Error(`The NFL schedule file (nflverse) is not in the shape expected (no "${name}" column) — it may have changed.`);
  }
  const games = [];
  let listed = 0;
  for (let i = 1; i < lines.length; i++) {
    // Cheap pre-filter: every game_id starts with its season.
    if (!lines[i].startsWith(`${season}_`)) continue;
    const c = csvCells(lines[i]);
    if (Number(c[col.season]) !== Number(season) || Number(c[col.week]) !== Number(week)) continue;
    listed++;
    const away = players.primaryTeam(c[col.away_team]);
    const home = players.primaryTeam(c[col.home_team]);
    const kickoff = easternToIso(c[col.gameday], c[col.gametime]);
    if (!home || !away || home === away || !kickoff) continue;
    games.push({ away, home, kickoff });
  }
  if (!games.length) {
    throw new Error(listed
      ? `The NFL schedule file (nflverse) lists week ${week} of ${season} but with no kickoff times yet.`
      : `The NFL schedule file (nflverse) lists no games for week ${week} of ${season}.`);
  }
  // Until the league sets a week's times (the last week of the season, most
  // years) the file carries every game at one placeholder kickoff. No real
  // week has a full card starting at the same minute, so that is not a time.
  if (games.length >= 10 && games.every((g) => g.kickoff === games[0].kickoff)) {
    throw new Error(`The NFL schedule file (nflverse) has only a placeholder time for week ${week} of ${season} — the league hasn't set that week's kickoffs yet.`);
  }
  games.sort((a, b) => a.kickoff.localeCompare(b.kickoff) || a.home.localeCompare(b.home));
  return games;
}

async function fetchNflverse(season, week) {
  let res;
  try {
    res = await fetch(NFLVERSE_URL, { headers: { accept: 'text/csv,text/plain', 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(NFLVERSE_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Could not reach the NFL schedule file on GitHub (${e.name === 'TimeoutError' ? 'timed out' : e.message}).`);
  }
  if (!res.ok) throw new Error(`The NFL schedule file on GitHub responded ${res.status}.`);
  return { games: parseNflverse(await res.text(), season, week), url: NFLVERSE_URL };
}

async function fetchEspn(season, week) {
  const url = scoreboardUrl(season, week);
  let res;
  try {
    res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Could not reach ESPN's schedule (${e.name === 'TimeoutError' ? 'timed out' : e.message}).`);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`ESPN refused this server (HTTP ${res.status}) — they block some cloud addresses.`);
  if (!res.ok) throw new Error(`ESPN's schedule responded ${res.status}.`);
  let json;
  try { json = await res.json(); } catch (e) { throw new Error('ESPN\'s schedule answered with something other than JSON (often a block page).'); }
  return { games: parseScoreboard(json), url };
}

// The season's schedule as shipped with the app (lib/data/nfl-games-<season>.csv
// — the nflverse file cut down to one season and the columns read here). The
// last resort: kickoff windows must not depend on this server being able to
// reach anyone, because a host that refuses it (ESPN does) or a network blip
// would leave every toggle with nothing to show. The live sources come first
// because the NFL flexes games late in the season and this copy is only as
// fresh as the day it was saved, which its label says.
const BUNDLED_SAVED = '2026-12-20';
function bundledPath(season) { return path.join(__dirname, 'data', `nfl-games-${Number(season)}.csv`); }
async function fetchBundled(season, week) {
  let text;
  try { text = fs.readFileSync(bundledPath(season), 'utf8'); } catch (e) {
    throw new Error(`The app has no built-in copy of the ${season} schedule.`);
  }
  return { games: parseNflverse(text, season, week), url: null };
}

const SOURCES = [
  { fetch: fetchNflverse, label: (season, week) => `NFL schedule via nflverse, week ${week} (${season})` },
  { fetch: fetchEspn, label: (season, week) => `ESPN week ${week} schedule (${season})` },
  { fetch: fetchBundled, label: (season, week) => `NFL schedule, the app's built-in copy saved ${BUNDLED_SAVED}, week ${week} (${season})` },
];

// The week from the first source that answers: { games, url, source }. When
// none does, the error carries every source's own reason, in order.
async function fetchWeek(season, week, sources) {
  const errors = [];
  for (const src of sources || SOURCES) {
    try {
      const got = await src.fetch(season, week);
      return { games: got.games, url: got.url, source: src.label(season, week) };
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(errors.join(' '));
}

// Every game kicked off at least half a day ago: nothing left to reschedule.
function weekOver(games, now) {
  const last = Math.max(...games.map((g) => Date.parse(g.kickoff)));
  return Number.isFinite(last) && last + 12 * 60 * 60 * 1000 < now;
}

// Don't make every page load wait out dead sources: after a failure, a week is
// not re-asked for a few minutes (the "re-check" button skips this).
const lastFailure = new Map();

// The copy of a week already in the database, or null. Never asks the network
// — for callers (a list of many slates) that must not wait on one.
async function storedWeek(season, week) {
  if (!hasDb() || !season || !week) return null;
  try {
    const { rows } = await pool.query('SELECT games, source, fetched_at FROM nfl_week_games WHERE season = $1 AND week = $2', [season, week]);
    if (rows.length && Array.isArray(rows[0].games) && rows[0].games.length) return rows[0];
  } catch (e) {
    console.error(`nfl-schedule: read ${season}:${week}: ${e.message}`);
  }
  return null;
}

// One week's games: { games, source, fetched_at, error }. Never throws — a
// failed lookup comes back as `error` beside whatever copy is already stored,
// so the caller can show both the stale times and why they are stale.
async function getWeek(season, week, opts) {
  const refresh = Boolean((opts || {}).refresh);
  const now = Date.now();
  const key = `${season}:${week}`;
  const stored = await storedWeek(season, week);
  const have = stored
    ? { games: stored.games, source: stored.source, fetched_at: stored.fetched_at, error: null }
    : { games: [], source: null, fetched_at: null, error: null };
  if (stored && !refresh && (weekOver(stored.games, now) || now - new Date(stored.fetched_at).getTime() < RECHECK_MS)) return have;
  const failed = lastFailure.get(key);
  if (!refresh && failed && now - failed.at < RETRY_AFTER_FAILURE_MS) return Object.assign(have, { error: failed.message });
  try {
    const got = await fetchWeek(season, week);
    lastFailure.delete(key);
    const source = got.source;
    const fetchedAt = new Date();
    if (hasDb()) {
      try {
        await pool.query(
          `INSERT INTO nfl_week_games (season, week, games, source, fetched_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (season, week) DO UPDATE SET games = EXCLUDED.games, source = EXCLUDED.source, fetched_at = EXCLUDED.fetched_at`,
          [season, week, JSON.stringify(got.games), source, fetchedAt]
        );
      } catch (e) {
        console.error(`nfl-schedule: store ${key}: ${e.message}`);
      }
    }
    return { games: got.games, source, fetched_at: fetchedAt, error: null };
  } catch (e) {
    console.error(`nfl-schedule: fetch ${key}: ${e.message}`);
    lastFailure.set(key, { at: now, message: e.message });
    return Object.assign(have, { error: e.message });
  }
}

// The two teams, sorted — one key for a game whichever side a row is on, and
// whether or not anyone knows who is at home.
function gameKey(a, b) { return [a, b].sort().join('|'); }
const GAME_KEY_RE = /^[A-Z]{2,3}\|[A-Z]{2,3}$/;

function cleanOverrides(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  for (const [k, v] of Object.entries(o)) if (GAME_KEY_RE.test(k) && WINDOWS.includes(v)) out[k] = v;
  return out;
}

// Stamp each row ({ team, opp, ... }) with its game:
//   game     the game key, or null when the row names no opponent and the
//            schedule doesn't know his team
//   kickoff  ISO instant, or null     kick  "Sun 1:00 PM" (Eastern), or ''
//   window   early | late | other, or null when nothing says — the owner's
//            override first, then the schedule
// and return the slate's games (in kickoff order, timeless ones last) with how
// many rows each holds, plus how many rows ended with no window.
//
// A schedule that pairs his team with a DIFFERENT opponent than the row names
// is some other week's schedule as far as that row goes, so it gets no time
// from it — the opponent on the slate is the fact, the lookup is the guess.
function annotate(rows, games, overrides) {
  const over = cleanOverrides(overrides);
  const byTeam = new Map();
  for (const g of games || []) { byTeam.set(g.home, g); byTeam.set(g.away, g); }
  const seen = new Map();
  let unknown = 0;
  for (const r of rows) {
    const team = players.primaryTeam(r.team) || '';
    const opp = players.primaryTeam(r.opp) || '';
    let g = team ? byTeam.get(team) : null;
    if (g && opp && g.home !== opp && g.away !== opp) g = null;
    const key = g ? gameKey(g.home, g.away) : (team && opp && team !== opp ? gameKey(team, opp) : null);
    const auto = g ? windowOf(g.kickoff) : null;
    r.game = key;
    r.kickoff = g ? g.kickoff : null;
    r.kick = g ? kickLabel(g.kickoff) : '';
    r.window = (key && over[key]) || auto;
    if (!r.window) unknown++;
    if (!key) continue;
    let entry = seen.get(key);
    if (!entry) {
      const teams = key.split('|');
      entry = {
        key,
        label: g ? `${g.away} @ ${g.home}` : `${teams[0]} vs ${teams[1]}`,
        kickoff: r.kickoff, kick: r.kick, auto,
        window: r.window, set_by_you: Boolean(over[key]), players: 0,
      };
      seen.set(key, entry);
    }
    entry.players++;
  }
  const list = [...seen.values()].sort((a, b) =>
    (a.kickoff ? 0 : 1) - (b.kickoff ? 0 : 1) || String(a.kickoff || '').localeCompare(String(b.kickoff || '')) || a.label.localeCompare(b.label));
  return { games: list, unknown };
}

// What kind of slate a set of games is, from the windows they fall in —
// annotate()'s games in, { label, counts, games } out. FanDuel sells the same
// Sunday several ways (every afternoon game, the 1:00 games only, the late
// games only), each its own players list, so a saved slate needs a name for
// which one it is. No label when any game has no window: a slate is not called
// "the 1:00 slate" while one of its games is unplaced.
function slateShape(games) {
  const counts = { early: 0, late: 0, other: 0, none: 0 };
  for (const g of games || []) counts[WINDOWS.includes(g.window) ? g.window : 'none']++;
  const present = WINDOWS.filter((w) => counts[w] > 0);
  let label = null;
  if (present.length && !counts.none) {
    if (present.length === 1) label = present[0] === 'other' ? 'Other games' : `${WINDOW_LABELS[present[0]]} slate`;
    else if (present.join('+') === 'early+late') label = 'Main slate (1:00 + Late)';
    else label = present.map((w) => WINDOW_LABELS[w]).join(' + ');
  }
  return { label, counts, games: (games || []).length };
}

module.exports = {
  WINDOWS, WINDOW_LABELS, scoreboardUrl, eastern, windowOf, kickLabel, parseScoreboard,
  easternToIso, parseNflverse, NFLVERSE_URL, fetchNflverse, fetchEspn, fetchBundled, fetchWeek, getWeek, storedWeek, weekOver, slateShape, gameKey, GAME_KEY_RE, cleanOverrides, annotate,
};
