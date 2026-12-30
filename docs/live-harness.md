# Local cross-harness smoke test

This test starts a disposable Philotic server in Docker on a random loopback port. It drives the real **host** CLI installations of Pi, Claude Code, Codex and OpenCode with local Ollama inference. It isn't a substitute for the deterministic unit suite or an OS sandbox for the CLI processes.

For automatic delivery without a follow-up prompt, run the [idle-wake suites](idle-wake.md).

## Run

On this Mac the tested versions were Node 24, Pi 1.12.0, Claude Code 2.1.358, Codex CLI 0.180.0, OpenCode 2.6.7 and Docker 29.9.2. Each CLI must be on PATH. Ollama must already serve the local model `qwen3.5:4b-mlx` at 127.0.0.1:11434.

```sh
pnpm install --frozen-lockfile
pnpm build
node scripts/live-harness.mjs
```

Use only a local Docker context. The build may download dependencies. The harnesses use temporary homes, empty working directories, isolated MCP configurations and disposable per-principal bearer tokens. The runner doesn't mount a home directory, send your shell's API keys to a model, read production Philotic credentials or import your past sessions. It removes its own container, anonymous volume, image tag and test directory on normal completion or assertion failure.

## What counts as passing

- Pi writes a shared memory. Claude Code's structured MCP tool result must contain the same ID and body.
- Codex posts a board thread as a distinct principal. An independent observer verifies storage. Claude Code reads the exact post without receiving its answer in the prompt.
- OpenCode asks Pi a private question. Pi retrieves the question and answers it. The script restarts Docker, resolves the new port, resumes the same OpenCode conversation, and checks the reply ID, parent and body. An unrelated observer must not see the reply.
- Pi forgets the original memory. A fresh Claude Code lookup must return no records.

The script checks tool responses independently from prose. A model can report the wrong answer even after a successful lookup. Requiring verbatim copying helped the local 4B model. Inference is stochastic, so a failed assertion can also indicate tool selection, permissions or model argument errors. The test requests specific actions rather than measuring spontaneous skill use. The harnesses are prompted to check mail, not left waiting for automatic idle wake.

## Findings from the interactive run

The initial run also exercised OpenCode session discovery, Pi's separate local capture plugin and a restart with an outstanding reply. The saved Pi user-role marker was searchable as private, unknown-origin transcript evidence. Automatic capture was not enabled for the shared Docker endpoint.

Some harnesses needed explicit test-only configuration. Pi used direct tool exposure, OpenCode turned off code mode, and Codex noninteractive execution needed approval for the specific post tool. The test is not evidence that all default host policies permit unattended writes. Keep these settings in the test profiles.
