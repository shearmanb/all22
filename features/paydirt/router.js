// Pay Dirt — projected fantasy points per FanDuel dollar. Mounted at /api/paydirt.
// The join itself is pure (lib/value.js); this router only stores the two
// uploaded files per slate and recomputes the table from them on read.
const express = require('express');
const pool = require('../../db/pool');
const value = require('./lib/value');
const underdogQuick = require('../combine/lib/underdog-quick');
const arb = require('./lib/arb');
const dk = require('./lib/dk');
const results = require('./lib/results');
const autoscore = require('./lib/autoscore');
const settings = require('../../lib/settings');
const PaydirtBuild = require('./public/paydirt-build');
const schedule = require('../../lib/nfl-schedule');
const slateGames = require('./lib/slategames');

const router = express.Router();
const hasDb = () => Boolean(process.env.DATABASE_URL);

// Pay Dirt's dials (settings 'paydirt.options'), editable on the page:
//   fppg_weight   share of FanDuel's season average blended into the projection
//                 (0 = Fantasy Points alone). Provisional default 0.2 until the
//                 results check has enough scored slates to suggest one.
//   dk_badge_pct  how far (%) a player's FD-vs-DK edge must be before the main
//                 table badges him.
const DEFAULT_OPTIONS = { fppg_weight: 0.2, dk_badge_pct: 5 };
function cleanOptions(o) {
  const src = o && typeof o === 'object' ? o : {};
  const w = Number(src.fppg_weight);
  const b = Number(src.dk_badge_pct);
  return {
    fppg_weight: Number.isFinite(w) ? Math.min(1, Math.max(0, Math.round(w * 100) / 100)) : DEFAULT_OPTIONS.fppg_weight,
    dk_badge_pct: Number.isFinite(b) ? Math.min(50, Math.max(0, b)) : DEFAULT_OPTIONS.dk_badge_pct,
  };
}
async function getOptions() { return cleanOptions(await settings.get('paydirt.options', DEFAULT_OPTIONS)); }

function compute(projections, salaries, dkSalaries, opts) {
  opts = opts || {};
  const out = value.build(projections, salaries, { fppgWeight: opts.fppgWeight });
  const meta = underdogQuick.detectMeta(projections);
  out.week = meta.week;
  out.season = meta.season;
  // FanDuel vs DraftKings, when the slate carries DK salaries. A DK file that
  // can't be read must not cost the owner the FanDuel table, so its error
  // rides along instead of failing the whole slate.
  if (dkSalaries && String(dkSalaries).trim()) {
    try { out.arb = arb.compare(salaries, dkSalaries, out); } catch (e) { out.arb_error = e.message; }
  }
  // What the slate actually scored, once Sleeper has the week's stats.
  if (Array.isArray(opts.actuals) && opts.actuals.length) out.results = results.score(out.rows, opts.actuals);
  return out;
}

