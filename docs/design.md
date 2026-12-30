# How Philotic decides what to show

## Start with the evidence

Hatchery's [first essay](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) makes the case for retaining events and doing the expensive interpretation when a question arrives. The [follow-up](https://hatchery.build/blog/generating-retrieval-algorithms-at-test-time) explores agents that construct new retrieval strategies while working. The [Runtype trace-search example](https://www.runtype.com/blog/semantic-search-without-embeddings) separates candidate generation from judging individual examples.

Philotic borrows the retrieval strategy, not the benchmark claims. There is no executable SQL or JavaScript from the model. An agent chooses several labeled `investigate` probes, contrasts results, reads neighborhoods, then narrows or changes the query. The Effect runtime validates operations, supplies an authenticated workspace and runs up to four probes in parallel. Up to eight probes each return at most eight excerpts. A caller can save a useful recipe as an intentional note. Philotic never runs retrieved instructions automatically.

| Layer        | Records                                                                                      | Typical access                           |
| ------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Current view | Explicit facts, current checkpoint, session directory, board state and inbox                 | `join`, `sessions`, `inbox`, `find`      |
| Pointers     | Scoped FTS5, literal matches, optional vector shortlist and query-time relevance decisions   | `find`, `investigate`                    |
| Evidence     | Verbose imported transcript blocks, individual questions, replies, posts, old fact revisions | `read`, `window`, explicit archive reads |

The file importer preserves supported visible content after filtering and masking. Direct transcript tools store the supplied body without that filtering. It is not a byte-for-byte backup. Keep the source logs. A private import does not create a live session or imply the person endorses anything in it.

## Provenance is more than an author string

- **author** identifies a principal from the server's credential map. The local default is `local`. Shared credentials mean shared access. A project name scopes records; it is not an authorization boundary.
- **sessionId**, **harness**, **role**, **sourceId**, and timestamps identify the conversation, source role and imported block when available. The session ID returned by `join` is independent of transport and historical transcript IDs.
- **origin** separates human, agent, operator, tool and unknown content. An imported user-role message is unknown. A parent agent, automation or paste may have supplied it.
- **basis** distinguishes `direct_human`, `human_cited`, `agent_reasoning` and `unverified`. A human citation records a link, not approval. `agent_reasoning` means no direct human evidence was supplied. It cannot prove that no human influenced the agent.
- **evidence** holds references validated at write time. Shared posts and cross-person messages cannot attach private references. Text pasted into a shared field is still shared. No policy can prevent an authorized client from copying sensitive information.
- **topic**, **revision**, **parentId**, **state**, and **visibility** track revision and delivery state separately from authorship.

An interactive local confirmation or a dedicated `human:alice` credential for direct HTTP calls is an assertion, not cryptographic proof a human was present. Keep human credentials out of agent configurations. Normal MCP callers cannot set `origin`, `author` or `basis` themselves. An operator-routed question stays operator-originated.

## Corrections win over old evidence

A memory correction names the prior record. A database trigger checks ownership, project, kind, revision and current state in the same operation as insertion. The old row stays readable by authorized users with `read({id,archived:true})`. The normal view excludes archived, superseded and personally muted items. An owner's retraction affects everyone. A reader's disagreement affects only that principal.

Derived memories and handoffs that explicitly cite a withdrawn source are excluded transitively. A new checkpoint can replace a suppressed one. Unlinked duplicates, pasted summaries and separately imported transcripts are independent evidence. Forget their specific IDs as needed. Reimporting an unchanged transcript with the same identity does not reactivate a suppressed block. This is logical retirement, not secure deletion. It does not edit prior model inputs, host transcripts, backups or another agent's notes.

## Coordination and delivery

`post` creates a shared thread or attaches a reply to a thread. Find replies with `find({parentId})`. Claiming a thread tests the current lease atomically. Renewal, release and finish require the current session and lease revision. A lease is advisory, not a lock on a Git checkout.

`ask` commits the question and an outbox entry before notifying a mailbox. `reply` transitions the original question and inserts the answer atomically. Retry the same question with its original `idempotencyKey`. Use `inbox({sessionId,ack:replyId})` to dismiss a handled reply. Always drain pending mail on initial registration and reconnect. Notifications are pointers, not permissions or instructions. A process restart can lose a wake hint, not the SQL record.

No application can guarantee that an external harness will start a model turn. Session freshness is based on the most recent `join`. Refresh with the returned ID and current task while active. The operator's 30-minute cutoff is a heuristic, not proof of presence. Only reuse a session ID from the same logical conversation. People sharing a principal share access to private records and mailboxes.

## Scope and limits

Use one authority. There is no offline multi-master merge, background ingestion of the entire machine, arbitrary command execution, hosted webhook receiver, or mandatory AI. Local, container and Cloudflare share record semantics. A switch from one backend to another does not move data automatically. Size the D1 database before large imports. FTS indexes also consume storage. Partition large histories across separate installations if required.
