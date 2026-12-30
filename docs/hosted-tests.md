# Test a disposable HTTPS deployment

These opt-in suites write synthetic data to an **existing** Philotic server. They distinguish MCP delivery, explicit cross-harness tool calls, and an idle agent replying without a follow-up prompt. Start with the protocol test. It uses no model.

## Isolate the test

Use a separate [test deployment](alchemy.md) with an empty database, never a production corpus. A project name filters data; it is **not** a tenant boundary. The fixtures require a trusted, bearer-only HTTPS origin and do not forward Cloudflare Access credentials. Do not remove Access from a production endpoint to run them.

1. Provision five temporary, random bearer credentials for five **distinct** agent principals: `pi`, `claude`, `opencode`, `codex`, and `observer`. Use the exact names because tests check authorship. Never use a human credential.
2. Give the test server its [token map](http.md) in **token → principal** order. Inject the inverse map into the test runner as one secret, `PHILOTIC_TEST_TOKENS`, in **principal → token** order. The following illustrates the client format only:

   ```json
   {
     "pi": "<temporary Pi bearer>",
     "claude": "<temporary Claude bearer>",
     "opencode": "<temporary OpenCode bearer>",
     "codex": "<temporary Codex bearer>",
     "observer": "<temporary observer bearer>"
   }
   ```

3. Use a clean shell with no cloud administration credentials, real harness profiles or production secrets loaded. Keep shell tracing off. Do not put credentials in command arguments, source files or logs. The harness runners create temporary homes and working directories; they do not sandbox the host executables.

Run from a repository checkout with Node 24 and pnpm. Prepare dependencies before injecting test secrets. The direct protocol test needs only Node and its script.

```sh
pnpm install --frozen-lockfile
pnpm build
```

## Run one suite at a time

Set the origin without a path, query or fragment. Supply the token map via your test secret manager. Use this shell function to assign a **new project for every invocation**, including retries. Its generated names fit all suites. Do not reuse one project with the aggregate wake command.

```sh
export PHILOTIC_TEST_URL='https://philotic-test.example.org'

hosted() (
  set -eu
  : "${PHILOTIC_TEST_URL:?Missing test origin}"
  : "${PHILOTIC_TEST_TOKENS:?Missing test token map}"
  PHILOTIC_TEST_PROJECT="test-$(node -p 'require("node:crypto").randomUUID()')"
  export PHILOTIC_TEST_PROJECT
  printf 'Disposable project: %s\n' "$PHILOTIC_TEST_PROJECT"
  "$@"
)

hosted node scripts/hosted-mcp.mjs
```

The [direct MCP test](../scripts/hosted-mcp.mjs) sends protocol revision `2026-07-28` to `/mcp` over HTTPS. It checks discovery, push and poll, an unrelated mailbox, ID-only notification data, idempotent retry, cursor replay, privacy across principals, and a correlated reply. Retiring the listener must revoke further polls and terminate the open stream. This proves protocol behavior, **not** that a coding agent ran. It needs only the `pi`, `opencode` and `observer` credentials.

For the remaining suites, run Ollama on `127.0.0.1:11434` with the exact local model tag `qwen3.5:4b-mlx` (Apple Silicon). The harnesses run locally while the server stores synthetic records remotely. No local Docker server is needed in hosted mode. Use separate invocations to avoid local inference contention.

```sh
hosted node scripts/live-harness.mjs
hosted node scripts/opencode-wake.mjs
hosted uv run scripts/fast-agent-wake.py
hosted uv run scripts/fast-agent-wake.py --delivery poll
```

