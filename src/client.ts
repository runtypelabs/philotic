import { InputError } from "./repository.js";
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { Api } from "./types.js";

/** Prefer the same project across worktrees. Never use a full remote URL as a key. */
export function defaultProject(cwd: string) {
  try {
    const remote = execFileSync(
      "git",
      ["config", "--get", "remote.origin.url"],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      },
    ).trim();
    const path = remote.includes("://")
      ? new URL(remote).pathname
      : remote.split(":").at(-1)!;
    const [owner, name] = path
      .replace(/\/?$/, "")
      .replace(/\.git$/, "")
      .split("/")
      .slice(-2);
    if ([owner, name].every((part) => part && /^[\w.-]+$/.test(part)))
      return owner + "/" + name;
  } catch {
    // Outside a checkout, the working directory supplies a stable local label.
  }
  return basename(cwd).replace(/[^\w.-]+/g, "-") || "default";
}

export function remoteApi(
  url: string,
  env: NodeJS.ProcessEnv,
  mcp = false,
): Api {
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    throw new Error("Invalid PHILOTIC_URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (
    (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) ||
    base.pathname !== "/" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error(
      "PHILOTIC_URL must be an HTTPS origin, or HTTP on loopback",
    );
  const token = env.PHILOTIC_TOKEN;
  if (!token)
    throw new Error("Set PHILOTIC_TOKEN to connect to the remote server");
  const clientId = env.CF_ACCESS_CLIENT_ID;
  const clientSecret = env.CF_ACCESS_CLIENT_SECRET;
  if (!!clientId !== !!clientSecret)
    throw new Error("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET");
  if (
    [token, clientId, clientSecret].some(
      (value) => value && !/^[!-~]+$/.test(value),
    )
  )
    throw new Error(
      "Invalid characters in Philotic or Cloudflare Access credential",
    );
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + token,
  };
  if (mcp) headers["X-Philotic-Client"] = "mcp";
  if (clientId && clientSecret) {
    headers["CF-Access-Client-Id"] = clientId;
    headers["CF-Access-Client-Secret"] = clientSecret;
  }

  async function post<T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(180_000);
    const response = await fetch(new URL(path, base), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const data = (await response.json().catch(() => null)) as {
      result?: T;
      error?: string;
    } | null;
    if (path === "/events" && [400, 401, 403].includes(response.status))
      throw new InputError("Cannot read this inbox or cursor");
    if (
      !response.ok ||
      !data ||
      typeof data !== "object" ||
      !("result" in data)
    )
      throw new Error(
        typeof data?.error === "string"
          ? data.error
          : "Unexpected response (HTTP " + response.status + ")",
      );
    return data.result as T;
  }
  return {
    call: (name, args, signal) => post("/call", { name, args }, signal),
    events: (project, sessionId, after, waitMs, maxEvents, signal) =>
      post<Awaited<ReturnType<Api["events"]>>>(
        "/events",
        {
          project,
          sessionId,
          after,
          waitMs,
          maxEvents,
        },
        signal,
      ),
  };
}
