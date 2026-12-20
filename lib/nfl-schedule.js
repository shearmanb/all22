// NFL kickoff times, a week at a time — and which Sunday window a game is in.
//
// Nothing the owner uploads says when a game starts (Fantasy Points' export
// and FanDuel's players list name the opponent, never the hour), so the week's
// schedule comes from ESPN's public scoreboard:
//   https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard
//     ?dates=<season>&seasontype=2&week=<n>
//   -> { events: [{ date, competitions: [{ date, timeValid,
//        competitors: [{ homeAway, team: { abbreviation } }] }] }] }
// No login, no key. It is undocumented, so the parser shape-checks and throws
// a readable error rather than inventing a schedule (the same stance as Edge
// Rush's ESPN feed and Pay Dirt's DraftKings fetch).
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
const pool = require('../db/pool');
const players = require('./players');

const FETCH_TIMEOUT_MS = 8000;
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

async function fetchWeek(season, week) {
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

// Every game kicked off at least half a day ago: nothing left to reschedule.
function weekOver(games, now) {
  const last = Math.max(...games.map((g) => Date.parse(g.kickoff)));
  return Number.isFinite(last) && last + 12 * 60 * 60 * 1000 < now;
}

// Don't make every page load wait out a dead ESPN: after a failure, a week is
// not re-asked for a few minutes (the "re-check" button skips this).
const lastFailure = new Map();

// One week's games: { games, source, fetched_at, error }. Never throws — a
// failed lookup comes back as `error` beside whatever copy is already stored,
// so the caller can show both the stale times and why they are stale.
async function getWeek(season, week, opts) {
  const refresh = Boolean((opts || {}).refresh);
  const now = Date.now();
  const key = `${season}:${week}`;
  let stored = null;
  if (hasDb()) {
    try {
      const { rows } = await pool.query('SELECT games, source, fetched_at FROM nfl_week_games WHERE season = $1 AND week = $2', [season, week]);
      if (rows.length && Array.isArray(rows[0].games) && rows[0].games.length) stored = rows[0];
    } catch (e) {
      console.error(`nfl-schedule: read ${key}: ${e.message}`);
    }
  }
  const have = stored
    ? { games: stored.games, source: stored.source, fetched_at: stored.fetched_at, error: null }
    : { games: [], source: null, fetched_at: null, error: null };
  if (stored && !refresh && (weekOver(stored.games, now) || now - new Date(stored.fetched_at).getTime() < RECHECK_MS)) return have;
  const failed = lastFailure.get(key);
  if (!refresh && failed && now - failed.at < RETRY_AFTER_FAILURE_MS) return Object.assign(have, { error: failed.message });
  try {
    const got = await fetchWeek(season, week);
    lastFailure.delete(key);
    const source = `ESPN week ${week} schedule (${season})`;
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

module.exports = {
  WINDOWS, WINDOW_LABELS, scoreboardUrl, eastern, windowOf, kickLabel, parseScoreboard,
  fetchWeek, getWeek, weekOver, gameKey, GAME_KEY_RE, cleanOverrides, annotate,
};
