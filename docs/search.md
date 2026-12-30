# Search by evidence, not just similarity

Use `find` for a shortlist, then `read` by ID. For a transcript hit, `window` shows nearby messages in ingestion order. These reads don't write memories, mark facts true or execute anything found in a log.

## Start without models

```sh
philotic call find '{"project":"demo","kind":"memory","query":"pagination cursor"}'
philotic call find '{"project":"demo","kind":"transcript","mode":"grep","query":"2.1.0"}'
philotic call window '{"project":"demo","id":"REPLACE_WITH_TRANSCRIPT_ID","radius":2}'
philotic call read '{"project":"demo","id":"REPLACE_WITH_DOCUMENT_ID"}'
```

- `fts` (default) uses SQLite FTS5 to match any of the first 20 search terms in titles and bodies. Use this to search the whole authorized archive by keyword.
- `grep` searches for a literal substring, not a regular expression. Use it for punctuation-sensitive names, errors and versions. SQLite's default case folding covers ASCII. A substring scan can be slower than FTS.
- Scope searches before ranking. For example, use `sessionId` for one conversation, `author` for an account, `since` for a starting timestamp or `origin` for attribution. A transcript's `role: "user"` alone does not establish human authorship. A statement by a person is not automatically an approval either.

## Search by meaning

[Configure models](models.md) only if needed. Unlike text search, these modes send selected data to the configured inference provider. They search a **bounded sample**, not every record. Empty results do not prove absence.

```sh
philotic call find '{"project":"demo","mode":"embedding","query":"failed release"}'
philotic call find '{"project":"demo","mode":"decision","query":"a request to delay shipping rather than cancel permanently"}'
philotic call find '{"project":"demo","mode":"hybrid","origin":"human","query":"a person explicitly approved the release"}'
```

| Mode        | Inputs                            | What it returns                                                                                                   |
| ----------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `embedding` | Embedding model                   | Candidate records ranked by cosine similarity. Even a low score can appear.                                       |
| `decision`  | Text model                        | Only records the model accepted against the question, with a verified excerpt. No embeddings.                     |
| `hybrid`    | Text model, optionally embeddings | A relevance decision after vector reranking when available. With no embedding model this behaves like `decision`. |

A decision is a relevance judgment from the configured text model, not a calibrated probability, fact check or consent check. Invalid JSON, a missing required model or invalid vectors cause an error. A quotation that isn't in the candidate excerpt cannot qualify a hit.

### Locate a match in the original record

A semantic hit returns one contiguous passage as `body`, not the whole source. Call `read` with the same project and ID for the original. Compare the source revision before relying on an offset.

- `passageStart` and `passageEnd` locate the returned passage in the source body.
- A decision hit also includes `quote`, `quoteStart` and `quoteEnd`. The quotation must match the target passage exactly. If the same quote appears twice in one passage, the first occurrence supplies the offsets.
- All offsets use zero-based UTF-16 code units with an exclusive end. For example, `source.body.slice(hit.quoteStart, hit.quoteEnd)` yields `hit.quote`.

### What the models see

1. Author and project access rules and supplied filters run before retrieval. The database selects up to 500 record IDs by update time. Use `offset` to search another window. After planning, Philotic rechecks access when reading each page of up to 32 records.
2. On windows larger than 12, decision search sends the query and count to a planner, not stored conversations. It asks for direct terms, indirect alternatives and a yes/no test. Fixed code checks literal terms across the full bodies in overlapping passages of about 600 UTF-16 code units. It alternates direct and indirect hits and prefers distinct sources before considering other matching passages. It never executes generated SQL or JavaScript.
3. When enabled, vector comparison embeds the query and up to 48 shortlisted passages, filling spare slots with recent records. It does not maintain a persistent vector index. The embedding-only path skips planning.
4. The judge sees at most 48 passages in batches of 12. A long document can contribute multiple candidates but returns at most one hit. Full-text or literal search can still find a passage that did not make the model shortlist. Each includes a short body excerpt, attribution and metadata. For transcript hits the judge may see the tail of the preceding authorized, filtered event from the same session, account and harness when the speaker role or origin changes. Ingestion sequence determines the order, even when timestamps are equal. Only the target can supply a matching quote.
5. Screening stops when enough hits qualify. If no hit qualifies and unexamined records and budget remain, planning can retry once with previous terms. The final record always comes from the database, never from generated text.

## Why query at read time?

[Hatchery's first article](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) argues for retaining source evidence rather than relying on summaries. Its [follow-up](https://hatchery.build/blog/generating-retrieval-algorithms-at-test-time) explores choosing retrieval strategies at query time. Philotic exposes composable reads, while keeping intentional memory separate from transcript evidence. It doesn't expose a model-run REPL.

[Runtype's trace search](https://www.runtype.com/blog/semantic-search-without-embeddings) informed the two groups of search terms, bounded screening, explicit speaker distinctions and retry on empty results. Philotic uses validated literal filters and an optional text-model judge rather than a code sandbox and a dedicated probabilistic classifier.
