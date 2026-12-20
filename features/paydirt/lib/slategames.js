// slategames.js — which games a saved slate holds, read from EACH FILE ON ITS
// OWN, not from the joined table.
//
// The table only shows a player who has both a projection (Fantasy Points) and
// a salary (FanDuel). So "which games are on this slate" asked of the table
// alone answers a different question: a game that is in FanDuel's file but has
// no projected player simply vanishes, and the page then blames the wrong file.
// Here the FanDuel file is the slate: every game it lists is a game on the
// slate, whether or not anyone in it made the table. The projections file is
// counted separately, so when the two disagree the page can say which file is
// missing what, in words, instead of leaving the owner to guess.
//
// Pure: takes the parsed files and the week's schedule, touches nothing else.
const schedule = require('../../../lib/nfl-schedule');
const players = require('../../../lib/players');

function teamCounts(list) {
  const out = new Map();
  for (const r of list) {
    const t = players.primaryTeam(r.team) || '';
    if (t) out.set(t, (out.get(t) || 0) + 1);
  }
  return out;
}

// rows:        the joined table (value.build().rows) — each carries fd_idx, the
//              index of its FanDuel row. Stamped in place with game/kickoff/
//              kick/window, exactly as schedule.annotate would.
// salaries:    value.parseSalaries() of the slate's FanDuel file.
// projections: value.parseProjections() of its Fantasy Points file.
// games:       the week's schedule ([{away, home, kickoff}]), [] when unknown.
// overrides:   the owner's per-game windows for this slate.
//
// Returns { games, unknown, files }.
//   games:  every game IN THE FANDUEL FILE — { key, label, kickoff, kick, auto,
//           window, set_by_you, players (in the table), listed (in FanDuel's
//           file), projected (players Fantasy Points projects on its two teams) }
//   files:  { fanduel: {players, teams, games}, projections: {players, teams},
//             table: {players, games},
//             unprojected: [game]   in FanDuel's file, nobody in the table
//             fp_only: { players, teams: [..], games: [{label, kick, window, players}] } }
//           fp_only = teams Fantasy Points projects that FanDuel's file doesn't list.
function describe({ rows, salaries, projections, games, overrides }) {
  // A pasted salary list names no opponent; the projections file may.
  const fd = (salaries || []).map((s) => ({ team: s.team, opp: s.opp }));
  for (const r of rows) {
    const f = fd[r.fd_idx];
    if (!f) continue;
    if (!f.team) f.team = r.team;
    if (!f.opp) f.opp = r.opp;
  }
  const ann = schedule.annotate(fd, games, overrides);
  const byKey = new Map();
  for (const g of ann.games) { g.listed = g.players; g.players = 0; byKey.set(g.key, g); }

  let unknown = 0;
  for (const r of rows) {
    const f = fd[r.fd_idx];
    if (f) {
      // FanDuel's own team/opponent pair is the game: a player Fantasy Points
      // still files under his old team must not invent a game of his own.
      r.game = f.game; r.kickoff = f.kickoff; r.kick = f.kick; r.window = f.window;
    } else {
      schedule.annotate([r], games, overrides);
    }
    if (!r.window) unknown++;
    const g = r.game ? byKey.get(r.game) : null;
    if (g) g.players++;
  }

  const fdTeams = teamCounts(fd);
  const fpTeams = teamCounts(projections || []);
  for (const g of ann.games) {
    g.projected = g.key.split('|').reduce((n, t) => n + (fpTeams.get(t) || 0), 0);
  }

  // Teams the projections cover that FanDuel's file doesn't list at all — the
  // other half of "these two files are not the same set of games".
  const onlyTeams = [...fpTeams.keys()].filter((t) => !fdTeams.has(t)).sort();
  const onlySet = new Set(onlyTeams);
  const onlyRows = (projections || [])
    .filter((p) => onlySet.has(players.primaryTeam(p.team) || ''))
    .map((p) => ({ team: p.team, opp: p.opp }));
  const onlyAnn = schedule.annotate(onlyRows, games, null);

  return {
    games: ann.games,
    unknown,
    files: {
      fanduel: { players: fd.length, teams: fdTeams.size, games: ann.games.length },
      projections: { players: (projections || []).length, teams: fpTeams.size },
      table: { players: rows.length, games: ann.games.filter((g) => g.players > 0).length },
      unprojected: ann.games.filter((g) => g.players === 0)
        .map((g) => ({ key: g.key, label: g.label, kick: g.kick, window: g.window, listed: g.listed, projected: g.projected })),
      fp_only: {
        players: onlyRows.length,
        teams: onlyTeams,
        games: onlyAnn.games.map((g) => ({ label: g.label, kick: g.kick, window: g.window, players: g.players })),
      },
    },
  };
}

module.exports = { describe };
