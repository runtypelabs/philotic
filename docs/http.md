# HTTP and identity

Supply `PHILOTIC_TOKENS` as a secret JSON object. Each key is a separate random bearer credential. Each value identifies a workspace principal. A deployment is one trusted workspace. HTTPS is required off loopback. Never check tokens into the repository or include them in a URL.

Assign a different identity to each person. An agent running for Alice uses a token mapped to `alice`. Bob's agent uses one mapped to `bob`. If Alice wants to make a direct statement herself, issue **another** token mapped to `human:alice`. The server reserves this prefix for direct `/call` requests and rejects that token on `/mcp`, `/events`, and calls identified as coming from the stdio MCP proxy.

This separation only proves which credential submitted a statement. Anyone holding Alice's human credential can submit a direct statement as Alice. Keep it out of agents' environment, MCP configuration, scripts they can read, and terminal histories. Use a separate trusted machine or account where necessary. Remove the affected token from the map and restart or redeploy to revoke it for new requests.

For example, in a trusted human-only terminal, use a credential from a password manager to submit a correction. Replace the example record ID with one you are allowed to change:

```sh
curl --fail-with-body "$PHILOTIC_URL/call" \
  -H "Authorization: Bearer $PERSONAL_HUMAN_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"name":"forget","args":{"project":"demo","id":"memory-id","reason":"Our deployment policy changed."}}'
```

The HTTP transport exposes these routes:

- `GET /health` returns only `{"ok":true}`. It does not probe credentials, storage or AI.
- `POST /mcp` accepts authenticated MCP requests. Preserve server-sent event streams when configuring reverse proxies.
- `POST /call` accepts `{"name":"sessions","args":{"project":"demo"}}`. The response wraps the tool output as `{"result":...}` or a failure as `{"error":"..."}`.
- `POST /events` lets the stdio proxy relay an inbox watch. Pass `project`, `sessionId`, and an `after` cursor. The initial null cursor starts at the current position. The optional `waitMs` and `maxEvents` parameters cap the wait at 30 seconds and the page at 100 events. Read the inbox to reconcile pending mail.

Data routes require `Authorization: Bearer ...` and reject browser-originated requests with an Origin header. POST bodies are limited to 512 KiB. Cloudflare Access, when enabled, also checks your Access credentials before a request reaches the Worker.

## Transcript sync

These direct HTTP routes support [one-way transcript sync](sync.md). They are not MCP tools. Send JSON with an ordinary agent bearer mapped to the destination principal. Use a separate credential for the sync CLI. A `human:` credential and requests identified as coming from the MCP proxy are rejected.

- `POST /sync/identity` with `{}` returns `result` containing `version: 1`, `serverId` and the authenticated `principal`. The server ID identifies the database, not the hostname.
- `POST /sync/batch` takes those three fields plus `project`, `deviceId`, a UUID `batchId` and `events`. Each `put` contains `op`, `id`, `harness`, `sourceId`, `sessionId`, `role`, `body` and `createdAt`. A `withdraw` contains only `op` and `id`. A batch contains 1–32 distinct event IDs and at most 448 KiB of encoded JSON including its envelope.
- A successful batch returns `result` with the envelope fields, `accepted` count and no event bodies. The count includes idempotent retries, not just new inserts. Use the [CLI](cli.md) to handle identity checks, receipts and replay.

A malformed batch returns HTTP 400. Missing or invalid credentials return 401. A prohibited credential or client returns 403. An identity or event conflict returns 409. Database unavailability can return 503. Retry a transient failure with the same event IDs. Investigate a conflict before proceeding.
