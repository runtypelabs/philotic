import { DurableObject } from "cloudflare:workers";
import { createApi } from "./api.js";
import { memoryBus } from "./bus.js";
import { d1 } from "./cloud-storage.js";
import { handler } from "./http.js";
import { cloudModels } from "./models.js";
import type { Bus } from "./types.js";

interface Env {
  DB: D1Database;
  BUS: DurableObjectNamespace<PhiloticBus>;
  AI: Ai;
  PHILOTIC_TOKENS?: string;
  PHILOTIC_CLOUD_MODEL?: string;
  PHILOTIC_CLOUD_EMBED_MODEL?: string;
}

let cached: { raw: string; tokens: Record<string, string> } | undefined;

function tokenTable(raw = "{}") {
  if (cached?.raw === raw) return cached.tokens;
  let tokens: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error();
    tokens = parsed as Record<string, string>;
  } catch {
    console.error("Philotic: invalid PHILOTIC_TOKENS configuration");
  }
  cached = { raw, tokens: Object.freeze(tokens) };
  return cached.tokens;
}

// Each object is a single mailbox. Restarting the object only loses a wake hint.
export class PhiloticBus extends DurableObject {
  private readonly bus = memoryBus();
  async notify() {
    await this.bus.notify("mail");
  }
  async checkpoint() {
    return this.bus.checkpoint("mail");
  }
  async wait(ms: number, request: Request, revision?: string) {
    await this.bus.wait("mail", ms, request.signal, revision);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const tokens = tokenTable(env.PHILOTIC_TOKENS);
    const bus: Bus = {
      async notify(key) {
        await env.BUS.getByName(key).notify();
      },
      async checkpoint(key) {
        return env.BUS.getByName(key).checkpoint();
      },
      async wait(key, ms, signal, revision) {
        signal?.throwIfAborted();
        // Pass an explicit signal over RPC. Dropping a stub alone does not
        // stop a Durable Object's own I/O when the client disconnects.
        const cancellation = new Request("https://mailbox.invalid/wait", {
          signal,
        });
        await env.BUS.getByName(key).wait(ms, cancellation, revision);
      },
    };
    try {
      const db = d1(env.DB);
      return await handler(
        request,
        tokens,
        (author) =>
          createApi({
            db,
            bus,
            models: cloudModels(env.AI, env),
            author,
          }),
        db,
      );
    } catch {
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },
};
