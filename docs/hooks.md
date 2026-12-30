# Local transcript capture for Claude Code and Codex

Capture is opt-in at two levels. Install the native hook once, then enable it only for sessions whose transcripts you want in the local database. Ordinary MCP installation does not install this hook.

1. Review [what the importer stores](transcripts.md). Closing a session can copy the entire supported conversation, including prior turns, commands and tool output. Masking cannot detect every secret. Do not enable capture for sensitive sessions.
2. Close the harness and preview the change. These commands use a built checkout. Substitute `philotic` for `node dist/cli.js` if installed on your path.

   ```sh
   node dist/cli.js install claude --capture --dry-run
   node dist/cli.js install claude --capture
   node dist/cli.js install codex --capture --dry-run
   node dist/cli.js install codex --capture
   ```

3. Restart the harness. Inspect the new command with `/hooks`. **[Codex requires explicit trust](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks)** for a new or changed command. Approve it only after you verify the executable and CLI paths. Host policies can still prevent it from running.
4. Run a local session. Leave `PHILOTIC_URL` unset; even an empty value disables capture. The per-process environment below enables capture only for the command you start. Do not set the flag globally unless you intend to capture all eligible sessions.

   ```sh
   env -u PHILOTIC_URL PHILOTIC_CAPTURE=1 PHILOTIC_PROJECT=demo claude
   env -u PHILOTIC_URL PHILOTIC_CAPTURE=1 PHILOTIC_PROJECT=demo codex
   ```

5. **End** the session. Check for a distinctive non-sensitive phrase you used in the conversation.

   ```sh
   node dist/cli.js call find '{"kind":"transcript","mode":"grep","query":"example phrase"}' --project demo
   ```

## Scope and limitations

The installer adds one `SessionEnd` command in the user config: [Claude Code](https://code.claude.com/docs/en/hooks#sessionend) uses `~/.claude/settings.json` and [Codex](https://learn.chatgpt.com/docs/hooks#sessionend) uses `~/.codex/hooks.json`. Absolute `CLAUDE_CONFIG_DIR` and `CODEX_HOME` overrides are honored. The command assumes a POSIX shell. The installer backs up changed config files and refuses to overwrite an edited hook. Reindenting or moving the entry is safe. Removal preserves adjacent comments and validates strict JSON when the original was strict JSON. Backups may contain private settings. Keep them secure.

The hook requires `PHILOTIC_CAPTURE=1`, no remote URL and a local SQLite file. It never calls an AI model or a remote endpoint. It imports into the local principal with the project derived from the process working directory or `PHILOTIC_PROJECT`. Set the project explicitly if a host launches commands outside the original checkout. The default database is `~/.philotic/philotic.sqlite`; use an absolute path for `PHILOTIC_DB`.

Check [sync settings](sync.md) before enabling capture. If you separately enabled automatic sync for this project and database, the sender can upload newly captured records, including earlier turns. Unsetting `PHILOTIC_URL` does not stop sync.

Capture accepts only same-user, singly linked regular files inside the harness transcript tree, with a filename matching the reported session ID. A symlinked home can use its configured path or the resolved path. The hook skips symlinks below the transcript root. It accepts Claude project logs ending in `<session-id>.jsonl` and Codex session logs ending in `rollout-…-<session-id>.jsonl`. Role labels do not establish human provenance. Archive IDs do not grant permission to message a live session.

This is best-effort end-of-session capture, not continuous tailing. Repeated imports use local [transcript checkpoints](transcripts.md) so the same append-only file need not be submitted in full again. Switching tabs need not end a session. A crash, timeout, missing transcript, unreadable hook payload, large session, renamed archive or host format change can leave missing records. The hook has a 30-second timeout subject to host limits. It returns no transcript text, model instructions or diagnostics. For recovery, use [explicit file import](transcripts.md) with the same project, harness and session ID.

## Disable or remove

Omit `PHILOTIC_CAPTURE` on your next launch to disable capture without changing config. To remove the managed hook **and** the matching MCP integration:

```sh
node dist/cli.js install claude --remove
node dist/cli.js install codex --remove
```

Uninstalling does not delete stored evidence. Use [forget](forget.md) to exclude selected records from recall. By default, removing a memory does not hide independent transcripts. To suppress matching transcript excerpts too, pass an exact quote: `philotic call forget '{"id":"...","reject":"stale quoted fact"}'`. Neither action erases an already-running model’s context.
