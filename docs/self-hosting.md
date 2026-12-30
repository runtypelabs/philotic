# Run Philotic in a container

This deployment needs Docker with BuildKit and a local volume. One Node 24 process serves all clients. SQLite stores the corpus in the volume. The in-process message bus disappears on restart, but messages stay in SQLite. No Cloudflare account, inference model, or external database is required.

## Start a private instance

Run the following from the repository root. The examples use a POSIX shell and OpenSSL. Generate the credential once, save it in your password manager, and reuse it when you recreate the container.

```sh
docker build -t philotic:local .
docker volume create philotic-data

export PHILOTIC_TOKEN="$(openssl rand -hex 32)"
export PHILOTIC_TOKENS="$(printf '{"%s":"alice"}' "$PHILOTIC_TOKEN")"

docker run -d --name philotic --restart unless-stopped \
  --publish 127.0.0.1:8789:8789 \
  --mount type=volume,src=philotic-data,dst=/data \
  --env PHILOTIC_TOKENS \
  philotic:local
unset PHILOTIC_TOKENS
```

The image runs as the unprivileged `node` user. It serves on port 8789 inside the container and stores `philotic.sqlite` under `/data`. Docker initializes a new named volume with the correct permissions. If you bind a host directory instead, grant this user write access to the **directory**, not just the database file. SQLite needs it for WAL and shared memory files.

`PHILOTIC_TOKENS` maps each bearer credential to a stable principal. Give each user a different random token and a different principal. Reuse the principal when rotating a credential. Do not assign an agent a `human:` credential; those are for direct human calls only. The example creates an ordinary agent credential. Docker administrators can read container environment variables, so use a trusted host.

## Check the connection

After the container starts, run these commands in the same shell:

```sh
export PHILOTIC_URL=http://127.0.0.1:8789
curl -fsS "$PHILOTIC_URL/health"
curl -fsS -H "Authorization: Bearer $PHILOTIC_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"sessions","args":{"project":"demo"}}' \
  "$PHILOTIC_URL/call"
```

The first request checks liveness only. The second exercises authentication and storage. Without the bearer token, the second request must return HTTP 401.

For a [local CLI or stdio plugin](install.md), provide `PHILOTIC_URL` and `PHILOTIC_TOKEN` to the process that launches the client. Use the server root for the URL, **not** the MCP endpoint. For a direct Streamable HTTP MCP connection, use `http://127.0.0.1:8789/mcp` with the same bearer authorization.

For remote users, put a TLS reverse proxy in front of the loopback port. Keep the port private, forward the authorization header, disable response buffering for SSE, and allow long-lived requests. Use `https://` for clients outside the host. Do not expose plaintext bearer credentials over the network.

For [optional local models](models.md), the provider must be reachable on loopback **inside the server's network namespace**. The host's Ollama server is not on the container's loopback. Run the Node server directly alongside Ollama for the simplest private model setup.

## Back up or upgrade

Stop the only writer before copying the entire directory. Protect backups as sensitive data: they can include archived records, transcripts, and historical tool output.

```sh
umask 077
docker stop philotic
docker cp philotic:/data/. - > "philotic-$(date -u +%Y%m%dT%H%M%SZ).tar"
docker start philotic
```

For an upgrade, stop and remove the container, rebuild the image and run it with the **same volume** and the original principal map. Do not remove the volume. The server applies its SQLite migrations at startup. Test restores into a fresh volume using a compatible version before relying on a backup. Do not point multiple replicas at a shared network filesystem. For a managed alternative, see [Cloudflare deployment](alchemy.md).
