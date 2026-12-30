CREATE INDEX IF NOT EXISTS docs_by_project_updated ON docs(project, updatedAt DESC, seq DESC);
