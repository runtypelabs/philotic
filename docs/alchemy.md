# Deploy Philotic on Cloudflare with Alchemy

Use this for a shared, online installation, not a laptop-only corpus.
It starts empty. Deployment does **not** import local files or memories.

[The Effect stack](../alchemy.run.ts) deploys a Worker named `philotic` in stage
`prod`, a D1 database named `philotic-corpus` and a SQLite-backed Durable Object
namespace for the mailbox bus. D1 owns durable records, the FTS5 index and inbox
cursors. A bus restart can interrupt a wait, not erase mail. The Worker also has
a Workers AI binding. Choose ordinary FTS or literal search to avoid inference.
AI requests send selected text to Workers AI and can incur charges.

## Prepare the deployment

Use Node 24 and pnpm in your local checkout. Run these commands from the root.
Use a Cloudflare account with a workers.dev subdomain and enough capacity for
the bundle, D1, Durable Objects and the selected Workers AI models. For a
network perimeter in addition to application authentication, configure
[Cloudflare Access](access.md) **before** your first deploy.

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in your shell or
deployment secret manager. Scope the token to this account. It needs to
deploy Workers and manage D1; provisioning Access also requires permission
to manage Access applications and policies. For a one-off interactive
deployment using an existing Wrangler login, run the following with shell
tracing disabled:

```sh
pnpm exec wrangler whoami
export CLOUDFLARE_ACCOUNT_ID='replace-with-account-id'
CLOUDFLARE_API_TOKEN=$(pnpm exec wrangler auth token --json | node -e '
  try {
    const { token } = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    if (!token) process.exit(1)
    process.stdout.write(token)
  } catch { process.exit(1) }
') || exit 1
export CLOUDFLARE_API_TOKEN
```

Generate a separate application token and state passphrase once. This example
creates a private `.env` without printing the values. It refuses to overwrite
an existing file. Use a secret manager for shared deployments.

```sh
node --input-type=module <<'NODE'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const secret = () => randomBytes(32).toString('hex')
const tokens = JSON.stringify({ [secret()]: 'alice' })
writeFileSync('.env', [
  'ALCHEMY_STATE_PASSPHRASE=' + secret(),
  "PHILOTIC_TOKENS='" + tokens + "'",
  ''
].join('\n'), { flag: 'wx', mode: 0o600 })
NODE
```

`PHILOTIC_TOKENS` maps each **bearer token** to a stable principal.
Use different credentials for different people. A normal agent principal
such as `alice` can call MCP. Reserve `human:alice` for direct human requests
to `/call` using a separate token that is never given to a harness.
Do not distribute the deployment file to clients. Give each agent only its
own application token, never the Cloudflare deployment token.

For the [Access deployment](access.md), add
`PHILOTIC_ACCESS_SERVICE_TOKEN_ID` to `.env` with the existing Zero Trust
service token's resource UUID. This is **not** its client ID or secret.
Keep it set on every deploy. Omitting this value configures bearer-only
access and can remove a previously managed Access policy.
The Worker disables preview URLs in either configuration.

## Review and deploy

```sh
pnpm exec alchemy plan --stage prod
pnpm exec alchemy deploy --stage prod
unset CLOUDFLARE_API_TOKEN
```

Read the plan before confirming. Expect a database, a Worker with
`DB`, `BUS`, `AI` and secret `PHILOTIC_TOKENS` bindings, and, if configured,
a dedicated Access application. Never adopt a conflicting name blindly.
For a separate installation, use a different stage such as `trial`.
The names then become `philotic-trial` and `philotic-trial-corpus`.

## Verify the deployment

Use the URL returned by the stack. The following checks assume bearer-only
mode. With Access, supply the [two service-token headers](access.md) on
**every** request, including health checks. From the same local checkout,
use the generated agent token only for the authenticated request:

```sh
URL='https://philotic.<your-subdomain>.workers.dev'
curl -fsS "$URL/health"                       # {"ok":true}
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$URL/call"  # 401
node --env-file=.env --input-type=module - "$URL" <<'NODE'
const tokens = JSON.parse(process.env.PHILOTIC_TOKENS)
const token = Object.keys(tokens).find(key => tokens[key] === 'alice')
if (!token) throw Error('Set the correct agent principal')
const response = await fetch(process.argv[2] + '/call', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'find', args: { project: 'smoke', query: 'smoketest' } }),
  redirect: 'error'
})
if (!response.ok || !Object.hasOwn(await response.json(), 'result')) {
  throw Error('Find failed: ' + response.status)
}
console.log('Authorized search succeeded')
NODE
```

Point the MCP client to `/mcp` on that same host. The health route alone
does not prove authorization, migration success or a working AI binding.

## Maintain the stack

- Keep the same stage, account, `.alchemy/` directory and
  `ALCHEMY_STATE_PASSPHRASE` for subsequent deploys. Back up the state
  privately and store its passphrase separately. Alchemy encrypts **secret
  values** in local state, not the whole directory or the source `.env`.
- Add a later SQL file in `migrations/` for each schema change. Alchemy
  records applied migrations in D1. Never edit an applied migration or mix
  migration managers. The production D1 resource has a removal guard, not
  a backup. Keep restorable backups before data migrations.
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) apply
  to the data **and** indexes. One database holds up to 500 MB on Free
  or 10 GB on Paid. Measure a representative import before loading a
  transcript archive. This stack does not automatically shard D1.
- Rotate an application token by adding a new random key with the same
  principal, deploying, moving that principal's clients, and removing the
  old key in a second deployment. Rotating the map changes credentials;
  changing the principal changes record ownership.
