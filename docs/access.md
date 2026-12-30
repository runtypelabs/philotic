# Protect the Worker with Cloudflare Access

Use two independent checks. [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#manage-access-to-workersdev) decides which clients can reach the Worker. The Worker's `PHILOTIC_TOKENS` secret maps each application's bearer token to a Philotic principal. An Access token alone does not identify a Philotic author.

## Deploy with Service Auth

1. Create a [Cloudflare Access service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) in your target Zero Trust account. Choose a limited lifetime and save its client ID and client secret in your secret manager. The secret belongs on the client, not in the Worker.
2. Find the service token's resource **UUID**. It is the `id` field in the [service tokens API](https://developers.cloudflare.com/api/zero-trust/access/service-tokens/methods/list/), **not** the client ID. Have the deployer set it before running the [Alchemy deployment](alchemy.md):

   ```sh
   export PHILOTIC_ACCESS_SERVICE_TOKEN_ID='<service-token-resource-uuid>'
   ```

3. Use deployment credentials that can manage Access applications and policies in addition to the Worker and its bindings. Review the plan. The stack applies a Service Auth policy for this token on the Worker hostname. It disables preview URLs. Without the UUID, this stack does not provision Access. Keep the UUID in the deployment environment on subsequent runs.
4. Verify the policy with the checks below before uploading data. Protect any additional hostname separately. Do not assume a policy for one URL also covers another route.

## Connect a client

Set these variables via your client secret manager. Never distribute the deployment account's Cloudflare API token to the agent.

```sh
export PHILOTIC_URL='https://philotic.<your-subdomain>.workers.dev'
export CF_ACCESS_CLIENT_ID='<service-token-client-id>'
export CF_ACCESS_CLIENT_SECRET='<service-token-client-secret>'
export PHILOTIC_TOKEN='<one bearer key from the server token map>'
```

Use the root URL above with the [CLI or stdio integration](install.md). For a direct HTTP MCP client, use `$PHILOTIC_URL/mcp` and configure all three headers in the final request below. A Service Auth client supplies the Access credentials on each request. Do not use a single-header Access configuration that consumes the application's `Authorization` header.

## Check both layers

An anonymous request to `/health` should **not** reach the Worker. If it returns the application's successful health response, stop and fix the Access policy. Do not follow redirects during these checks.

```sh
curl -sS -o /dev/null -w '%{http_code}\n' "$PHILOTIC_URL/health"
```

With Access credentials only, the application should return HTTP 401 on `/call`. With both credentials, expect HTTP 200 and the sessions for the demo project.

```sh
sessions() {
  curl -sS -w '\n%{http_code}\n' \
    -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
    -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
    -H 'Content-Type: application/json' \
    -d '{"name":"sessions","args":{"project":"demo"}}' \
    "$@" "$PHILOTIC_URL/call"
}
sessions
sessions -H "Authorization: Bearer $PHILOTIC_TOKEN"
```

A redirect to an identity provider usually indicates the wrong policy action. For unattended clients use **Service Auth**, not an interactive Allow policy. Check the UUID, expiration and both Access headers if requests fail before reaching Philotic.

Rotate or revoke the Access credential in Zero Trust and update clients. Rotate a Philotic credential independently by changing the server secret and redeploying. Keep the same principal for the same user. Never put a human-only credential in an agent's environment.
