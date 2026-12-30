-- Reject conflicting replays inside the transaction, even across concurrent importers.
CREATE TRIGGER transcript_source_guard BEFORE INSERT ON docs
WHEN new.kind='transcript' AND EXISTS (
  SELECT 1 FROM docs d WHERE d.id=new.id
   AND (d.kind<>new.kind OR d.role<>new.role OR d.body<>new.body)
)
BEGIN
  SELECT RAISE(ABORT, 'transcript source conflict');
END;

-- Older imports left the origin of agent tool calls unknown. Never attest replayed input.
UPDATE docs SET origin='agent'
 WHERE kind='transcript' AND role='tool_call' AND origin='unknown' AND basis='unverified';
