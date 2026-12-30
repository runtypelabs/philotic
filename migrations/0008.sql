-- Only the CLI's local principal can be a source. Credentials never belong here.
CREATE TABLE sync_routes (
  project TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL CHECK(version=1),
  url TEXT NOT NULL,
  serverId TEXT NOT NULL,
  principal TEXT NOT NULL,
  deviceId TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  state TEXT NOT NULL CHECK(state IN ('enabled','paused','disabled')),
  generation TEXT NOT NULL DEFAULT (lower(hex(randomblob(16))))
);

-- One reference per exposed or queued transcript. Never duplicate the body,
-- append a retry log or serialize rejection text into a withdrawal.
CREATE TABLE sync_outbox (
  seq INTEGER PRIMARY KEY,
  docId TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN
    ('queued','attempted','acknowledged','uncertain','withdraw','withdrawn')),
  queuedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX sync_counts ON sync_outbox(project,phase,queuedAt);
CREATE INDEX sync_ready ON sync_outbox(project,(phase='withdraw') DESC,seq)
  WHERE phase IN ('queued','attempted','withdraw');

CREATE VIEW sync_exportable AS
  SELECT d.* FROM docs d
  WHERE d.kind='transcript' AND d.author='local'
    AND d.visibility='private' AND d.state='active'
    AND d.role IN ('user','assistant','tool_call','tool_result','tool')
    AND NOT EXISTS (SELECT 1 FROM sync_received r WHERE r.docId=d.id)
    AND NOT EXISTS (SELECT 1 FROM feedback f
      WHERE f.project=d.project AND f.docId=d.id AND f.author=d.author);

-- Once a remote could hold a copy, pin it permanently for future withdrawals.
CREATE TRIGGER sync_pin_destination BEFORE UPDATE ON sync_routes
WHEN (old.url<>new.url OR old.serverId<>new.serverId OR old.principal<>new.principal
   OR old.deviceId<>new.deviceId OR old.version<>new.version)
 AND (old.state<>'disabled' OR EXISTS (
   SELECT 1 FROM sync_outbox WHERE project=old.project AND phase<>'queued'))
BEGIN
  SELECT RAISE(ABORT,'sync destination locked');
END;

CREATE TRIGGER sync_disable AFTER UPDATE OF state ON sync_routes
WHEN new.state='disabled'
BEGIN
  DELETE FROM sync_outbox WHERE project=new.project AND phase='queued';
  UPDATE sync_outbox SET phase='uncertain' WHERE project=new.project AND phase='attempted';
END;

CREATE TRIGGER sync_capture AFTER INSERT ON docs
WHEN new.kind='transcript' AND new.author='local'
  AND EXISTS (SELECT 1 FROM sync_routes WHERE project=new.project AND state<>'disabled')
BEGIN
  INSERT INTO sync_outbox(seq,docId,project,phase)
  SELECT seq,id,project,'queued' FROM sync_exportable WHERE id=new.id
  ON CONFLICT(docId) DO NOTHING;
END;

-- Queueing and rejecting a transcript may happen in either trigger order.
-- Untouched bodies need no tombstone; a lost receipt still needs one.
CREATE TRIGGER sync_feedback AFTER INSERT ON feedback
WHEN new.author='local' AND NOT EXISTS (SELECT 1 FROM sync_received WHERE docId=new.docId)
BEGIN
  DELETE FROM sync_outbox WHERE project=new.project AND docId=new.docId AND phase='queued';
  UPDATE sync_outbox SET phase='withdraw',queuedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE project=new.project AND docId=new.docId AND phase IN ('attempted','acknowledged','uncertain');
END;

CREATE TRIGGER sync_archive AFTER UPDATE OF state ON docs
WHEN new.kind='transcript' AND new.author='local' AND new.state<>'active'
  AND NOT EXISTS (SELECT 1 FROM sync_received WHERE docId=new.id)
BEGIN
  DELETE FROM sync_outbox WHERE docId=new.id AND phase='queued';
  UPDATE sync_outbox SET phase='withdraw',queuedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE docId=new.id AND phase IN ('attempted','acknowledged','uncertain');
END;

CREATE TRIGGER sync_delete AFTER DELETE ON docs
WHEN old.kind='transcript' AND old.author='local'
  AND NOT EXISTS (SELECT 1 FROM sync_received WHERE docId=old.id)
BEGIN
  DELETE FROM sync_outbox WHERE docId=old.id AND phase='queued';
  UPDATE sync_outbox SET phase='withdraw',queuedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE docId=old.id AND phase IN ('attempted','acknowledged','uncertain');
END;
