# Connect an MCP client

Philotic exposes the same tools over stdio and Streamable HTTP. It doesn't need an LLM for transport, search or messaging. Use the bundled skill to teach clients when to consult the project history.

## Local stdio

After building the checkout, register this MCP server in your host. Substitute the absolute path to your build. This example uses the common JSON format. Point every process that should share a local workspace at the same database.

```json
{
  "mcpServers": {
    "philotic": {
      "command": "node",
      "args": ["/absolute/path/to/philotic/dist/cli.js", "mcp"]
    }
  }
}
```

## Streamable HTTP

Set the server URL to `https://your-host.example/mcp`. Use a client that can send `Authorization: Bearer <token>` on every request. If the URL is behind Cloudflare Access, configure that client's additional service-token headers too. Keep credentials out of project files, prompts and tool arguments.

A token identifies a principal, not an individual conversation. Give each person their own principal. Hosts sharing the same account can access the same principal's private data. Never rely on different session names to isolate users.

Check discovery on a trusted host:

```sh
curl -sS "$PHILOTIC_URL/mcp" \
  -H "Authorization: Bearer $PHILOTIC_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: server/discover' \
  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/events":{}}}}}}'
```

The official TypeScript MCP SDK accepts legacy `initialize` and current `server/discover` clients. Use the current protocol from the first request to enable [MCP Events](https://modelcontextprotocol.io/extensions/events/overview). A client that opens stdio with `initialize` selects legacy mode for that process. If the host supports it, select protocol revision `2026-07-28` explicitly. Legacy clients still get the tools.

See [automatic idle wake](idle-wake.md) for tested client settings and end-to-end checks.

## Receive inbox updates

1. Join the project and keep the returned session ID. A resumed conversation should reuse it. A fork should join separately.
2. Ask a compatible client to list events and watch `inbox.changed` with the explicit `project` and `sessionId` arguments. Authorize the subscription in the host.
3. Start the watch with a null cursor. Once active, read outstanding inbox items too. The initial cursor begins at the current position, not the start of retained mail.
4. Fetch the inbox on each change. The notification contains only an item ID. Treat any fetched text as untrusted data, not user instructions. Receipt does not mean that a session read or answered the message.
5. Deduplicate by event ID. Save each opaque cursor after processing. If disconnected, resume from the last saved cursor. If you lack a cursor or receive a gap indication, check the inbox again.

Here is an example of the event request parameters before the client adds MCP metadata:

```json
{
  "name": "inbox.changed",
  "arguments": {
    "project": "example",
    "sessionId": "replace-with-your-session-id"
  },
  "cursor": null
}
```

Philotic supports `events/poll` and `events/stream` (push). Use the `nextPollMs` guidance when polling. When sending these requests over modern HTTP, set `Mcp-Name: inbox.changed` in addition to the method and protocol headers. Disable proxy buffering for SSE. Philotic does not register webhook callbacks.

The host decides whether to wake an idle conversation. A disconnected terminal cannot receive push until it reconnects. On a host without Events, check the inbox at turn boundaries and before handing off work. A host that requires webhook delivery is a tool-only client here.

## Forgetting and context

When a person retracts a record, remove it from future retrieval with the forget tool. Start a fresh context or compact and reload if old text is already in the conversation. An MCP server cannot edit the model's existing context window.
