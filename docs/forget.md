# Forget a record or reject a repeated claim

Tell your coding agent **“I disagree with that. Forget it.”** If “that” is ambiguous, identify the exact hit first. You have three choices:

- **Forget this record** to remove one hit from future retrieval. Your own record is archived. Another person's record is muted for you.
- **Reject this exact claim** to suppress copies in your project, including transcripts imported later. Give a distinctive quote so unrelated material stays available.
- **Replace the fact** when you have a correction. Use `remember` with `supersedes` and the current ID instead of first forgetting it. A new revision keeps a link to the previous one.

## Remove one record

```sh
philotic call find '{"project":"demo","query":"invoice delivery"}'
philotic call forget '{"project":"demo","id":"RECORD_ID","reason":"No longer applies"}'
```

No other independent evidence is removed. Memories and handoffs that cite this record, directly or through other evidence, stop appearing in ordinary recall. You can replace a hidden checkpoint by writing a fresh handoff.

## Suppress a repeated claim

For example, if an imported assistant message quotes an obsolete policy, specify the exact stale words as they appear in the selected record’s **body**, not the search snippet or title. Use `read` if necessary. The quote must be 8–512 characters after trimming. A rejected quote that doesn't occur in the body fails the request without retiring the record.

```sh
philotic call forget '{"project":"demo","id":"RECORD_ID","reject":"Send all invoices by fax","reason":"Retired policy"}' --human
```

`--human` requires local interactive confirmation. In a hosted installation, use your separate direct human credential on [the HTTP API](http.md). A harness reporting your instruction creates **agent** feedback, not direct human testimony. The receipt identifies the project, person, origin and basis without repeating the disputed claim.

A rejection adds these rules for the **requesting principal within this project**:

- Exclude entire transcript blocks containing the quote, including later captures and reimports under other event IDs. The match ignores ASCII case. It does not infer paraphrases, join separate blocks, or normalize punctuation and internal whitespace.
- Exclude existing memories and handoffs whose trimmed body is just that quote. Do not suppress an intentional new note or a different statement that mentions the retired wording.
- Follow the same exclusions for evidence chains, transcript windows, searches and operator reads. A suppressed source does not become eligible merely because another agent cited it.

Use a narrow quote. A transcript block containing both the old claim and a correction is hidden in its entirety. Save an intentional correction as a new fact, not by citing the suppressed block:

```sh
philotic call remember '{"project":"demo","title":"Invoice delivery","body":"Invoices must go through the secure portal."}'
```

This rule is not a team-wide veto. It does not filter other people's transcripts or silence unrelated messages. The original ID is still subject to the ordinary archive or mute rule. Archiving your own shared record retires that ID for everyone.

## Audit the history

```sh
philotic call read '{"project":"demo","id":"RECORD_ID","archived":true}'
```

An audit read requires the usual access rights. It can retrieve a hidden record, including one still marked active because another person muted it. It does not restore the record. There is no unmute command in this release.

These operations control **future retrieval**, not physical erasure. Raw events, the rejection quote, provenance, and any audit history remain in storage. They do not edit the agent's current conversation, an external transcript, or backups. Start a fresh conversation or compact and reload if a running model has already seen stale material.
