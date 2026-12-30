# Ask the operator

Use `operator` when you need a short answer across sessions rather than a list of literal matches. It reads the caller's visible records in one project. It doesn't run shell commands or open a session's files.

**Before you ask:** the configured model can receive your question and excerpts of private records, even when `allowContact` is false. That switch controls messaging other sessions, not model inference. The default Alchemy deployment uses Workers AI. For model-free retrieval use `find` in FTS or grep mode.

For example, from an installed CLI with a [local text model or hosted server](models.md):

```sh
philotic call operator '{"project":"demo","question":"Who is working on pagination?"}'
```

A response with `routing.status: "answered"` includes `answer` and `sources`. Each source has an ID, snippet, timestamp and attribution. Verify important answers with `read` or, for a transcript hit, `window`. The operator verifies that cited IDs were retrieved, not that the model's interpretation is true. An agent saying the developer approved a choice is not a direct human statement.

Without a text model, the same call returns excerpts, `answer: null` and `routing.status: "disabled"`. It never contacts another session or falls back to an external model.

## Ask a session only when necessary

A new request is read-only by default. The model can propose one follow-up destination if the evidence is insufficient. A proposal is not a message. To choose a destination yourself, inspect the proposal and call `ask` directly.

To authorize one automatic follow-up instead, supply your own registered session ID and set `allowContact` on **that request**. Give the investigation a fresh `operationId` so retries can find it even if you lose the response:

```sh
philotic call operator '{"project":"demo","sessionId":"REPLACE_WITH_YOUR_SESSION_ID","operationId":"cursor-format-01","allowContact":true,"question":"Why did pagination switch to opaque cursors?"}'
```

This authorizes sending the **original question** to a matching session, potentially another person's. Only opt in if it's safe to share that text. The operator doesn't send retrieved excerpts or its own generated instructions. Session metadata and transcripts can be misleading. If the recipient matters, do not opt in.

| Routing status | What happened                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `disabled`     | Only search ran. No text model was configured.                                                                                      |
| `answered`     | The model cited available sources. No message was sent.                                                                             |
| `insufficient` | The model could not support an answer or did not return a valid decision.                                                           |
| `proposed`     | A candidate appears in `routing.to`. Nothing was sent.                                                                              |
| `blocked`      | The candidate failed validation or the match was ambiguous. Nothing was sent.                                                       |
| `withdrawn`    | A source changed, was rejected, or is no longer available. No previous answer is returned. Start a new investigation.               |
| `queued`       | The question was accepted by the mailbox. Read the caller's `inbox` for a reply. This doesn't guarantee a running host received it. |

Only active sessions seen within 30 minutes are eligible. Philotic tolerates clocks up to one minute ahead. It excludes the caller and requires a unique top keyword match across all observed active sessions, not just the eight shown to the model. If a directory query hits its 50-session limit, the operator refuses automatic routing. Narrow the question or use `ask` with an explicit address.

## Resume after a reply

When the status is `queued`, the operator returns immediately. It parks a [Pi Durable](https://pi.dev/durable) task in SQLite or D1. No connection stays open. Watch `inbox.changed` if your harness supports it, or check your inbox later. After a reply, call `operator` again with the **same principal, project, session ID, operation ID and question**. You don't need to authorize another contact.

```sh
philotic call operator '{"project":"demo","sessionId":"REPLACE_WITH_YOUR_SESSION_ID","operationId":"cursor-format-01","question":"Why did pagination switch to opaque cursors?"}'
```

- **Still waiting:** you get the same receipt without another generation or message.
- **Reply available:** the operator verifies that you can still read the original exchange, restores the parked task and signals it with the reply. It searches the current corpus and synthesizes an answer that must cite the reply. It never starts another outbound call on this path. A reply alone does not start a background model.
- **Already finished:** the operator checks source access before replaying the committed result. Reading the reply or refreshing an unchanged session does not invalidate it. Withdrawing a source blocks replay.

Use a different `operationId` for a new investigation, even if your question is unchanged. If you omit it, a queued response includes an automatically generated ID. Keep that ID for resumption. Automatic retries reuse the same pending message for up to five minutes when the principal, project, caller, question and selected destination match. A new destination, elapsed window or answered message allows an independent call. A supplied operation ID pins the selected recipient once routing starts.

## Limits and data handling

The first pass searches the session directory, memory, handoffs, transcripts, board threads, posts and your visible questions and replies. It also checks replies linked to matched questions, even if the reply doesn't repeat the keywords. Pi can make one additional keyword lookup. Each pass considers up to eight matching sessions and four results from each other category plus linked replies. Only bounded excerpts reach the model. No match does not prove the history is empty.

A waiting checkpoint records routing metadata and a Pi task journal without evidence excerpts. The original question and its reply live in the ordinary mailbox. A settled investigation records the answer, source references and validation metadata. On resume, if a required source has been withdrawn, the operator discards the cached answer. It does not erase backup copies or previously returned responses. Operator answers carry `origin: "operator"`. They aren't automatically saved as facts.

Each inference step (initial investigation or synthesis after a reply) uses at most two model calls. A configured text model receives the question and selected records, including any private excerpts visible to the caller. Keep the server, inference and calling harness local for a fully offline workflow.
