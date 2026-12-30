import type { Models } from "./types.js";

const MAX_OUTPUT_TOKENS = 1024;
const DEADLINE_MS = 60_000;

function promptInput(prompt: string) {
  if (prompt.length > 64_000)
    throw new Error("Model prompt exceeds 64,000 characters");
  return prompt;
}

function answer(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Model returned no text");
  return value.trim();
}

async function batches(
  texts: string[],
  request: (input: string[]) => Promise<unknown>,
): Promise<number[][]> {
  if (texts.length > 64)
    throw new Error("Expected at most 64 embedding inputs");
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 16) {
    const input = texts
      .slice(i, i + 16)
      .map((t) => Array.from(t.slice(0, 2048)).slice(0, 1024).join(""));
    const data = await request(input);
    if (!Array.isArray(data) || data.length !== input.length)
      throw new Error("Embedding count mismatch");
    for (const vector of data) {
      if (
        !Array.isArray(vector) ||
        !vector.length ||
        (vectors.length && vectors[0]!.length !== vector.length) ||
        !vector.every(Number.isFinite)
      )
        throw new Error("Invalid embedding vector");
      vectors.push(vector);
    }
  }
  return vectors;
}

export function localModels(env: Record<string, string | undefined>): Models {
  const model = env.PHILOTIC_MODEL?.trim();
  const embed = env.PHILOTIC_EMBED_MODEL?.trim();
  if (!model && !embed) return {};
  if (
    [model, embed].some(
      (name) => name && /(?:[:\-]cloud)(?:$|[:\-])/i.test(name),
    )
  )
    throw new Error("Cloud models are disabled for local inference");
  let base: URL;
  try {
    base = new URL(env.PHILOTIC_OLLAMA || "http://127.0.0.1:11434");
  } catch {
    throw new Error("PHILOTIC_OLLAMA must be a loopback HTTP(S) origin");
  }
  if (
    !["http:", "https:"].includes(base.protocol) ||
    !["127.0.0.1", "[::1]", "localhost"].includes(base.hostname) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  )
    throw new Error("PHILOTIC_OLLAMA must be a loopback HTTP(S) origin");
  if (base.hostname === "localhost") base.hostname = "127.0.0.1";

  async function post(path: string, body: Record<string, unknown>) {
    const result = await fetch(new URL("/api/" + path, base), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
    if (!result.ok)
      throw new Error(`Local Ollama ${path} failed (HTTP ${result.status})`);
    return (await result.json()) as Record<string, unknown>;
  }

  const models: Models = {};
  if (model)
    models.generate = async (prompt) => {
      const output = await post("generate", {
        model,
        prompt: promptInput(prompt),
        stream: false,
        think: false,
        options: { num_predict: MAX_OUTPUT_TOKENS, temperature: 0 },
      });
      return answer(output.response);
    };
  if (embed)
    models.embed = (texts) =>
      batches(
        texts,
        async (input) =>
          (await post("embed", { model: embed, input })).embeddings,
      );
  return models;
}

export function cloudModels(
  ai: Ai,
  env: {
    PHILOTIC_CLOUD_MODEL?: string;
    PHILOTIC_CLOUD_EMBED_MODEL?: string;
  } = {},
): Models {
  const textModel = (env.PHILOTIC_CLOUD_MODEL?.trim() ||
    "@cf/deepseek-ai/deepseek-v4.1-flash-1017") as Parameters<Ai["run"]>[0];
  const embedModel = (env.PHILOTIC_CLOUD_EMBED_MODEL?.trim() ||
    "@cf/baai/bge-small-en-v1.5") as Parameters<Ai["run"]>[0];
  return {
    async generate(prompt) {
      const output = await ai.run(
        textModel,
        {
          messages: [{ role: "user", content: promptInput(prompt) }],
          reasoning_effort: "none",
          max_completion_tokens: MAX_OUTPUT_TOKENS,
          temperature: 0,
          stream: false,
        },
        { signal: AbortSignal.timeout(DEADLINE_MS) },
      );
      const completion = output as {
        choices?: { message?: { content?: unknown } }[];
        response?: unknown;
      };
      return answer(
        completion.choices?.[0]?.message?.content ?? completion.response,
      );
    },
    embed: (texts) =>
      batches(texts, async (text) => {
        const output = await ai.run(
          embedModel,
          { text, pooling: "cls" },
          { signal: AbortSignal.timeout(DEADLINE_MS) },
        );
        return "data" in output ? output.data : undefined;
      }),
  };
}