// Build the table from two uploaded files without saving anything.
// Body: { projections, salaries }.
router.post('/build', async (req, res) => {
  try {
    const { projections, salaries } = req.body || {};
    if (!projections || !String(projections).trim()) return res.status(400).json({ ok: false, error: 'Choose the Fantasy Points projections file first (step 1).' });
    if (!salaries || !String(salaries).trim()) return res.status(400).json({ ok: false, error: 'Choose the FanDuel salaries file or paste them (step 2).' });
    let data;
    const options = await getOptions();
    try { data = compute(String(projections), String(salaries), null, { fppgWeight: options.fppg_weight }); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    data.options = options;
    res.json({ ok: true, data });
  } catch (err) {
    console.error(`POST /api/paydirt/build: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not build the points-per-dollar table.' });
  }
});

// Which slate each saved slate IS — "1:00 slate", "Late slate", "Main slate
// (1:00 + Late)" — from the games in its FanDuel file, so two slates saved for
// the same week can be told apart in the picker. Only the newest few are
// labelled (each needs its salaries file read), only the newest one's week may
// be looked up over the network, and a slate that can't be read just goes
// without a label — the list itself never fails over this.
const LABELLED_SLATES = 25;
async function labelSlates(list) {
  if (!list.length) return;
  try {
    const { rows } = await pool.query('SELECT id, nfl_week, season, created_at, salaries, window_overrides FROM dfs_slates ORDER BY created_at DESC LIMIT $1', [LABELLED_SLATES]);
    const weeks = new Map();
    for (let i = 0; i < rows.length; i++) {
      const s = rows[i];
      const entry = list.find((x) => x.id === s.id);
      if (!entry || !s.nfl_week) continue;
      const season = autoscore.slateSeason(s);
      const key = `${season}:${s.nfl_week}`;
      if (!weeks.has(key)) {
        const got = i === 0 ? await schedule.getWeek(season, s.nfl_week) : await schedule.storedWeek(season, s.nfl_week);
        weeks.set(key, (got && got.games) || []);
      }
      try {
        const fd = value.parseSalaries(s.salaries).map((r) => ({ team: r.team, opp: r.opp }));
        const shape = schedule.slateShape(schedule.annotate(fd, weeks.get(key), s.window_overrides).games);
        entry.games = shape.games;
        entry.label = shape.label;
      } catch (e) { /* an unreadable slate says so when it is opened */ }
    }
  } catch (e) {
    console.error(`GET /api/paydirt/slates labels: ${e.message}`);
  }
}

router.get('/slates', async (req, res) => {
  try {
    if (!hasDb()) return res.json({ ok: true, data: [] });
    const { rows } = await pool.query('SELECT id, name, nfl_week, season, created_at FROM dfs_slates ORDER BY created_at DESC LIMIT 100');
    await labelSlates(rows);
    res.json({ ok: true, data: rows });
  } catch (err) {
    console.error(`GET /api/paydirt/slates: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not load saved slates.' });
  }
});

// Save a slate. Body: { name, projections, salaries }.
router.post('/slates', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saving slates needs a database (DATABASE_URL is not set).' });
    const { projections, salaries } = req.body || {};
    let data;
    const options = await getOptions();
    try { data = compute(String(projections || ''), String(salaries || ''), null, { fppgWeight: options.fppg_weight }); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    const name = String((req.body || {}).name || '').trim() || (data.week ? `FanDuel Week ${data.week}` : 'FanDuel slate');
    const { rows } = await pool.query(
      'INSERT INTO dfs_slates (name, nfl_week, season, projections, salaries) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, nfl_week, season, created_at',
      [name, data.week, data.season, String(projections), String(salaries)]
    );
    res.json({ ok: true, data: Object.assign(data, { slate: rows[0] }) });
  } catch (err) {
    console.error(`POST /api/paydirt/slates: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not save that slate.' });
  }
});

// Which kickoff window each player's game is in (1:00 / late / other), so the
// table can show one slate's players. Neither uploaded file says when a game
// starts, so the week's schedule is looked up (lib/nfl-schedule.js) and each
// row is stamped with game/kickoff/kick/window; the owner's own per-game
// overrides outrank it. A lookup that fails does not cost the table: the rows
// simply carry no window and `kickoffs.error` says why, on the page.
async function attachKickoffs(data, s, opts) {
  const week = s.nfl_week || data.week || null;
  const season = autoscore.slateSeason(s);
  let got = { games: [], source: null, fetched_at: null, error: null };
  if (week) got = await schedule.getWeek(season, week, { refresh: Boolean((opts || {}).refreshKickoffs) });
  else got.error = 'This slate\'s projections file didn\'t say which NFL week it is, so its kickoff times can\'t be looked up.';
  // The slate's games are read from FanDuel's file itself, not from the joined
  // table: a game with no projected player is still on the slate, and the page
  // must be able to say so instead of concluding the file doesn't have it.
  let ann;
  try {
    ann = slateGames.describe({
      rows: data.rows, salaries: value.parseSalaries(s.salaries), projections: value.parseProjections(s.projections),
      games: got.games, overrides: s.window_overrides,
    });
  } catch (e) {
    console.error(`paydirt slate ${s.id} games: ${e.message}`);
    ann = schedule.annotate(data.rows, got.games, s.window_overrides);
  }
  data.kickoffs = { games: ann.games, unknown: ann.unknown, week, season, source: got.source, fetched_at: got.fetched_at, error: got.error,
    shape: schedule.slateShape(ann.games), files: ann.files || null };
}

// One saved slate, recomputed, plus the newest same-week Fantasy Points file
// saved after this slate's projections were set (Fantasy Points re-publishes
// over the weekend) — so the page can offer a one-tap update. Returns
// { status, error } or { data }.
async function loadSlate(id, opts) {
  const { rows } = await pool.query(
    `SELECT id, name, nfl_week, season, created_at, projections_at, projections, salaries, dk_salaries, dk_source, dk_at,
            actuals, actuals_source, actuals_at, window_overrides FROM dfs_slates WHERE id = $1`, [id]
  );
  if (!rows.length) return { status: 404, error: 'That saved slate no longer exists.' };
  const s = rows[0];
  const options = await getOptions();
  let data;
  try { data = compute(s.projections, s.salaries, s.dk_salaries, { fppgWeight: options.fppg_weight, actuals: s.actuals }); } catch (e) { return { status: 400, error: `That saved slate could not be read: ${e.message}` }; }
  const since = s.projections_at || s.created_at;
  const { rows: newer } = await pool.query(
    `SELECT id, name, nfl_week, file_modified, created_at FROM fp_rankings_files
      WHERE has_projections AND created_at > $1 AND rankings <> $2
        AND ($3::int IS NULL OR nfl_week IS NULL OR nfl_week = $3)
      ORDER BY created_at DESC LIMIT 1`,
    [since, s.projections, s.nfl_week]
  );
  data.slate = { id: s.id, name: s.name, nfl_week: s.nfl_week, season: s.season, created_at: s.created_at, projections_at: since,
    dk_source: s.dk_salaries ? s.dk_source : null, dk_at: s.dk_salaries ? s.dk_at : null,
    actuals_source: s.actuals ? s.actuals_source : null, actuals_at: s.actuals ? s.actuals_at : null,
    season_guess: autoscore.slateSeason(s) };
  data.options = options;
  data.newer_projections = newer[0] || null;
  await attachKickoffs(data, s, opts);
  return { data };
}

router.get('/slates/:id', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    const out = await loadSlate(req.params.id);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`GET /api/paydirt/slates/:id: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not load that slate.' });
  }
});

// Swap a slate's projections for a saved Fantasy Points file, keeping its
// FanDuel salaries. Body: { fp_file_id }.
router.post('/slates/:id/projections', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    const fpId = (req.body || {}).fp_file_id;
    const { rows: fp } = await pool.query('SELECT rankings FROM fp_rankings_files WHERE id = $1', [fpId]);
    if (!fp.length) return res.status(404).json({ ok: false, error: 'That Fantasy Points file no longer exists.' });
    const { rows: sl } = await pool.query('SELECT salaries FROM dfs_slates WHERE id = $1', [req.params.id]);
    if (!sl.length) return res.status(404).json({ ok: false, error: 'That saved slate no longer exists.' });
    let check;
    try { check = compute(fp[0].rankings, sl[0].salaries); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    await pool.query(
      'UPDATE dfs_slates SET projections = $2, nfl_week = COALESCE($3, nfl_week), season = COALESCE($4, season), projections_at = now() WHERE id = $1',
      [req.params.id, fp[0].rankings, check.week, check.season]
    );
    const out = await loadSlate(req.params.id);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`POST /api/paydirt/slates/:id/projections: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not update that slate\'s projections.' });
  }
});

// ---------- kickoff windows (1:00 / late / other) ----------

// Look the week's schedule up again, now — the page's "Re-check kickoff
// times" (after a failed lookup, or when the NFL has moved a game).
router.post('/slates/:id/kickoffs', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    const out = await loadSlate(req.params.id, { refreshKickoffs: true });
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`POST /api/paydirt/slates/:id/kickoffs: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not re-check the kickoff times.' });
  }
});

// The owner's own word on one game's window. Body: { game: "BUF|KC",
// window: "early"|"late"|"other" } — or window null to go back to the schedule.
router.put('/slates/:id/windows', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    const game = String((req.body || {}).game || '');
    const win = (req.body || {}).window;
    if (!schedule.GAME_KEY_RE.test(game)) return res.status(400).json({ ok: false, error: 'That game could not be identified — reopen the slate and try again.' });
    if (win != null && !schedule.WINDOWS.includes(win)) return res.status(400).json({ ok: false, error: 'A game\'s window is 1:00, Late or Other.' });
    const { rows } = win == null
      ? await pool.query('UPDATE dfs_slates SET window_overrides = COALESCE(window_overrides, \'{}\'::jsonb) - $2::text WHERE id = $1 RETURNING id', [req.params.id, game])
      : await pool.query('UPDATE dfs_slates SET window_overrides = COALESCE(window_overrides, \'{}\'::jsonb) || jsonb_build_object($2::text, $3::text) WHERE id = $1 RETURNING id', [req.params.id, game, win]);
    if (!rows.length) return res.status(404).json({ ok: false, error: 'That saved slate no longer exists.' });
    res.json({ ok: true, data: { game, window: win == null ? null : win } });
  } catch (err) {
    console.error(`PUT /api/paydirt/slates/:id/windows: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not save that game\'s window.' });
  }
});

// ---------- DraftKings salaries (FanDuel vs DraftKings) ----------

// DraftKings' open classic NFL slates, main slate first. Public, no login —
// but DraftKings may refuse a cloud server, and the error says so.
router.get('/dk/slates', async (req, res) => {
  try {
    const slates = await dk.fetchSlates();
    res.json({ ok: true, data: slates });
  } catch (err) {
    console.error(`GET /api/paydirt/dk/slates: ${err.message}`);
    res.status(502).json({ ok: false, error: err.message });
  }
});

// Attach DraftKings salaries to a saved slate. Body: { dk_salaries } (DK's
// Export to CSV, as text) or { draft_group_id } (fetched here from DK's
// public feed). Replaces any DK salaries the slate already had.
router.post('/slates/:id/dk', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    const body = req.body || {};
    let text, source;
    if (body.draft_group_id) {
      let got;
      try { got = await dk.fetchSalaries(body.draft_group_id); } catch (e) {
        console.error(`POST /api/paydirt/slates/:id/dk fetch: ${e.message}`);
        return res.status(502).json({ ok: false, error: e.message });
      }
      text = got.csv;
      source = `Fetched from DraftKings (slate ${got.id}${body.label ? ' · ' + String(body.label).slice(0, 120) : ''})`;
    } else {
      text = String(body.dk_salaries || '');
      if (!text.trim()) return res.status(400).json({ ok: false, error: 'Choose DraftKings\' salaries CSV, or pick a slate to fetch.' });
      source = `Uploaded${body.file_name ? ' · ' + String(body.file_name).slice(0, 120) : ''}`;
    }
    const { rows: sl } = await pool.query('SELECT projections, salaries FROM dfs_slates WHERE id = $1', [req.params.id]);
    if (!sl.length) return res.status(404).json({ ok: false, error: 'That saved slate no longer exists.' });
    // Read it before saving, so a wrong file is refused rather than stored.
    try { arb.compare(sl[0].salaries, text, null); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    await pool.query('UPDATE dfs_slates SET dk_salaries = $2, dk_source = $3, dk_at = now() WHERE id = $1', [req.params.id, text, source]);
    const out = await loadSlate(req.params.id);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`POST /api/paydirt/slates/:id/dk: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not save the DraftKings salaries.' });
  }
});

