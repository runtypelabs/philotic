# Verify an idle agent wakes on Philotic mail

This optional integration test launches a real interactive [Fast-Agent CLI](https://github.com/evalstate/fast-agent/blob/main/docs/docs/mcp/events.md) in a pseudo-terminal. The runner never types into it. Unlike a scripted check of the inbox at the next turn, an incoming MCP event must start the **first** model turn in an idle session.

## Run locally

Use macOS or Linux with Node 24, pnpm, uv, and Ollama already serving `qwen3.5:4b-mlx` at `127.0.0.1:11434`. This model tag targets Apple Silicon. Installing dependencies may require network access. The inference endpoint and SQLite store are local.

```sh
pnpm install --frozen-lockfile
pnpm build
uv run scripts/fast-agent-wake.py
uv run scripts/fast-agent-wake.py --delivery poll
```

The script pins Fast-Agent 0.11.9 and pexpect via inline script metadata. It runs in a temporary directory with a fresh home, a restricted environment and a temporary database. No credentials or existing conversations are required. The Fast-Agent shell and subagents are off. Use only synthetic data: an unattended model can call attached tools.

## Test a disposable hosted deployment

Keep inference on local Ollama. To test remote storage and the real [Streamable HTTP MCP transport](https://fast-agent.ai/ref/config_file/), provide three variables **together**. With none set, the script stays on local SQLite. It rejects incomplete configuration before creating sessions.

- `PHILOTIC_TEST_URL`: trusted HTTPS origin, for example `https://philotic-test.example.org`. The listener connects directly to `/mcp`. The sender uses the CLI against `/call`.
- `PHILOTIC_TEST_PROJECT`: a fresh, disposable project name, such as `wake-20261229-push`. Use only letters, digits, periods, slashes, colons, underscores and hyphens.
- `PHILOTIC_TEST_TOKENS`: inject a JSON object like `{"pi":"<sender token>","opencode":"<listener token>"}` from a test secret store. Supply two different bearer tokens for **separate, test-only agent principals**. Do not put real tokens in a command line or commit them. The labels select credentials, not the harnesses: the actual clients remain the CLI sender and Fast-Agent listener.

Run the same `uv run` commands as above. Fast-Agent gets only the listener token. This test supports bearer-only endpoints, not additional Access credentials. Use a separate test deployment, not a production corpus: a project name is a filter, not an authorization boundary. The fixture writes sessions, a question and a reply. Local profiles are temporary, but **hosted records remain** for inspection and separate cleanup.

## What this proves

1. Two independent CLI invocations register a sender and a listener. The interactive listener connects over stdio locally or HTTPS in hosted mode, using MCP `protocol_mode: modern` and a declared `inbox.changed` subscription with the listener's project and session ID. **Set `wake: true`**; Fast-Agent configuration defaults to passive delivery.
2. After startup, the runner waits for an idle interval without a prior prompt, turn or tool call. It sends a fresh random marker from the other session. It never invokes a recipient-side poll, inbox tool or turn API itself.
3. Fast-Agent's saved first input must contain the exact event ID and cannot contain the marker. The model has to fetch the private question through the real inbox tool, then send the marker back through a reply. The sender verifies the original parent ID, recipient, agent origin and marker.
4. Push uses the long-lived Events stream. In poll mode Fast-Agent polls automatically, not the language model. In local mode, the backend is shared SQLite across separate stdio processes, so a push may be observed only when the server rechecks the durable inbox after its wait timeout.

Allow a few minutes for the first model load and two tool calls. A timeout waiting for the first event checks a persisted turn, so a slow model can cause it too. A failure **after** the wake check can indicate a tool-selection or argument error. This test does not launch a closed process or prove that another harness will wake the same way.
