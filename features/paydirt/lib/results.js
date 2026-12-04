// Pay Dirt results — what the slate actually scored, and how good the advice was.
//
// After the games, Sleeper's free weekly stats (the same API family Edge Rush
// and players_master already read from Railway) are turned into FanDuel points
// and stored on the slate. On read they are joined to the slate's rows with the
// same strict resolver as every other Pay Dirt join (underdog-ids; defenses on
// team), so each row gets an `actual` and the page can say:
//   - how far off the projection ran, overall and per position (MAE, bias),
//     for Fantasy Points alone, FanDuel's season average alone, and the blend;
//   - whether the value columns found value (actual points per $1K of the top
//     picks by Pts/$1K and by points above price, against the slate's average);
//   - which FPPG blend weight would have been best across every scored slate,
//     so the projection dial is tuned by results, not by guess.
//
// A player with no stat line didn't play (inactive, late scratch). He scored 0
// on FanDuel, but counting him would grade the projection on injury news, so he
// is reported as "didn't play" and left out of the accuracy numbers.
const underdogIds = require('../../combine/lib/underdog-ids');
const players = require('../../../lib/players');
const value = require('./value');

// FanDuel NFL scoring (half-PPR; no yardage bonuses).
const FD_OFFENSE = {
  pass_yd: 0.04, pass_td: 4, pass_int: -1, pass_2pt: 2,
  rush_yd: 0.1, rush_td: 6, rush_2pt: 2,
  rec: 0.5, rec_yd: 0.1, rec_td: 6, rec_2pt: 2,
  fum_lost: -2, fum_rec_td: 6,
  kr_td: 6, pr_td: 6,
};
// Defense: sacks, takeaways, scores, then a points-allowed tier.
const FD_DEFENSE = { sack: 1, int: 2, fum_rec: 2, safe: 2, blk_kick: 2, def_2pt: 2 };
function pointsAllowedTier(pa) {
  if (pa === 0) return 10;
  if (pa <= 6) return 7;
  if (pa <= 13) return 4;
  if (pa <= 20) return 1;
  if (pa <= 27) return 0;
  if (pa <= 34) return -1;
  return -4;
}

function n(v) { const x = Number(v); return Number.isFinite(x) ? x : 0; }
function round2(x) { return Math.round(x * 100) / 100; }

// One stat line -> FanDuel points, or null when the line carries nothing that
// scores (so "no recognised stats" is never mistaken for a zero).
function fdPoints(stats, position) {
  if (!stats || typeof stats !== 'object') return null;
  if (position === 'DST') {
    if (stats.pts_allow === undefined && stats.sack === undefined && stats.int === undefined) return null;
    let pts = 0;
    for (const [k, w] of Object.entries(FD_DEFENSE)) pts += n(stats[k]) * w;
    // Sleeper may publish return scores as one figure or split by kind; never both.
    const stTd = stats.def_st_td !== undefined ? n(stats.def_st_td) : n(stats.def_kr_td) + n(stats.def_pr_td);
    pts += (n(stats.def_td) + stTd) * 6;
    if (stats.pts_allow !== undefined) pts += pointsAllowedTier(n(stats.pts_allow));
    return round2(pts);
  }
  let any = false;
  let pts = 0;
  for (const [k, w] of Object.entries(FD_OFFENSE)) {
    if (stats[k] !== undefined) { any = true; pts += n(stats[k]) * w; }
  }
  if (any) return round2(pts);
  // Nothing scoring-shaped, but Sleeper's own half-PPR total is there: same
  // scoring for these positions, so it stands in.
  if (stats.pts_half_ppr !== undefined) return round2(n(stats.pts_half_ppr));
  return null;
}

const POSITIONS = new Set(['QB', 'RB', 'WR', 'TE', 'DST']);

// Sleeper weekly stats -> [{ sleeper_id, name, position, team, pts }].
// Accepts both shapes Sleeper serves: an array of { player_id, stats, player,
// team } (the api.sleeper.app/stats/nfl/<season>/<week> form, like the
// projections Edge Rush reads), or an object keyed by player id whose values
// are the stats themselves (the older /v1/stats form). A row without a name is
// kept with its sleeper_id so the caller can name it from players_master.
// Throws when nothing in the response looks like a stat line, because "the API
// changed" must not read as "nobody scored".
function parseSleeperStats(json) {
  let items;
  if (Array.isArray(json)) items = json;
  else if (json && typeof json === 'object') {
    items = Object.entries(json).map(([id, v]) => (v && v.stats ? Object.assign({ player_id: id }, v) : { player_id: id, stats: v }));
  } else throw new Error('Sleeper\'s stats response had an unexpected shape.');
  const out = [];
  let lines = 0;
  for (const item of items) {
    if (!item || !item.stats || typeof item.stats !== 'object') continue;
    lines++;
    const p = item.player || {};
    const id = String(item.player_id || '');
    let position = String(p.position || '').toUpperCase();
    // Defenses are keyed by team abbreviation ("BAL", sometimes "TEAM_BAL").
    const teamId = players.primaryTeam(id.replace(/^TEAM_/, ''));
    if (position === 'DEF' || (!position && teamId && /^[A-Z_]+$/.test(id))) position = 'DST';
    if (position && !POSITIONS.has(position)) continue;
    const team = String(item.team || p.team || (position === 'DST' ? teamId : '') || '').toUpperCase();
    const pts = fdPoints(item.stats, position || 'QB');
    if (pts === null) continue;
    const name = position === 'DST'
      ? (players.teamDefenseName(players.primaryTeam(team) || team) || team)
      : [p.first_name, p.last_name].filter(Boolean).join(' ');
    out.push({ sleeper_id: id, name, position, team: players.primaryTeam(team) || team, pts, stats: item.stats });
  }
  if (!lines) throw new Error('Sleeper\'s stats response carried no stat lines (their API may have changed, or the week has not been played).');
  return out;
}

