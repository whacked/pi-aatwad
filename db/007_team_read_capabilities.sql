-- Local bb's detailed team browser uses a separately authenticated, read-only, per-team
-- capability. Never put these secrets in agent auth_tokens or the idempotency response cache.
CREATE TABLE team_read_capabilities (
  token_hash TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  incoming_link_id TEXT REFERENCES reporting_edges(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX team_read_capabilities_run ON team_read_capabilities(run_id, expires_at);
