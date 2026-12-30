# Local transcript capture for Pi and OpenCode

The optional plugin imports conversations into local SQLite after a run. It does not call a model or upload data. It requires **both** `install --capture` and a process started with `PHILOTIC_CAPTURE=1`. Leave `PHILOTIC_URL` unset, not even an empty value. If you override `PHILOTIC_DB`, use an absolute path.

Check [sync settings](sync.md) before enabling capture. If you separately enabled automatic sync for this project and database, the sender can upload newly captured records, including earlier turns. Unsetting `PHILOTIC_URL` does not stop sync.

**Before enabling this:** prior messages, commands, tool inputs and tool output may be included. The [importer](transcripts.md) skips known private reasoning blocks and masks some secrets but cannot catch everything. Do not enable capture for sensitive conversations. Other sessions using the same local principal can search imported data. A transcript with role `user` does not establish human authorship.

## Install once

From a built checkout:

```sh
node dist/cli.js install pi --capture --dry-run
node dist/cli.js install pi --capture
node dist/cli.js install opencode --capture --dry-run
node dist/cli.js install opencode --capture
```

You can also append `--capture` to an [npx installation](install.md). Re-run with this option after changing the CLI or Node path. The installer refuses to overwrite an unrelated or edited plugin. It does not scan old sessions.

Use absolute paths for `PI_CODING_AGENT_DIR` or `XDG_CONFIG_HOME` overrides. To move a plugin, run `--remove` with the original config directory before installing in the new one. Changing the directory does not disable the previous plugin.

## Enable for one run

```sh
env -u PHILOTIC_URL PHILOTIC_CAPTURE=1 PHILOTIC_PROJECT=demo pi
env -u PHILOTIC_URL PHILOTIC_CAPTURE=1 PHILOTIC_PROJECT=demo opencode --standalone
```

Use OpenCode's **standalone** mode when you want to opt in for one process. A background OpenCode service uses its own startup environment, not necessarily that of the terminal that connects to it. Enabling the variable in a shared service can capture **every session it serves**, not just the tab you're watching. Do not set a fixed project across unrelated checkouts.

After a completed turn, search for a non-sensitive phrase you used:

```sh
node dist/cli.js call find '{"kind":"transcript","mode":"grep","query":"example phrase"}' --project demo
```

## What gets imported

- [Pi extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md): `~/.pi/agent/extensions/philotic-capture.js` imports the saved session JSONL on `agent_settled`. This can include earlier turns and branches in the same file. Ephemeral sessions without a file are skipped.
- [OpenCode 2 server plugins](https://opencode.ai/docs/build/plugins/server): `~/.config/opencode/plugins/philotic-capture.js` listens for successful, failed and interrupted execution events from the plugin’s workspace and directory. It reads the session’s active context and sends the snapshot to the CLI on standard input. Compacted or otherwise excluded history may be missing. This is not a full session export.

Pi uses [local file checkpoints](transcripts.md) to resume an append-only session. OpenCode sends a fresh snapshot each time. Unchanged records with stable source IDs are deduplicated. Reprocessing large sessions can take time. Child imports time out after 60 seconds. Host shutdown, unsupported host versions, or interrupted imports can cause gaps. Use a reviewed [manual import](transcripts.md) for recovery.

## Stop capture

Unset `PHILOTIC_CAPTURE` before starting a new process. Restart any service with the flag previously enabled. To remove the managed plugin **and** its MCP integration, run `node dist/cli.js install pi --remove` or `node dist/cli.js install opencode --remove`. This does not delete imported records. Use `forget` to exclude a record from future recall.

For Claude Code and Codex, see [session-end hooks](hooks.md).
