-- Private checkpoints, not searchable corpus documents. Never persist model prompts or evidence excerpts here.
CREATE TABLE operator_investigations (
  project TEXT NOT NULL,
  author TEXT NOT NULL,
  sessionId TEXT NOT NULL,
  operationId TEXT NOT NULL,
  questionHash TEXT NOT NULL,
  recipient TEXT NOT NULL,
  messageId TEXT NOT NULL,
  checkpoint TEXT CHECK(checkpoint IS NULL OR json_valid(checkpoint)),
  phase TEXT NOT NULL CHECK(phase IN ('waiting','answered','insufficient','withdrawn')),
  answer TEXT,
  citations TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(citations)),
  sources TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(sources)),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  PRIMARY KEY(project, author, sessionId, operationId)
);

CREATE INDEX operator_retry ON operator_investigations(project,author,sessionId,recipient,questionHash,createdAt DESC);
