CREATE TABLE docs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  sessionId TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'unknown',
  basis TEXT NOT NULL DEFAULT 'unverified',
  author TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active',
  parentId TEXT NOT NULL DEFAULT '',
  recipient TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'private',
  topic TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence) AND json_type(evidence) = 'array'),
  revision INTEGER NOT NULL DEFAULT 1,
  sourceId TEXT NOT NULL DEFAULT '',
  assignee TEXT NOT NULL DEFAULT '',
  leaseUntil TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX docs_active_topic ON docs(project, author, kind, topic)
  WHERE kind IN ('memory', 'handoff') AND state = 'active' AND topic <> '';
CREATE INDEX docs_by_kind ON docs(project, kind, updatedAt);
CREATE INDEX docs_by_session ON docs(project, sessionId, seq);
CREATE INDEX docs_by_recipient ON docs(project, recipient, seq);
CREATE INDEX docs_by_parent ON docs(project, parentId, seq);

CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='seq');

CREATE TRIGGER docs_insert AFTER INSERT ON docs BEGIN
  INSERT INTO docs_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
END;

CREATE TRIGGER docs_delete AFTER DELETE ON docs BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, title, body) VALUES ('delete', old.seq, old.title, old.body);
END;

CREATE TRIGGER docs_update AFTER UPDATE OF title, body ON docs
WHEN old.title <> new.title OR old.body <> new.body BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, title, body) VALUES ('delete', old.seq, old.title, old.body);
  INSERT INTO docs_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
END;

CREATE TABLE feedback (
  project TEXT NOT NULL,
  docId TEXT NOT NULL,
  author TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL,
  PRIMARY KEY(project, docId, author)
);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  recipient TEXT NOT NULL,
  docId TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE INDEX events_inbox ON events(project, recipient, seq);

CREATE TRIGGER inbox_event AFTER INSERT ON docs
WHEN new.kind IN ('message', 'reply') BEGIN
  INSERT INTO events(project, recipient, docId, createdAt)
  VALUES (new.project, new.recipient, new.id, new.createdAt);
END;

-- The predecessor must still be current at commit, not just at initial lookup.
CREATE TRIGGER replace_record BEFORE INSERT ON docs
WHEN new.kind IN ('memory','handoff') AND new.parentId<>''
BEGIN
  UPDATE docs SET state='superseded',updatedAt=new.updatedAt
   WHERE id=new.parentId AND state='active' AND project=new.project
   AND author=new.author AND kind=new.kind AND revision+1=new.revision;
  SELECT RAISE(ABORT,'stale predecessor') WHERE changes()<>1;
END;

CREATE TRIGGER answer_message BEFORE INSERT ON docs
WHEN new.kind='reply' AND new.parentId<>''
BEGIN
  UPDATE docs SET state='answered',updatedAt=new.updatedAt
   WHERE id=new.parentId AND state='pending' AND project=new.project
   AND kind='message' AND recipient=new.sessionId AND sessionId=new.recipient;
  SELECT RAISE(ABORT,'stale question') WHERE changes()<>1;
END;
