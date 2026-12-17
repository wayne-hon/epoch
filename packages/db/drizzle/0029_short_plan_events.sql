CREATE TABLE short_plan_events (
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  phase TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (session_id, date, phase)
);
