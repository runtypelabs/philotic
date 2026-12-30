import { JSONParser } from "@streamparser/json";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { open } from "node:fs/promises";
import {
  checkpoint,
  fileVersion,
  restoreCursor,
  type ImportOptions,
  type Position,
  type CursorStore,
} from "./checkpoints.js";
import type { Api } from "./types.js";

type Row = Record<string, unknown>;
interface Block {
  role: string;
  body: string;
}

function object(input: unknown): Row {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Row)
    : {};
}

function str(input: unknown): string {
  return typeof input === "string" ? input : "";
}

function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function parseLine(bytes: Buffer, line: number): Row | undefined {
  const text = bytes.toString("utf8");
  if (!text.trim()) return;
  try {
    return object(JSON.parse(text));
  } catch {
    throw new Error(
      "Invalid JSON at line " +
        line +
        ". Earlier records may have been imported.",
    );
  }
}

type Progress = { rows: number; sessionId?: string; save?: () => void };

async function* lines(path: string, store: CursorStore, progress: Progress) {
  const file = path === "-" ? undefined : await open(path, "r");
  try {
    const version = file
      ? fileVersion(await file.stat({ bigint: true }))
      : undefined;
    let hash = createHash("sha256");
    let offset = 0,
      line = 0;
    const cursor = version && restoreCursor(store, version);
    if (cursor?.unchanged) {
      progress.rows = cursor.rows;
      return;
    }
    if (cursor && file) {
      // Verify every committed byte in native code before seeking through a changed file.
      // Merely checking its tail can miss an in-place edit followed by an append.
      for await (const bytes of file.createReadStream({
        start: 0,
        end: cursor.offset - 1,
        autoClose: false,
      }))
        hash.update(bytes);
      const firstNewByte = Buffer.alloc(1);
      if (cursor.unterminated)
        await file.read(firstNewByte, 0, 1, cursor.offset);
      const boundary =
        !cursor.unterminated ||
        cursor.offset === version?.size ||
        [10, 13].includes(firstNewByte[0]);
      if (boundary && hash.copy().digest("hex") === cursor.hash) {
        offset = cursor.offset;
        line = cursor.line - (cursor.unterminated ? 1 : 0);
        progress.rows = cursor.rows;
        progress.sessionId = cursor.sessionId;
      } else hash = createHash("sha256");
    }
    if (version && offset === version.size) return;
    const stream =
      file && version
        ? file.createReadStream({
            start: offset,
            end: version.size - 1,
            autoClose: false,
          })
        : process.stdin;
    function advance(raw: Buffer, unterminated = false) {
      if (!store || !version) return;
      hash.update(raw);
      offset += raw.byteLength;
      const position: Position = {
        offset,
        rows: progress.rows,
        line,
        sessionId: progress.sessionId,
      };
      progress.save = () =>
        store.save({
          ...version,
          ...position,
          unterminated,
          hash: hash.copy().digest("hex"),
        });
    }
    let remainder: Buffer[] = [];
    for await (const bytes of stream) {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      let start = 0;
      while (start < buf.length) {
        const nl = buf.indexOf(10, start);
        if (nl === -1) {
          remainder.push(buf.subarray(start));
          break;
        }
        const fragment = buf.subarray(start, nl + 1);
        const raw = remainder.length
          ? Buffer.concat([...remainder, fragment])
          : fragment;
        remainder = [];
        const row = parseLine(raw, ++line);
        if (row) yield row;
        // The consumer has now handled every chunk of this row. A partial batch
        // can commit only the preceding complete rows.
        advance(raw);
        start = nl + 1;
      }
    }
    if (remainder.length) {
      const raw = Buffer.concat(remainder);
      const row = parseLine(raw, ++line);
      if (row) yield row;
      advance(raw, true);
    }
  } finally {
    await file?.close();
  }
}

async function* openCodeExport(path: string) {
  const pending: Row[] = [];
  const parser = new JSONParser({
    paths: ["$.info.id", "$.messages.*"],
    keepStack: false,
    stringBufferSize: 65536,
  });
  parser.onValue = ({ key, value }) => {
    pending.push(key === "id" ? { type: "session", id: value } : object(value));
  };
  parser.onError = () => {
    throw new Error(
      "Invalid OpenCode JSON export. Earlier records may have been imported.",
    );
  };
  const input = path === "-" ? process.stdin : createReadStream(path);
  try {
    for await (const bytes of input) {
      parser.write(bytes);
      yield* pending;
      pending.length = 0;
    }
    if (!parser.isEnded) parser.end();
    yield* pending;
    pending.length = 0;
  } finally {
    if (input !== process.stdin) input.destroy();
  }
}

