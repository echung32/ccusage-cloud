-- Hourly usage from the CLI's own reader, mirrored per source file (R8) and tagged with the rev
-- of the upload that wrote each row (R31). Read queries count only rows whose rev equals
-- usage_files.rev for their file.
CREATE TABLE usage_hourly (
  user_id        TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  file_key       TEXT NOT NULL,
  source         TEXT NOT NULL,
  hour           TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  model          TEXT NOT NULL,
  speed          TEXT NOT NULL,
  project_path   TEXT NOT NULL DEFAULT '',
  input          INTEGER NOT NULL,
  cache_read     INTEGER NOT NULL,
  cache_write_5m INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  output         INTEGER NOT NULL,
  reasoning      INTEGER NOT NULL,
  requests       INTEGER NOT NULL,
  rev            INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, file_key, hour, session_id, model, speed, project_path)
);
CREATE INDEX idx_usage_hourly_user_hour ON usage_hourly(user_id, hour);
CREATE INDEX idx_usage_hourly_user_dev_src ON usage_hourly(user_id, device_id, source, hour);
CREATE INDEX idx_usage_hourly_file ON usage_hourly(user_id, device_id, file_key);

-- The latest rev the server holds per file, with that rev's bucket-set hash and segment count.
CREATE TABLE usage_files (
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  file_key   TEXT NOT NULL,
  source     TEXT NOT NULL,
  rev        INTEGER NOT NULL,
  hash       TEXT NOT NULL,
  segs       INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, file_key)
);

-- The segments received per file and rev; a file is complete when its current rev has segs of them.
CREATE TABLE usage_file_segments (
  user_id   TEXT NOT NULL,
  device_id TEXT NOT NULL,
  file_key  TEXT NOT NULL,
  rev       INTEGER NOT NULL,
  seg       INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, file_key, rev, seg)
);

CREATE TABLE price_table (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  json         TEXT NOT NULL,
  fetched_at   INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL
);

ALTER TABLE sessions ADD COLUMN superseded_at INTEGER;
CREATE INDEX idx_sessions_supersede ON sessions(user_id, device_id, source, session_id);