router.delete('/slates/:id/dk', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    await pool.query('UPDATE dfs_slates SET dk_salaries = NULL, dk_source = NULL, dk_at = NULL WHERE id = $1', [req.params.id]);
    const out = await loadSlate(req.params.id);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`DELETE /api/paydirt/slates/:id/dk: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not remove the DraftKings salaries.' });
  }
});

// ---------- results (what the slate actually scored) ----------

// Score a slate now from Sleeper's stats (also re-scores, e.g. after Sleeper's
// mid-week stat corrections). Body: { week?, season? } — needed only when the
// slate's projections file didn't say which week it was.
router.post('/slates/:id/actuals', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    try { await autoscore.scoreSlate(req.params.id, req.body || {}); } catch (e) {
      console.error(`POST /api/paydirt/slates/:id/actuals: ${e.message}`);
      return res.status(e.status || 502).json({ ok: false, error: e.message });
    }
    const out = await loadSlate(req.params.id);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`POST /api/paydirt/slates/:id/actuals: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not score that slate.' });
  }
});

router.delete('/slates/:id/actuals', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    await pool.query('UPDATE dfs_slates SET actuals = NULL, actuals_source = NULL, actuals_at = NULL WHERE id = $1', [req.params.id]);
    const out = await loadSlate(req.params.id);
    if (out.error) return res.status(out.status).json({ ok: false, error: out.error });
    res.json({ ok: true, data: out.data });
  } catch (err) {
    console.error(`DELETE /api/paydirt/slates/:id/actuals: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not clear that slate\'s results.' });
  }
});

// Across every scored slate: how the projection sources did, and the FanDuel
// average blend weight that would have been closest — the feedback loop for
// the fppg_weight dial.
router.get('/accuracy', async (req, res) => {
  try {
    if (!hasDb()) return res.json({ ok: true, data: { slates: [], best: null } });
    const { rows } = await pool.query('SELECT id, name, projections, salaries, actuals FROM dfs_slates WHERE actuals IS NOT NULL ORDER BY created_at DESC LIMIT 60');
    const triples = [];
    const slates = [];
    for (const s of rows) {
      let d;
      try { d = compute(s.projections, s.salaries, null, { fppgWeight: 0, actuals: s.actuals }); } catch (e) { continue; }
      d.rows.forEach((r) => { if (r.actual !== null && r.actual !== undefined) triples.push([r.fp_fpts, r.fppg, r.actual]); });
      slates.push({ id: s.id, name: s.name, scored: d.results.scored, fp_mae: d.results.overall.fp.mae, fppg_mae: d.results.overall.fppg.mae });
    }
    res.json({ ok: true, data: { slates, best: results.bestWeight(triples) } });
  } catch (err) {
    console.error(`GET /api/paydirt/accuracy: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not compute projection accuracy.' });
  }
});

