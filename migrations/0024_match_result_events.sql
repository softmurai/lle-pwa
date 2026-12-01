-- Migration number: 0024
-- Audit trail for results written through /api/acta-sync (final/reset) so a
-- wiped result can be traced back to the match, the producer and the moment.

CREATE TABLE IF NOT EXISTS match_result_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL REFERENCES matches(id),
  mode TEXT NOT NULL,
  status_before TEXT,
  status_after TEXT,
  home_score_before INTEGER,
  away_score_before INTEGER,
  home_score_after INTEGER,
  away_score_after INTEGER,
  acta_game_id TEXT,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_match_result_events_match
  ON match_result_events (match_id, created_at);
