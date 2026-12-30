import { strict as assert } from "node:assert";
import { test } from "node:test";
import { localModels, cloudModels } from "../src/models.js";

test("model-free path requires no configuration and makes no requests", (t) => {
  const http = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected fetch");
  });
  assert.deepEqual(localModels({}), {});
  assert.deepEqual(
    localModels({ PHILOTIC_OLLAMA: "https://example.invalid" }),
    {},
  );
  assert.equal(http.mock.callCount(), 0);
});

test("local inference rejects network destinations and hosted model tags", () => {
  for (const url of [
    "https://example.com",
    "http://localhost.example.com",
    "http://localhost@host",
    "file://127.0.0.1",
    "http://localhost/path",
    "http://[::ffff:127.0.0.1]",
  ]) {
    assert.throws(
      () => localModels({ PHILOTIC_OLLAMA: url, PHILOTIC_MODEL: "qwen3" }),
      /loopback/,
    );
  }
  for (const model of ["foo:cloud", "foo:7b-cloud", "foo-cloud:4b"]) {
    assert.throws(() => localModels({ PHILOTIC_MODEL: model }), /Cloud models/);
  }
});

test("Ollama does not follow redirects or expose provider errors", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.toString(), "http://127.0.0.1:7000/api/generate");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    return new Response("private prompt", { status: 302 });
  });
  const m = localModels({
    PHILOTIC_OLLAMA: "http://localhost:7000",
    PHILOTIC_MODEL: "qwen3",
  });
  assert.equal(m.embed, undefined);
  await assert.rejects(m.generate!("hello"), {
    message: "Local Ollama generate failed (HTTP 302)",
  });
});

test("local responses are nonstreaming; embeddings preserve input order across batches", async (t) => {
  const http = t.mock.method(
    globalThis,
    "fetch",
    async (url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.pathname === "/api/generate") {
        assert.equal(body.options.num_predict, 1024);
        assert.equal(body.stream, false);
        assert.equal(body.model, "qwen3");
        return Response.json({ response: '{"yes":true}' });
      }
      assert.equal(body.model, "embeddinggemma");
      assert.equal(url.pathname, "/api/embed");
      assert.ok(body.input.length <= 16);
      return Response.json({
        embeddings: body.input.map((x: string) => [Number(x)]),
      });
    },
  );
  const m = localModels({
    PHILOTIC_MODEL: "qwen3",
    PHILOTIC_EMBED_MODEL: "embeddinggemma",
  });
  assert.equal(await m.generate!("hello"), '{"yes":true}');
  const inputs = Array.from({ length: 49 }, (_, i) => String(i));
  assert.deepEqual(
    await m.embed!(inputs),
    inputs.map((x) => [Number(x)]),
  );
  await assert.rejects(m.generate!("a".repeat(64_001)), /prompt exceeds/);
  await assert.rejects(m.embed!(Array(65).fill("test")), /64 embedding/);
  assert.equal(http.mock.callCount(), 5);
});

test("Workers AI invokes bounded DeepSeek and BGE models only on demand", async () => {
  const names: string[] = [];
  const ai = {
    async run(name: string, input: any, opts: { signal: AbortSignal }) {
      names.push(name);
      assert.ok(opts.signal);
      if (name.startsWith("@cf/deepseek-ai/")) {
        assert.equal(input.reasoning_effort, "none");
        assert.equal(input.max_completion_tokens, 1024);
        assert.equal(input.messages[0].content, "hello");
        return { choices: [{ message: { content: " hi " } }] };
      }
      assert.equal(input.pooling, "cls");
      return { data: [[0.2, 0.3]] };
    },
  } as unknown as Ai;
  const m = cloudModels(ai);
  assert.equal(names.length, 0);
  assert.equal(await m.generate!("hello"), "hi");
  assert.deepEqual(await m.embed!(["hello"]), [[0.2, 0.3]]);
  assert.deepEqual(names, [
    "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    "@cf/baai/bge-small-en-v1.5",
  ]);
});

test("invalid model data does not silently enter ranking", async () => {
  const ai = {
    async run() {
      return { data: [[2], [1, 2]] };
    },
  } as unknown as Ai;
  const m = cloudModels(ai);
  await assert.rejects(m.generate!("hello"), /no text/);
  await assert.rejects(m.embed!(["one"]), /count mismatch/);
  await assert.rejects(m.embed!(["one", "two"]), /Invalid embedding/);
});

test("invalid PHILOTIC_OLLAMA syntax reports loopback validation error and cloudModels honors overrides", async () => {
  assert.throws(
    () =>
      localModels({
        PHILOTIC_OLLAMA: "not a url",
        PHILOTIC_MODEL: "qwen3",
      }),
    /loopback/,
  );
  const seen: string[] = [];
  const ai = {
    async run(name: string) {
      seen.push(name);
      return name.includes("embed") ? { data: [[0.5]] } : { response: "ok" };
    },
  } as unknown as Ai;
  const m = cloudModels(ai, {
    PHILOTIC_CLOUD_MODEL: "@cf/custom/text",
    PHILOTIC_CLOUD_EMBED_MODEL: "@cf/custom/embed",
  });
  assert.equal(await m.generate!("hi"), "ok");
  assert.deepEqual(await m.embed!(["hi"]), [[0.5]]);
  assert.deepEqual(seen, ["@cf/custom/text", "@cf/custom/embed"]);
});
