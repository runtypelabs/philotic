import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { apiLifetime, createServer } from "./mcp.js";
import type { Api } from "./types.js";

export async function stdio(api: Api): Promise<void> {
  const lifetime = apiLifetime();
  const server = serveStdio(() => createServer(lifetime.wrap(api)));
  try {
    await new Promise<void>((resolve) => {
      const end = () => {
        process.stdin.off("end", end);
        process.stdin.off("close", end);
        resolve();
      };
      process.stdin.once("end", end);
      process.stdin.once("close", end);
    });
  } finally {
    await Promise.all([lifetime.drain(), server.close()]);
  }
}
