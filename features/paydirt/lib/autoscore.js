// Pay Dirt results, fetched. results.js is the pure scoring; this is the I/O:
// pull a week of Sleeper stats, name the rows Sleeper left unnamed from
// players_master (joined exactly on sleeper_id), and store FanDuel points on
// the slate. ensureScored() runs on boot and every 6h from server.js: any
// slate whose week Sleeper says is over and that has no results yet is scored
// by itself, so the feedback is there without anyone remembering to ask.
const pool = require('../../../db/pool');
const results = require('./results');
const sources = require('../../adp/lib/sources');

const FETCH_TIMEOUT_MS = 20000;
const USER_AGENT = 'Mozilla/5.0 (compatible; All22/1.0; personal fantasy tool)';
const hasDb = () => Boolean(process.env.DATABASE_URL);

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Sleeper responded ${res.status}`);
  return res.json();
}

// Week of stats -> [{ name, position, team, pts }]. Tries the same URL family
// as the projections Edge Rush reads, then Sleeper's older v1 path.
async function fetchWeek(season, week) {
  const pos = ['QB', 'RB', 'WR', 'TE', 'DEF'].map((p) => `position[]=${p}`).join('&');
  const urls = [
    `https://api.sleeper.app/stats/nfl/${season}/${week}?season_type=regular&${pos}`,
    `https://api.sleeper.app/v1/stats/nfl/regular/${season}/${week}`,
  ];
  const errors = [];
  for (const url of urls) {
    try {
      const parsed = results.parseSleeperStats(await getJson(url));
      await nameFromMaster(parsed);
      const list = results.compact(parsed);
      if (list.length) return { list, url };
      errors.push(`${url}: no players with stats`);
    } catch (e) { errors.push(`${url}: ${e.message}`); }
  }
  throw new Error(`Could not get week ${week} (${season}) stats from Sleeper — ${errors.join('; ')}`);
}

async function nameFromMaster(parsed) {
  const missing = parsed.filter((r) => !r.name && r.sleeper_id);
  if (!missing.length || !hasDb()) return;
  const { rows } = await pool.query('SELECT sleeper_id, name, position, team FROM players_master WHERE sleeper_id = ANY($1)', [missing.map((r) => r.sleeper_id)]);
  const by = new Map(rows.map((r) => [r.sleeper_id, r]));
  for (const r of missing) {
    const m = by.get(r.sleeper_id);
    if (!m) continue;
    r.name = m.name;
    r.position = r.position || (m.position === 'DEF' ? 'DST' : String(m.position || '').toUpperCase());
    r.team = r.team || m.team || '';
  }
  // Scored as offense before the position was known; a defense never is.
  for (let i = parsed.length - 1; i >= 0; i--) if (!['QB', 'RB', 'WR', 'TE', 'DST'].includes(parsed[i].position)) parsed.splice(i, 1);
}

// The season a slate belongs to: its file's, else the NFL season it was saved in.
function slateSeason(s) {
  return s.season || sources.seasonYear(new Date(s.created_at));
}

async function scoreSlate(id, override) {
  const { rows } = await pool.query('SELECT id, nfl_week, season, created_at FROM dfs_slates WHERE id = $1', [id]);
  if (!rows.length) throw Object.assign(new Error('That saved slate no longer exists.'), { status: 404 });
  const s = rows[0];
  const week = Number((override || {}).week) || s.nfl_week;
  const season = Number((override || {}).season) || slateSeason(s);
  if (!week) throw Object.assign(new Error('This slate has no NFL week on it — enter the week to score it.'), { status: 400 });
  const got = await fetchWeek(season, week);
  await pool.query(
    'UPDATE dfs_slates SET actuals = $2, actuals_source = $3, actuals_at = now(), nfl_week = COALESCE(nfl_week, $4) WHERE id = $1',
    [id, JSON.stringify(got.list), `Sleeper week ${week} stats (${season}) · ${got.list.length} players`, week]
  );
}

// Score every finished, unscored slate. Never throws: a failure is logged and
// retried on the next run, and the page's own button says what went wrong.
async function ensureScored() {
  if (!hasDb()) return;
  try {
    const state = await getJson('https://api.sleeper.app/v1/state/nfl');
    const curSeason = Number(state.season), curWeek = Number(state.week);
    if (!curSeason) return;
    const { rows } = await pool.query('SELECT id, nfl_week, season, created_at FROM dfs_slates WHERE actuals IS NULL AND nfl_week IS NOT NULL ORDER BY created_at DESC LIMIT 20');
    for (const s of rows) {
      const season = slateSeason(s);
      const over = season < curSeason || (season === curSeason && s.nfl_week < curWeek);
      if (!over) continue;
      try { await scoreSlate(s.id); console.log(`paydirt: scored slate ${s.id} (week ${s.nfl_week})`); } catch (e) { console.error(`paydirt: auto-score slate ${s.id}: ${e.message}`); }
    }
  } catch (e) {
    console.error(`paydirt: auto-score: ${e.message}`);
  }
}

module.exports = { fetchWeek, scoreSlate, ensureScored, slateSeason };
