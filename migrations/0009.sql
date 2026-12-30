-- Opt-in to a manual upload never grants background delivery.
ALTER TABLE sync_routes ADD COLUMN mode TEXT NOT NULL DEFAULT 'manual' CHECK(mode IN ('manual','auto'));
ALTER TABLE sync_routes ADD COLUMN enrollment TEXT NOT NULL DEFAULT '';
ALTER TABLE sync_routes ADD COLUMN backfill INTEGER NOT NULL DEFAULT 0 CHECK(backfill IN (0,1));
UPDATE sync_routes SET enrollment=lower(hex(randomblob(16)));

-- Check pending uploads at write time, not just during the CLI preview.
CREATE TRIGGER sync_manual_guard BEFORE UPDATE OF mode ON sync_routes
WHEN old.mode='manual' AND new.mode='auto' AND new.backfill=0
 AND EXISTS (SELECT 1 FROM sync_outbox WHERE project=old.project AND phase IN ('queued','attempted'))
BEGIN
  SELECT RAISE(ABORT,'manual sync backlog');
END;

CREATE TABLE sync_worker (
  project TEXT PRIMARY KEY NOT NULL,
  enrollment TEXT NOT NULL,
  owner TEXT,
  expiresAt INTEGER NOT NULL,
  lastSuccessAt TEXT,
  lastError TEXT CHECK(lastError IN ('network','credentials','identity','conflict','payload','storage','unknown')),
  nextRetryAt TEXT
);

-- Enabling or disabling invalidates any old worker, even at the same destination.
CREATE TRIGGER sync_invalidate_worker AFTER UPDATE OF enrollment ON sync_routes
WHEN old.enrollment<>new.enrollment
BEGIN
  DELETE FROM sync_worker WHERE project=old.project;
END;
