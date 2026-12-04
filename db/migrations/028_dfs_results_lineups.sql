-- Pay Dirt results + saved lineups.
--
-- actuals: what each player on the slate's week actually scored, as FanDuel
-- points computed from Sleeper's weekly stats ([{name, position, team, pts}]).
-- Joined to the slate's rows on read, like everything else on a slate, so a
-- name taught later fixes an old slate's results too. actuals_source says
-- where they came from; actuals_at when. All nullable: an unscored slate is
-- exactly the slate it always was.
ALTER TABLE dfs_slates ADD COLUMN IF NOT EXISTS actuals JSONB;
ALTER TABLE dfs_slates ADD COLUMN IF NOT EXISTS actuals_source TEXT;
ALTER TABLE dfs_slates ADD COLUMN IF NOT EXISTS actuals_at TIMESTAMPTZ;

-- A lineup the owner built on a slate. players is the lineup as it stood when
-- saved ([{slot, name, position, team, salary, fpts, fd_id}]) so it stays
-- readable after the slate's projections are swapped; the page re-links each
-- player to the slate's current rows (for actual points) by name.
CREATE TABLE IF NOT EXISTS dfs_lineups (
  id          SERIAL PRIMARY KEY,
  slate_id    INTEGER NOT NULL REFERENCES dfs_slates(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  players     JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dfs_lineups_slate_idx ON dfs_lineups (slate_id);
