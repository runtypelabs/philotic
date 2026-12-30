# Run without AI, on a laptop or with Workers AI

## No model

Leave `PHILOTIC_MODEL` and `PHILOTIC_EMBED_MODEL` unset. Literal and full-text search do not call a model, even when one is available. The local server does not pull models or fall back to a hosted provider. For offline use, install the package and its dependencies before disconnecting.

## Local inference with Ollama

Download the models once while online. For example, use [Qwen 3.5 4B](https://ollama.com/library/qwen3.5:4b) for decisions and the operator, and [EmbeddingGemma](https://ollama.com/library/embeddinggemma) for vector comparisons:

```sh
ollama pull qwen3.5:4b
ollama pull embeddinggemma
ollama list
```

Restart the Ollama **server** in [local-only mode](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features). If the desktop app is already running, quit it before starting the daemon manually:

```sh
OLLAMA_NO_CLOUD=1 ollama serve
```

In a second terminal, set the model tags before starting Philotic. Use the exact names from `ollama list`:

```sh
export PHILOTIC_MODEL=qwen3.5:4b
export PHILOTIC_EMBED_MODEL=embeddinggemma
export PHILOTIC_OLLAMA=http://127.0.0.1:11434
```

Start the [local server](../README.md) from that terminal. For stdio MCP, pass those variables to the process that runs Philotic. Set only the embedding model for embedding-only retrieval, or only the text model for decision search without vectors.

`PHILOTIC_OLLAMA` is optional. The default is the loopback address above. The adapter accepts only an HTTP(S) origin on 127.0.0.1, localhost or ::1. It refuses redirects. Inside a container, loopback means the container's own network namespace. Run both processes in the same network namespace or use the native local server instead.

The text model must follow JSON instructions. Embeddings use Ollama's [batch endpoint](https://docs.ollama.com/api/embed). If a small model misses context, inspect the source records with literal search. A decision is a search hint, not a fact.

For an offline workflow, the **calling harness** must also use a local model. A remote coding agent can send retrieved text to its own provider independently of Philotic.

## Workers AI

A Worker with an `AI` binding uses [DeepSeek V4.1 Flash 1017](https://developers.cloudflare.com/workers-ai/models/deepseek-v4.1-flash-1017/) for text and [BGE Small English v1.5](https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/) with CLS pooling for embeddings. DeepSeek requires a paid Workers plan or eligible prepaid AI Gateway credits. Model-assisted requests send the question and selected excerpts to Workers AI. They incur inference charges.

| Limit      | Per request to a provider                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------- |
| Text input | 64,000 characters maximum                                                                       |
| Generation | 1,024 output tokens, thinking off                                                               |
| Embeddings | Up to 64 inputs, split into batches of 16. Each input uses the first 1,024 Unicode code points. |
| Deadline   | 60 seconds per generation or embedding batch                                                    |

One search may issue multiple requests. The model's context window or tokenizer can impose tighter limits.

### Worker model overrides

The Worker accepts non-secret bindings `PHILOTIC_CLOUD_MODEL` and `PHILOTIC_CLOUD_EMBED_MODEL`. The defaults are `@cf/deepseek-ai/deepseek-v4.1-flash-1017` and `@cf/baai/bge-small-en-v1.5`. A replacement must accept the same inputs and return compatible completions or vectors. This does not configure a local server. Test replacements on synthetic records first.
