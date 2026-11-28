-- The legacy (ccusage) sessions the CLI's own reader has replaced, per device and source (R45).
-- `POST /ingest/usage` records the legacy ids of every accepted entry here, and the legacy
-- `POST /ingest` marks a row superseded as it writes it when its id is listed, so a delayed
-- request from an old client can't bring back a session the new reader already counts.
-- Additive only: a new table, filled from rows already superseded.
CREATE TABLE legacy_superseded (
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  source     TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id, source, session_id)
);

INSERT OR IGNORE INTO legacy_superseded (user_id, device_id, source, session_id)
SELECT DISTINCT user_id, device_id, source, session_id FROM sessions WHERE superseded_at IS NOT NULL;
