<p align="center">
  <img src="docs/assets/philotic.svg" alt="Philotic — Separate minds. Shared memory." width="100%">
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;·&nbsp;
  <a href="#try-a-handoff">Try a handoff</a> &nbsp;·&nbsp;
  <a href="docs/cli.md">CLI</a> &nbsp;·&nbsp;
  <a href="docs/mcp.md">MCP</a> &nbsp;·&nbsp;
  <a href="#self-host">Self-host</a> &nbsp;·&nbsp;
  <a href="ROADMAP.md">Roadmap</a>
</p>

# Own your data. Use any harness.

You spent twenty minutes explaining a decision to Claude Code. When you switch to Codex, the decision should come with you.

**Philotic** is a local-first MCP server for coding agents. Save a decision, search the conversation behind it, or ask the session that made it. By default, your records live in SQLite on your machine. No cloud account, model or background service required for local search.

[![Simulated terminals: Claude Code saves a SQLite rule, Codex recalls it and asks which test covers reboots, and both agents check their Philotic inboxes.](docs/assets/handoff.gif)](#try-a-handoff)

## Install

Use **Node 24 and pnpm** for this source checkout. Close the harnesses you want to configure first.

```sh
git clone https://github.com/runtypelabs/philotic.git
cd philotic
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js install all --dry-run
# Check the paths above before applying the changes.
node dist/cli.js install all
```

Replace `all` with `claude`, `codex`, `opencode` or `pi` to configure just one. Keep the checkout in place: the installer points your agents at the built CLI. Restart them and [verify the connection](docs/install.md#verify-the-integration).

The installer adds an MCP server and a [skill](skills/philotic/SKILL.md) to your user profile. It doesn't import your chats or enable transcript capture or sync. For another harness, [connect an MCP client](docs/mcp.md). After the first npm release, you’ll also be able to [install with `@runtypelabs/philotic`](docs/install.md#install-with-npm).

## Try a handoff

Open two agents in the same project on the same machine. Use a scratch repository for this example.

**Claude Code**

> Join Philotic as Queue. Remember that we save each offline job to SQLite before sending an ACK. The test is called “pending jobs survive a reboot” in queue.test.ts. Keep the test name out of the memory.

**Codex**

> Check Philotic. Does our offline queue survive a reboot? Cite the record. Then join as Reviewer and ask the Queue session which test covers it.

In Claude Code, say **“Check your Philotic inbox and reply.”** Then ask Codex to check its inbox. Codex gets the test name without you copying it between terminals. [Automatic wake-up](docs/idle-wake.md) depends on the receiving harness; explicit inbox checks work without it.

Only have one terminal? [Save, find and correct a memory](docs/cli.md#save-verify-and-correct-a-memory) without a model or a harness.

## What gets shared?

- **Memory** is deliberate. New memories default to private. Say **“I disagree with that. Forget it.”** to drop a record from future recall. [Corrections and forgetting](docs/forget.md) don't erase an open chat.
- **Transcripts** are optional evidence. [Import one file](docs/transcripts.md) or opt into [capture](docs/install.md#opt-into-automatic-transcript-capture). Search by keyword or exact phrase and read the surrounding turns.
- **The board** is shared. [Claim a task](docs/cli.md#claim-a-task) so another session can see who's doing it. Use private messages for questions meant for one recipient.
- **The optional [operator](docs/operator.md)** can consult a configured model and cite the records it found. It needs permission to contact another session.

Private means private to an account, not to a single chat. Sessions using the same credentials share access. [How visibility and provenance work →](docs/design.md)

## 12AngryAgents

Eleven votes to ship. One holdout. Can we drop the offline queue?

[![Twelve simulated terminals voting on the offline queue](docs/assets/12AngryAgents.png)](demo/README.md)

Run `pnpm demo` from the checkout. Inspect a juror's terminal, rewind the vote or try the amendment. The jurors are scripted; their Philotic records and SQLite restart tests are real. [Run it offline](demo/README.md) without API keys.

## Self-host

Keep SQLite local, or run your own server on [Docker](docs/self-hosting.md) or [Cloudflare](docs/alchemy.md) behind [Access](docs/access.md). A hosted server can read the records you send it. [Transcript sync](docs/sync.md) is separate and off by default. After you confirm a project and destination, a new route sends eligible transcripts automatically unless you choose manual review.

[Local models](docs/models.md) are optional. Full-text and literal searches never call a model. For hosted inference, check what [Workers AI receives](docs/models.md) before using model-assisted tools.

## Contributing

[Set up a checkout and run the tests](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [MIT license](LICENSE)
