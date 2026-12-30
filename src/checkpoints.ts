import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ImportOptions = {
  project: string;
  harness: string;
  sessionId?: string;
  dryRun: boolean;
  checkpointDb?: string;
  checkpointDir?: string;
};

export type Position = {
  offset: number;
  rows: number;
  line: number;
  sessionId?: string;
};

function identity(path: string) {
  const stat = statSync(path, { bigint: true });
  return [
    realpathSync(path),
    String(stat.dev),
    String(stat.ino),
    String(stat.birthtimeNs),
  ];
}

export function checkpoint(options: ImportOptions, path: string) {
  if (
    !options.checkpointDb ||
    options.checkpointDb === ":memory:" ||
    options.dryRun
  )
    return;
  const dir =
    options.checkpointDir ?? join(homedir(), ".philotic", "checkpoints");
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        1,
        identity(options.checkpointDb),
        options.project,
        options.harness,
        options.sessionId,
        path,
      ]),
    )
    .digest("hex");
  const file = join(dir, key + ".json");
  return {
    read(): Record<string, unknown> {
      try {
        return JSON.parse(readFileSync(file, "utf8")) ?? {};
      } catch {
        return {};
      } // A missing or damaged cursor costs a replay, not evidence.
    },
    save(data: object) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = file + "." + randomUUID();
      writeFileSync(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    },
  };
}

export type CursorStore = ReturnType<typeof checkpoint>;
type FileInfo = {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
};

export function fileVersion(info: FileInfo) {
  return {
    file: [info.dev, info.ino, info.birthtimeNs].join(":"),
    change: String(info.ctimeNs),
    size: Number(info.size),
  };
}

export function restoreCursor(
  store: CursorStore,
  version: ReturnType<typeof fileVersion>,
) {
  const p = store?.read();
  if (
    !p ||
    p.file !== version.file ||
    typeof p.hash !== "string" ||
    !/^[0-9a-f]{64}$/.test(p.hash) ||
    typeof p.offset !== "number" ||
    !Number.isSafeInteger(p.offset) ||
    p.offset <= 0 ||
    p.offset > version.size ||
    typeof p.rows !== "number" ||
    !Number.isSafeInteger(p.rows) ||
    p.rows < 0 ||
    typeof p.line !== "number" ||
    !Number.isSafeInteger(p.line) ||
    p.line < p.rows ||
    (p.sessionId !== undefined &&
      (typeof p.sessionId !== "string" || !/^[\w:.-]{1,64}$/.test(p.sessionId)))
  )
    return;
  return {
    offset: p.offset,
    rows: p.rows,
    line: p.line,
    sessionId: p.sessionId,
    hash: p.hash,
    unterminated: p.unterminated === true,
    unchanged: p.change === version.change && p.offset === version.size,
  };
}
