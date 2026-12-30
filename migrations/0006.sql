CREATE INDEX docs_transcript_window ON docs(project, author, sessionId, harness, seq)
  WHERE kind = 'transcript';