// Keep what scoring and joining need, not Sleeper's whole stat sheet.
function compact(list) {
  return list.filter((a) => a.name && a.position).map((a) => ({ name: a.name, position: a.position, team: a.team, pts: a.pts }));
}

function mae(pairs) { return pairs.length ? round2(pairs.reduce((s, [p, a]) => s + Math.abs(p - a), 0) / pairs.length) : null; }
function bias(pairs) { return pairs.length ? round2(pairs.reduce((s, [p, a]) => s + (p - a), 0) / pairs.length) : null; }

// Mutates rows (adds `actual`, `actual_value`, or `dnp`) and returns the report.
function score(rows, actuals) {
  const list = Array.isArray(actuals) ? actuals : [];
  const index = underdogIds.buildIndex(list);
  const dst = new Map();
  list.forEach((a, i) => { if (a.position === 'DST') { const t = value.defenseTeam(a); if (t && !dst.has(t)) dst.set(t, i); } });
  const taken = new Set();
  const dnp = [];
  for (const r of rows) {
    let idx = null;
    if (r.position === 'DST') {
      const t = value.defenseTeam(r);
      if (t && dst.has(t)) idx = dst.get(t);
    } else {
      const hit = underdogIds.resolveRow(index, list, r);
      if (hit && list[hit.idx].position !== 'DST') idx = hit.idx;
    }
    if (idx === null || taken.has(idx)) { r.actual = null; r.dnp = true; dnp.push({ name: r.name, position: r.position, team: r.team, salary: r.salary }); continue; }
    taken.add(idx);
    r.actual = list[idx].pts;
    r.dnp = false;
    r.actual_value = value.perK(r.actual, r.salary);
  }
  const played = rows.filter((r) => r.actual !== null && r.actual !== undefined);
  const sources = {
    used: (r) => r.fpts,
    fp: (r) => (r.fp_fpts !== undefined ? r.fp_fpts : r.fpts),
    fppg: (r) => (r.fppg !== null && r.fppg !== undefined ? r.fppg : null),
  };
  function accuracy(list) {
    const out = {};
    for (const [k, get] of Object.entries(sources)) {
      const pairs = list.map((r) => [get(r), r.actual]).filter(([p]) => p !== null && p !== undefined);
      out[k] = { mae: mae(pairs), bias: bias(pairs), n: pairs.length };
    }
    return out;
  }
  const byPosition = {};
  for (const pos of ['QB', 'RB', 'WR', 'TE', 'DST']) {
    const list = played.filter((r) => r.position === pos);
    if (list.length) byPosition[pos] = accuracy(list);
  }
  // Did the value columns find value? Average actual points per $1K of each
  // column's top 10, over players who played, against the whole slate's.
  function topBy(key, k) {
    const ranked = played.filter((r) => r[key] !== null && r[key] !== undefined && r.injury !== 'O' && r.injury !== 'IR')
      .sort((a, b) => b[key] - a[key]).slice(0, k);
    if (!ranked.length) return null;
    const sal = ranked.reduce((s, r) => s + r.salary, 0);
    const act = ranked.reduce((s, r) => s + r.actual, 0);
    return { n: ranked.length, actual_per_k: round2(act / (sal / 1000)), names: ranked.map((r) => r.name) };
  }
  const allSal = played.reduce((s, r) => s + r.salary, 0);
  const allAct = played.reduce((s, r) => s + r.actual, 0);
  return {
    scored: played.length,
    dnp,
    overall: accuracy(played),
    by_position: byPosition,
    picks: {
      slate_actual_per_k: allSal ? round2(allAct / (allSal / 1000)) : null,
      by_value: topBy('value', 10),
      by_over: topBy('over', 10),
    },
  };
}

// The FPPG blend weight with the lowest mean absolute error over every scored
// player in `triples` ([fp, fppg, actual]), in steps of 5%. Players without an
// FPPG count at Fantasy Points' number whatever the weight, exactly as the
// blend treats them, so they don't move the answer. Returns { weight, mae,
// fp_mae, n } or null when there's nothing to learn from.
function bestWeight(triples) {
  const usable = triples.filter((t) => t && Number.isFinite(t[0]) && Number.isFinite(t[2]));
  if (!usable.length) return null;
  let best = null;
  for (let i = 0; i <= 20; i++) {
    const w = i / 20;
    const pairs = usable.map(([fp, fppg, a]) => [value.blend(fp, fppg, w), a]);
    const m = mae(pairs);
    if (!best || m < best.mae - 1e-9) best = { weight: w, mae: m };
  }
  best.fp_mae = mae(usable.map(([fp, , a]) => [fp, a]));
  best.n = usable.length;
  return best;
}

module.exports = { fdPoints, pointsAllowedTier, parseSleeperStats, compact, score, bestWeight, FD_OFFENSE, FD_DEFENSE };
