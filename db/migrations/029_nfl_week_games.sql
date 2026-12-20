-- NFL kickoff times, one row per (season, week): which games are played and
-- when ([{away, home, kickoff}] — kickoff an ISO instant). Neither file a Pay
-- Dirt slate is built from says when a game starts, so the week's schedule is
-- looked up once (ESPN's public scoreboard) and kept here; every slate in that
-- week reads the same copy. lib/nfl-schedule.js owns the fetch and the
-- "1:00 / late / other" reading of a kickoff. source says where the games came
-- from; fetched_at when — a week still to be played is re-checked, because the
-- NFL moves games between windows late in the season.
CREATE TABLE IF NOT EXISTS nfl_week_games (
  season      INTEGER NOT NULL,
  week        INTEGER NOT NULL,
  games       JSONB NOT NULL,
  source      TEXT,
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, week)
);

-- The owner's own word on a game's kickoff window, per slate: a map of
-- "AWAY|HOME"-style game key (the two teams, sorted) -> early|late|other. It
-- outranks the looked-up schedule and is the whole answer when the schedule
-- can't be fetched. Nullable: a slate without overrides is exactly the slate
-- it always was.
ALTER TABLE dfs_slates ADD COLUMN IF NOT EXISTS window_overrides JSONB;