function dateOf(...candidates: unknown[]) {
  for (const candidate of candidates) {
    if (typeof candidate !== "number" && typeof candidate !== "string")
      continue;
    const date = new Date(candidate);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
}

const hidden =
  /^(reasoning|thinking|redacted_thinking|analysis|reasoning_content|encrypted_content|thought|thoughtSignature|thinkingSignature)$/i;
function privateBlock(row: Row) {
  return (
    hidden.test(str(row.type)) ||
    hidden.test(str(row.role)) ||
    row.channel === "analysis" ||
    row.thought === true
  );
}

function toolData(name: unknown, callId: unknown, data: unknown) {
  return JSON.stringify({ name, callId, data }, (key, value) => {
    if (hidden.test(key) || privateBlock(object(value))) return undefined;
    if (
      ["image", "input_image", "audio", "file"].includes(
        str(object(value).type),
      )
    )
      return "[attachment]";
    return value;
  });
}

function* blockParts(message: Row, role: string): Generator<Block> {
  const type = str(message.type);
  const name = message.name ?? message.tool ?? message.toolName;
  const callId =
    message.call_id ??
    message.callID ??
    message.tool_use_id ??
    message.toolCallId ??
    message.id;
  if (privateBlock(message)) return;
  if (
    [
      "tool_use",
      "toolCall",
      "function_call",
      "custom_tool_call",
      "tool",
      "shell",
    ].includes(type)
  ) {
    const state = object(message.state);
    const input =
      message.input ?? message.arguments ?? message.command ?? state.input;
    const output =
      state.output ?? state.content ?? state.error ?? message.output;
    if (input !== undefined)
      yield { role: "tool_call", body: toolData(name, callId, input) };
    if (output !== undefined)
      yield { role: "tool_result", body: toolData(name, callId, output) };
    return;
  }
  if (
    [
      "tool_result",
      "toolResult",
      "function_call_output",
      "custom_tool_call_output",
    ].includes(type) ||
    role === "toolResult" ||
    role === "tool"
  ) {
    yield {
      role: "tool_result",
      body: toolData(
        name,
        callId,
        message.output ?? message.content ?? message.body,
      ),
    };
    return;
  }
  const body = message.content ?? message.parts ?? message.text ?? message.body;
  if (typeof body === "string") yield { role, body };
  else if (Array.isArray(body)) {
    for (const part of body) {
      if (typeof part === "string") yield { role, body: part };
      else {
        const block = object(part);
        if (
          [
            "text",
            "input_text",
            "output_text",
            "tool_use",
            "toolCall",
            "tool",
            "tool_result",
            "toolResult",
            "function_call",
            "function_call_output",
          ].includes(str(block.type))
        ) {
          yield* blockParts(block, role);
        }
      }
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fn = object(object(call).function);
      yield {
        role: "tool_call",
        body: toolData(fn.name, object(call).id, fn.arguments),
      };
    }
  }
}

function normalize(row: Row) {
  const payload = object(row.payload);
  const message =
    row.type === "response_item"
      ? payload
      : row.message
        ? object(row.message)
        : row;
  const info = object(row.info);
  const role = str(message.role) || str(info.role) || str(message.type);
  const id =
    row.type === "session_meta"
      ? payload.id
      : row.type === "session"
        ? row.id
        : (row.sessionId ?? row.sessionID ?? row.session_id ?? info.sessionID);
  const timestamp = dateOf(
    row.timestamp,
    message.timestamp,
    row.createdAt,
    row.ts,
    object(info.time).created,
    object(row.time).created,
  );
  const blocks =
    privateBlock(row) || privateBlock(info) || row.type === "event_msg"
      ? []
      : blockParts(
          message,
          [
            "assistant",
            "user",
            "system",
            "developer",
            "tool",
            "toolResult",
            "tool_result",
            "tool_call",
          ].includes(role)
            ? role
            : "unknown",
        );
  return { id: str(id), timestamp, blocks };
}

// Defense in depth only. Tool arguments and output can include arbitrary confidential data.
export function scrub(text: string) {
  return text
    .replace(
      /<(think|thinking|analysis|reasoning)>[\s\S]*?(?:<\/\1>|$)/gi,
      "[private block]",
    )
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
      "[redacted-key]",
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{24,}|github_pat_[A-Za-z0-9_]{24,})\b/g,
      "[redacted-token]",
    )
    .replace(
      /\b(?:A(?:KIA|SIA)[0-9A-Z]{16}|xox[baprs]-[\w-]{8,}|AIza[\w-]{32,}|npm_[a-zA-Z0-9]{20,}|pypi-[\w-]{20,}|[spr]k_(?:live|test)_[a-zA-Z0-9]{12,}|whsec_[\w-]{16,}|eyJ[\w-]{4,}\.[\w-]{5,}\.[\w-]{4,})(?![\w-])/g,
      "[redacted-token]",
    )
    .replace(
      /(\b[a-z][a-z0-9+.-]{1,24}:\/\/)[^\/\s@"'<>]+:[^\/\s@"'<>]*@/gi,
      "$1[redacted]@",
    )
    .replace(/(\bbasic\s+)[a-zA-Z0-9+/]{12,}={0,2}/gi, "$1[redacted]")
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[redacted]")
    .replace(
      /(\b(?:[\w-]{1,64}[_-])?(?:api[_-]?key|secret[_-]?access[_-]?key|token|secret|password|passwd|authorization)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?:bearer\s+)?[^\s"',;\\}]+/gi,
      "$1[redacted]",
    )
    .replace(/\0/g, "\\u0000");
}

function* chunks(text: string) {
  const utf8 = Buffer.from(text);
  for (let offset = 0; offset < utf8.length;) {
    let end = Math.min(offset + 60000, utf8.length);
    while (end < utf8.length && (utf8[end] & 0xc0) === 0x80) end--;
    // Control characters expand up to sixfold as JSON escapes.
    if (
      end - offset > 45000 &&
      Buffer.byteLength(JSON.stringify(utf8.toString("utf8", offset, end))) >
        280000
    ) {
      end = offset + 45000;
      while ((utf8[end] & 0xc0) === 0x80) end--;
    }
    yield utf8.toString("utf8", offset, end);
    offset = end;
  }
}

export async function importFile(
  api: Api,
  path: string,
  options: ImportOptions,
) {
  const { harness, project, dryRun } = options;
  if (!project.trim() || !harness.trim())
    throw new Error("An import requires a project and harness.");
  const openCode = harness === "opencode" && !path.endsWith(".jsonl");
  const progress: Progress = { rows: 0, sessionId: options.sessionId };
  const store = path === "-" ? undefined : checkpoint(options, resolve(path));
  const source = openCode ? openCodeExport(path) : lines(path, store, progress);
  const stats = {
    dryRun,
    rows: 0,
    blocks: 0,
    chunks: 0,
    redacted: 0,
    submitted: 0,
    batches: 0,
  };
  let pending: Row[] = [];
  let bytes = 2;
  let snapshot: CursorStore;
  let previous: Set<string> | undefined;
  const current: string[] = [];
  async function flush() {
    if (!pending.length) return;
    await api.call("recordBatch", { project, records: pending });
    stats.batches++;
    stats.submitted += pending.length;
    pending = [];
    bytes = 2;
    progress.save?.();
  }
  for await (const row of source) {
    stats.rows++;
    progress.rows++;
    const { id, timestamp, blocks } = normalize(row);
    if (id && !options.sessionId)
      progress.sessionId = /^[\w:.-]{1,64}$/.test(id)
        ? id
        : digest(harness, id);
    let part = 0;
    for (const block of blocks) {
      if (!block.body.trim()) continue;
      if (path === "-" && !progress.sessionId)
        throw new Error(
          "Stdin imports require an embedded session ID or --session-id.",
        );
      const sessionId = (progress.sessionId ||= digest(harness, resolve(path)));
      if (openCode && !snapshot && options.checkpointDb && !dryRun) {
        snapshot = store ?? checkpoint({ ...options, sessionId }, "stdin");
        const saved = snapshot?.read().ids;
        if (Array.isArray(saved)) previous = new Set(saved);
      }
      stats.blocks++;
      const text = scrub(block.body);
      if (text !== block.body) stats.redacted++;
      let index = 0;
      for (const body of chunks(text)) {
        const sourceId = digest(
          harness,
          sessionId,
          harness === "opencode"
            ? str(row.id) || str(object(row.info).id) || progress.rows
            : progress.rows,
          part,
          index++,
          body,
        );
        stats.chunks++;
        if (dryRun) continue;
        if (snapshot) {
          current.push(sourceId);
          if (previous?.has(sourceId)) continue;
        }
        const record = {
          harness,
          sessionId,
          sourceId,
          role: block.role,
          body,
          ...(timestamp ? { createdAt: timestamp } : {}),
        };
        const size = Buffer.byteLength(JSON.stringify(record)) + 1;
        if (pending.length === 64 || bytes + size > 300 * 1024) await flush();
        pending.push(record);
        bytes += size;
      }
      part++;
    }
  }
  if (!stats.blocks && progress.rows === stats.rows)
    throw new Error(
      "No supported transcript records. Check the harness and file format.",
    );
  if (pending.length) await flush();
  else if (stats.rows) progress.save?.();
  snapshot?.save({ ids: current });
  return stats;
}
