-- Project folders ("portals") connected under a paired device.
-- Each portal has its own Durable Object keyed by (device_id, portal_id).
CREATE TABLE IF NOT EXISTS portals (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  portal_id TEXT NOT NULL,
  name TEXT NOT NULL,
  workspace_root TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  PRIMARY KEY (device_id, portal_id)
);

CREATE INDEX IF NOT EXISTS portals_device_id_idx ON portals(device_id);
