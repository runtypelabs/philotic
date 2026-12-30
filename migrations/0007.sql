-- Pin the database itself, not just the hostname and current credential.
CREATE TABLE sync_identity (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  serverId TEXT NOT NULL
);
INSERT INTO sync_identity(singleton, serverId) VALUES (1, lower(hex(randomblob(16))));

-- Keep this mapping even if a withdrawal arrives before its corresponding put.
-- Insert it before any docs or feedback writes, so outbox triggers can skip replicas.
CREATE TABLE sync_received (
  docId TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  author TEXT NOT NULL,
  deviceId TEXT NOT NULL,
  sourceDocId TEXT NOT NULL,
  contentHash TEXT,
  withdrawn INTEGER NOT NULL CHECK(withdrawn IN (0,1)),
  CHECK(withdrawn=1 OR contentHash IS NOT NULL)
);

CREATE TRIGGER sync_event_conflict BEFORE INSERT ON sync_received
WHEN EXISTS (
  SELECT 1 FROM sync_received r WHERE r.docId=new.docId AND (
    r.project<>new.project OR r.author<>new.author OR r.deviceId<>new.deviceId
    OR r.sourceDocId<>new.sourceDocId OR r.contentHash<>new.contentHash
  )
)
BEGIN
  SELECT RAISE(ABORT, 'sync event conflict');
END;
