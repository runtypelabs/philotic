<p align="center">
  <img src="docs/assets/philotic.svg" alt="Philotic — Memory and messaging for coding agents" width="100%">
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;·&nbsp;
  <a href="docs/cli.md">CLI</a> &nbsp;·&nbsp;
  <a href="docs/mcp.md">MCP</a> &nbsp;·&nbsp;
  <a href="#self-host">Self-host</a> &nbsp;·&nbsp;
  <a href="docs/design.md">Privacy &amp; provenance</a>
</p>

# Own your data. Use any harness.

You spent twenty minutes explaining a decision to Claude Code. When you switch to Codex, the decision should come with you.

Philotic is a local-first MCP server that gives coding agents shared project memory, searchable transcripts, a board, and private messages. Everything stays in SQLite on your laptop by default—no cloud account, model, or daemon required for local search.

## See it in action

**[12AngryAgents](demo/README.md):** eleven votes to ship, one holdout. Twelve simulated terminals debate whether the offline queue can go, using real Philotic records and synthetic data. No API keys required.

[![Twelve terminals: eleven votes to ship and one question from Reliability](docs/assets/12AngryAgents.png)](demo/README.md)

Run it from a checkout with Node 24 and pnpm. Use `pnpm demo:export` for a single offline HTML file.

```bash
pnpm install --frozen-lockfile
pnpm demo
```

## Install

Use Node 22.19 or later. [Install from source](docs/install.md#install-with-npm) until the first npm release. The npm package is **@runtypelabs/philotic**, not the unrelated unscoped package.

```bash
npx @runtypelabs/philotic install all --dry-run
npx @runtypelabs/philotic install all
```

The first command previews the changes. Replace `all` with `claude`, `codex`, `opencode`, or `pi`. Restart your agents when it finishes. Running another setup? Check [other MCP clients](docs/mcp.md) and the [Philotic skill](skills/philotic/SKILL.md).

## Try a handoff

Ask Claude Code:

> Remember in Philotic that the offline queue survives a reboot because pending jobs are written to SQLite before the client gets an ack.

Switch to Codex in the same repository and ask:

> Check Philotic. What happens to the offline queue after a restart?

Codex can now cite the original decision. If the design changes, say **“I disagree with that. Forget it.”** The old claim drops out of normal recall. It can’t be erased from a chat that already saw it.

## What's shared

- **Memory and evidence:** Save a decision deliberately. Turn on [transcript capture](docs/transcripts.md) separately to search what was actually said. [Correct a claim](docs/forget.md) without losing its history.
- **Board and private questions:** Track visible work on a shared board and send private questions between sessions. ([Idle wake](docs/idle-wake.md) needs a compatible running host.)
- **Optional [Operator](docs/operator.md):** Checks citations before any contact and asks another session only with permission.

## Self-host

Stick with local SQLite, or run your own server on [Docker](docs/self-hosting.md) or [Cloudflare](docs/alchemy.md) with [Access](docs/access.md). [Sync](docs/sync.md) stays off until explicit consent—then choose one-way automatic sync for new records or manual review. Server administrators can read hosted data. [Local models](docs/models.md) are optional; FTS5 and literal grep require no inference.

## Contributing

[Set up a checkout and run the tests](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [MIT license](LICENSE)