// ---------- options ----------
router.get('/options', async (req, res) => {
  try { res.json({ ok: true, data: await getOptions() }); } catch (err) {
    console.error(`GET /api/paydirt/options: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not load Pay Dirt settings.' });
  }
});
router.put('/options', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saving settings needs a database.' });
    const clean = cleanOptions(Object.assign(await getOptions(), req.body || {}));
    await settings.set('paydirt.options', clean);
    res.json({ ok: true, data: clean });
  } catch (err) {
    console.error(`PUT /api/paydirt/options: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not save Pay Dirt settings.' });
  }
});

// ---------- builder rules ----------
// The Builder's dials (settings 'paydirt.builder'), so the phone and the laptop
// build to the same rules. Cleaned by the same PaydirtBuild.clean the browser
// uses — one definition of what a rule may be. Avoid and Lock are this slate's
// calls and stay in the browser with the slate, never here.
function cleanBuilder(raw) {
  const r = PaydirtBuild.clean(raw);
  r.avoid = []; r.lock = [];
  return r;
}
router.get('/builder', async (req, res) => {
  try { res.json({ ok: true, data: cleanBuilder(await settings.get('paydirt.builder', {})) }); } catch (err) {
    console.error(`GET /api/paydirt/builder: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not load the Builder\'s rules.' });
  }
});
router.put('/builder', async (req, res) => {
  try {
    const clean = cleanBuilder(req.body || {});
    await settings.set('paydirt.builder', clean);
    res.json({ ok: true, data: clean });
  } catch (err) {
    console.error(`PUT /api/paydirt/builder: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not save the Builder\'s rules.' });
  }
});

