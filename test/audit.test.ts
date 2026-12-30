import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../src/audit.js";

const empty = {
  version: "0.2.0",
  exported_at: "2026-12-29",
  sessions: null,
  prompts: null,
  observations: [],
};
const row = {
  id: 1,
  scope: "project",
  session_id: "private-session",
  type: "manual",
  title: "private-title",
  content: "private-content",
  topic_key: "private-topic",
  sync_id: "private-id",
};

function check(raw: string) {
  const dir = mkdtempSync(join(tmpdir(), "philotic-audit-"));
  const path = join(dir, "test.json");
  try {
    writeFileSync(path, raw);
    return audit(path);
  } finally {
    assert.equal(readFileSync(path, "utf8"), raw);
    rmSync(dir, { force: true, recursive: true });
  }
}

test("empty 3.7 direct export has null sessions and prompts", () => {
  const result = check(JSON.stringify(empty));
  assert.equal(result.observations, 0);
  assert.equal(result.sessions, 0);
  assert.equal(result.prompts, 0);
});

test("private export audit identifies data requiring manual review without printing any content", () => {
  const result = check(
    JSON.stringify({
      ...empty,
      sessions: [{ id: "private-session", project: "private-project" }],
      observations: [
        row,
        {
          ...row,
          id: 2,
          revision_count: 3,
          pinned: true,
          type: "session_summary",
        },
        { ...row, id: 3, sync_id: "old", superseded_by_sync_id: "missing" },
        { ...row, id: 4, sync_id: "deleted", deleted_at: "2026-01-01" },
        {
          ...row,
          id: 5,
          sync_id: "",
          scope: "personal",
          session_id: "missing",
        },
        { ...row, id: 6, sync_id: "mismatch", project: "private-other" },
      ],
      prompts: [{ sync_id: "private-prompt", session_id: "private-session" }],
      prompt_tombstones: [{ sync_id: "private-prompt" }],
      relations: [
        { source_id: "old", target_id: "private-id" },
        { source_id: "old", target_id: "missing" },
      ],
    }),
  );
  assert.ok(!JSON.stringify(result).includes("private"));
  for (const [flag, count] of Object.entries(result.observationFlags))
    assert.equal(count, 1, flag);
  assert.equal(result.tombstonedPromptsPresent, 1);
  assert.equal(result.unresolvedRelations, 1);
  assert.equal(result.unresolvedSuccessors, 1);
});

test("invalid and unrecognized files fail closed without echoing input", () => {
  assert.throws(() => check("private-unparseable"), {
    message: "Cannot read Engram JSON export",
  });
  for (const invalid of [
    { version: "private-unknown" },
    { observations: [{ ...row, id: "private-id" }] },
    { prompts: "private-json" },
  ]) {
    assert.throws(() => check(JSON.stringify({ ...empty, ...invalid })), {
      message: "Expected an Engram direct JSON export, format 0.2.0",
    });
  }
});
