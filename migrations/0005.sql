-- Old feedback cannot establish who made the decision.
ALTER TABLE feedback ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE feedback ADD COLUMN basis TEXT NOT NULL DEFAULT 'unverified';
ALTER TABLE feedback ADD COLUMN rejectedBy TEXT;

-- Each rejection is scoped to the principal who made it, even for shared facts.
-- A human rejection and an agent rejection remain distinct audit records.
CREATE TABLE rejections (
  project TEXT NOT NULL,
  author TEXT NOT NULL,
  docId TEXT NOT NULL,
  quote TEXT NOT NULL,
  origin TEXT NOT NULL,
  basis TEXT NOT NULL,
  reason TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  PRIMARY KEY (project, author, docId, quote, origin)
);

-- Materialize feedback once. Reads and recursive evidence checks then use the
-- same indexed feedback lookup as a direct mute, even after a new import.
CREATE TRIGGER rejection_existing_echoes AFTER INSERT ON rejections BEGIN
  INSERT INTO feedback(project,docId,author,createdAt,origin,basis,rejectedBy)
  SELECT new.project,d.id,new.author,new.createdAt,new.origin,new.basis,new.docId
  FROM docs d
  WHERE d.project=new.project AND d.id<>new.docId AND (
    (d.kind='transcript' AND d.author=new.author AND instr(lower(d.body),lower(new.quote))>0)
    OR (d.kind IN ('memory','handoff') AND (d.author=new.author OR d.visibility='shared')
        AND trim(d.body)=new.quote COLLATE NOCASE)
  )
  ON CONFLICT(project,docId,author) DO NOTHING;
END;

-- Future explicit notes are deliberate decisions. Imported text is not.
CREATE TRIGGER rejection_import_echo AFTER INSERT ON docs WHEN new.kind='transcript' BEGIN
  INSERT INTO feedback(project,docId,author,createdAt,origin,basis,rejectedBy)
  SELECT new.project,new.id,new.author,new.updatedAt,r.origin,r.basis,r.docId
  FROM rejections r
  WHERE r.project=new.project AND r.author=new.author AND instr(lower(new.body),lower(r.quote))>0
  LIMIT 1
  ON CONFLICT(project,docId,author) DO NOTHING;
END;