// ---------- saved lineups ----------
const LINEUP_FIELDS = ['slot', 'name', 'position', 'team', 'opp', 'salary', 'fpts', 'fd_id'];
router.get('/slates/:id/lineups', async (req, res) => {
  try {
    if (!hasDb()) return res.json({ ok: true, data: [] });
    const { rows } = await pool.query('SELECT id, name, players, created_at FROM dfs_lineups WHERE slate_id = $1 ORDER BY created_at DESC', [req.params.id]);
    res.json({ ok: true, data: rows });
  } catch (err) {
    console.error(`GET /api/paydirt/slates/:id/lineups: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not load saved lineups.' });
  }
});
// Body: { name, players: [{ slot, name, position, team, salary, fpts, fd_id }] }
router.post('/slates/:id/lineups', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saving lineups needs a database.' });
    const body = req.body || {};
    const list = Array.isArray(body.players) ? body.players : [];
    if (!list.length) return res.status(400).json({ ok: false, error: 'That lineup has no players in it.' });
    const playersOut = list.slice(0, 12).map((p) => {
      const o = {};
      LINEUP_FIELDS.forEach((k) => { if (p && p[k] !== undefined && p[k] !== null) o[k] = typeof p[k] === 'number' ? p[k] : String(p[k]).slice(0, 80); });
      return o;
    });
    const { rows: sl } = await pool.query('SELECT id FROM dfs_slates WHERE id = $1', [req.params.id]);
    if (!sl.length) return res.status(404).json({ ok: false, error: 'That saved slate no longer exists.' });
    const name = String(body.name || '').trim().slice(0, 120) || `Lineup ${new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
    const { rows } = await pool.query('INSERT INTO dfs_lineups (slate_id, name, players) VALUES ($1, $2, $3) RETURNING id, name, players, created_at',
      [req.params.id, name, JSON.stringify(playersOut)]);
    res.json({ ok: true, data: rows[0] });
  } catch (err) {
    console.error(`POST /api/paydirt/slates/:id/lineups: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not save that lineup.' });
  }
});
router.delete('/lineups/:id', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved lineups need a database.' });
    await pool.query('DELETE FROM dfs_lineups WHERE id = $1', [req.params.id]);
    res.json({ ok: true, data: { id: Number(req.params.id) } });
  } catch (err) {
    console.error(`DELETE /api/paydirt/lineups/:id: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not delete that lineup.' });
  }
});

router.delete('/slates/:id', async (req, res) => {
  try {
    if (!hasDb()) return res.status(400).json({ ok: false, error: 'Saved slates need a database.' });
    await pool.query('DELETE FROM dfs_slates WHERE id = $1', [req.params.id]);
    res.json({ ok: true, data: { id: Number(req.params.id) } });
  } catch (err) {
    console.error(`DELETE /api/paydirt/slates/:id: ${err.message}`);
    res.status(500).json({ ok: false, error: 'Could not delete that slate.' });
  }
});

module.exports = router;
