# Install the agent integrations

The installer registers Philotic as a user-level stdio MCP server and installs a workflow skill. It does not modify repository files, ingest conversations, replace Engram or enable an AI model. Use the [import command](transcripts.md) to ingest transcripts explicitly. For opt-in local capture, see [Pi and OpenCode](native.md) or [Claude Code and Codex](hooks.md).

## Moving from a 1.x installation

Philotic 2 is a fresh installation, not an in-place data upgrade. Before switching, finish pending investigations, stop capture, review outstanding sync jobs and back up the old data directory and deployment state. Use your **previous** CLI to remove its managed hooks, plugins and MCP entries while the old runtime is still available. Keep the backup for rollback.

Reinstall with the commands below. Update scripts to use the `philotic` executable, `PHILOTIC_*` variables and `~/.philotic` directory. For hosted setups, configure the new origin and credentials explicitly. Deploying the new Alchemy stack creates a separate Worker and database. Do not point it at old state or copy old sync pins. Existing records are not moved, and capture and sync require fresh opt-in.

## Install with npm

Use Node 22.19 or later. Close the harness while changing its settings. Pick one of `pi`, `opencode`, `codex`, `claude`, or `all`. The package is **@runtypelabs/philotic**; the unscoped npm package is unrelated.

```sh
npx @runtypelabs/philotic install codex --dry-run
npx @runtypelabs/philotic install codex
```

For the standalone `philotic` command in the CLI examples, use `npm install --global @runtypelabs/philotic` or substitute `npx @runtypelabs/philotic` for `philotic`.

A dry run shows the planned paths without writing to your harness config. The first install from an npx cache stages a persistent runtime under `~/.philotic/runtime`. It installs production dependencies there with lifecycle scripts disabled. The installer prefers pnpm, then npm. Only the installation needs a package registry. Starting the MCP server does not run npx again.

For a persistent checkout or before the first npm publication, use Node 24 and pnpm:

```sh
git clone https://github.com/runtypelabs/philotic.git
cd philotic
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js install all --dry-run
node dist/cli.js install all
```

The checkout installer records the absolute paths of Node and the built CLI. Keep the checkout in place. Rerun installation after moving it, changing Node versions or upgrading. The server inherits the harness working directory. Verify the project matches the intended checkout or set `PHILOTIC_PROJECT`.

## Opt into automatic transcript capture

Add `--capture` to install the [Pi and OpenCode native plugins](native.md) and [Claude Code and Codex end-of-session hooks](hooks.md). Capture requires a second opt-in: start the harness with `PHILOTIC_CAPTURE=1` and no remote URL. This only writes to the local database. Use a trusted workspace. Review the retention implications before enabling. Uninstall with `--remove` to remove both parts.

## Verify the integration

Restart the harness and check the server. The examples assume the default configuration directories.

| Harness                                                                                | User settings                                                   | Check                     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------- |
| [Claude Code](https://code.claude.com/docs/en/mcp)                                     | `~/.claude.json`                                                | `claude mcp get philotic` |
| [Codex](https://developers.openai.com/codex/mcp/)                                      | `~/.codex/config.toml`                                          | `codex mcp get philotic`  |
| [OpenCode 2](https://opencode.ai/docs/mcp-servers/)                                    | `~/.config/opencode/opencode.json` or existing `opencode.jsonc` | `opencode mcp list`       |
| [Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md) | `~/.pi/agent/mcp.json`                                          | `pi mcp list`             |

On a cold start, OpenCode 2 may print `No MCP servers configured` or `pending` before startup completes. Run `opencode mcp list` again after the background service initializes. Each `--standalone` check starts a fresh server.

Claude gets `~/.claude/skills/philotic/SKILL.md`. Pi, OpenCode and Codex discover the shared skill in `~/.agents/skills/philotic/SKILL.md`. In another client, [configure MCP](mcp.md) and copy the [skill](../skills/philotic/SKILL.md) to a supported location. Disable any older duplicate Philotic adapters. If your host blocks MCP or skill discovery, enable it in the host before trying these examples.

Ask your agent: “Use Philotic to find active sessions in this project. Do not contact anyone.” Then try a deliberate memory and a correction: “Remember that our smoke tests run on Tuesday.” “I disagree with that. Forget it.” The next ordinary search should omit it. This cannot retract text already visible in an open chat.

For hosted use, provide `PHILOTIC_URL` and `PHILOTIC_TOKEN` to the **harness process**. Provide `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` if needed. The installer never writes token values into a new server entry. Codex gets an allowlist of variable names, not their values. If the host filters environment variables, use its secure credential settings or [configure HTTP directly](mcp.md).

## Remove and recover

```sh
npx @runtypelabs/philotic install codex --remove
# Or from a built checkout:
node dist/cli.js install all --remove
```

The installer tracks managed entries and skill digests in `~/.philotic/installs.json`. It refuses to overwrite an unrelated or edited entry or skill. Restore the original managed entry or reconcile your edits manually if that happens. Removing the last harness using a shared skill removes the skill file too. The database and staged runtimes stay in place.

Each changed, pre-existing settings file gets a private backup named `<filename>.philotic-<id>.bak` in the same directory. These backups can contain your original settings, including credentials. Keep them private. To roll back, close the harness and restore the relevant backup. For `all`, the installer handles one harness at a time. If one fails, earlier changes remain in effect.