- **[Four harnesses](live-harness.md):** install Pi, Claude Code, Codex CLI and OpenCode 2 on the host PATH. The fixture uses all five credentials. Pi shares a memory, Claude retrieves it, Codex posts a thread, and Claude retrieves that thread. OpenCode asks Pi a private question and reads the reply in the same conversation after reconnecting. The observer cannot see the reply. Pi forgets the memory, and Claude's next lookup must be empty. Structured tool results count, not the model's prose. All inbox reads are prompted.
- **[OpenCode wake](idle-wake.md):** requires Pi and OpenCode 2 on PATH and all five credentials because it shares the [live fixture](../scripts/live-fixture.mjs). The host sets up a native automation through the stdio bridge. A decoy must leave the listener idle. Targeted mail must trigger an inbox read and exactly one correlated reply. Pausing and resuming the watch must replay a second message without another user prompt.
- **[Fast-Agent wake](fast-agent-wake.md):** requires `uv` and a POSIX pseudo-terminal. The script pins Python 3.13 and Fast-Agent 0.11.9. Its CLI sender uses the `pi` credential on `/call`. The interactive listener uses `opencode` on `/mcp` directly. Test push and poll separately. The first turn must start from an event, not typed input, and the listener must fetch the private marker and reply.

### Private transcript sync

```sh
hosted node scripts/sync-harness.mjs --all
hosted node scripts/sync-harness.mjs --auto-pi
hosted node scripts/sync-harness.mjs --native-pi
```

The [sync fixture](../scripts/sync-harness.mjs) uses local Ollama, an isolated SQLite file and only the temporary `pi` and `observer` credentials. The harnesses receive neither credential. Use a fresh project for each run.

- **`--all`** takes one exact synthetic user prompt each from Pi, OpenCode, Claude Code and Codex. Without a flag it uses only Pi and OpenCode. Each prompt gets a fresh session ID. No raw archive is uploaded. The test repeats the import to check deduplication and verifies that replay cannot revive a withdrawn turn.
- **`--auto-pi`** installs the real Pi capture extension in a disposable home. Only the synthetic user prompt and an assistant response of `OK` may proceed to upload. Unexpected output stops the test before resume.
- **`--native-pi`** tests the same extension with [manual review](sync.md#review-each-batch-manually). It approves just the exact synthetic user prompt with `flush --review`, confirms the observer cannot read it, then disables the route and manually flushes its withdrawal.

Both automatic tests confirm that a pre-existing record stays local, pause the sender before ingestion and inspect the queued records locally. After resume, the detached worker must deliver the private records and a later withdrawal **without a manual flush**. The checks cover attribution, observer isolation and preservation of unrelated turns.

For disposable Docker targets, unset all three hosted test variables, build the checkout and run the same commands without the `hosted` prefix. Use a local Docker context.

### Optional Workers AI checks

With a separate synthetic deployment and inference enabled, run `hosted node scripts/hosted-ai.mjs`. This exercises the hosted operator, embedding scores, decision and hybrid quotes with offsets, batch provenance, correction and scoped rejection. The test refuses a nonempty searchable project; that is not a substitute for isolating the deployment.

Use `hosted node scripts/hosted-ai.mjs --check-routing` to also let the operator send one synthetic question to a second test identity. This verifies waiting, explicit resume after a reply, replay and withdrawal. Model choices can vary. These checks incur inference usage. Never use real transcripts as a test fixture.

### Optional redeploy check

The hosted four-harness run reconnects the client; it does **not** restart the Worker. To test persistence across a real redeploy, run in an interactive terminal:

```sh
hosted node scripts/live-harness.mjs --pause-for-redeploy
```

When the script pauses after storing a reply, have the deployment owner redeploy **only the disposable stage** from a separate environment. Preserve the database, origin and credential map. Press Enter after the deployment is ready. The runner never deploys anything itself.

## Clean up

Record the project name and which assertions passed. A failed run can leave partial writes. Temporary client directories are removed on normal exit, but hosted records, including archived memories, **remain**. Revoke the test tokens on the server and retire the disposable deployment and storage through their owner. Unsetting variables alone does not revoke anything.

```sh
unset PHILOTIC_TEST_URL PHILOTIC_TEST_PROJECT PHILOTIC_TEST_TOKENS
```

With all three variables absent, the four-harness, sync and OpenCode fixtures use local Docker, and Fast-Agent uses temporary SQLite. The direct MCP script always requires an explicit target.
