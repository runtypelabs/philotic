import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { parse } from "jsonc-parser";
import { hooks } from "../src/hooks.js";
import { openDb } from "../src/storage.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "philotic-hooks-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    cli: join(home, "Developer's work", "cli.js"),
    dryRun: false,
    remove: false,
  };
}

for (const harness of ["claude", "codex"]) {
  test(
    harness +
      " hook: dry run, backup, preserve adjacent comments, uninstall, refuse edits",
    (t) => {
      const options = fixture(t);
      const config = join(
        options.home,
        harness === "claude" ? ".claude/settings.json" : ".codex/hooks.json",
      );
      const start =
        '{"other":true,"hooks":{"SessionEnd":[/* keep */ {"hooks":[{"command":"echo hi","type":"command"}]}]}}';
      mkdirSync(dirname(config), { recursive: true });
      writeFileSync(config, start);
      hooks(harness, { ...options, dryRun: true });
      const read = () => readFileSync(config, "utf8");
      assert.equal(read(), start);
      const installed = hooks(harness, options);
      assert.equal(readFileSync(installed.backup!, "utf8"), start);
      const managed = read();
      assert.equal(parse(managed).hooks.SessionEnd.length, 2);
      assert.ok(
        parse(managed).hooks.SessionEnd[0].hooks[0].command.endsWith(
          "hook " + harness,
        ),
      );
      assert.equal(hooks(harness, options).status, "unchanged");
      writeFileSync(
        config,
        managed.replace("hook " + harness, "hook different"),
      );
      assert.throws(
        () => hooks(harness, { ...options, remove: true }),
        /edited/,
      );
      writeFileSync(config, managed);
      hooks(harness, { ...options, remove: true });
      assert.equal(read(), start);
    },
  );

  test(
    harness +
      " hook removal preserves strict JSON after reordering and indentation",
    (t) => {
      const options = fixture(t);
      const ordinary = { hooks: [{ type: "command", command: "echo test" }] };
      for (const index of [0, 1, 2]) {
        const { config } = hooks(harness, options);
        const read = () => JSON.parse(readFileSync(config!, "utf8"));
        const managed = read().hooks.SessionEnd[0];
        const group = [ordinary, ordinary];
        group.splice(index, 0, managed);
        writeFileSync(
          config!,
          JSON.stringify({ hooks: { SessionEnd: group } }, null, 2).replaceAll(
            "},",
            "}  \n,",
          ),
        );
        assert.equal(hooks(harness, options).status, "unchanged");
        hooks(harness, { ...options, remove: true });
        assert.deepEqual(read().hooks.SessionEnd, [ordinary, ordinary]);
      }
    },
  );

  test(harness + " hook removal preserves comments around delimiters", (t) => {
    const options = fixture(t);
    for (const order of ["first", "last", "only"]) {
      const { config } = hooks(harness, options);
      const read = () => readFileSync(config!, "utf8");
      const group = JSON.stringify(parse(read()).hooks.SessionEnd[0]);
      const neighbor = '{"other":true}';
      const separator = " /* before, */ ,  // after,\n";
      const items =
        order === "first"
          ? group + separator + neighbor
          : order === "last"
            ? neighbor + separator + group
            : group + separator;
      writeFileSync(config!, '{"hooks":{"SessionEnd":[' + items + "]}}");
      hooks(harness, { ...options, remove: true });
      assert.equal(
        read(),
        '{"hooks":{"SessionEnd":[' +
          (order === "last" ? neighbor : "") +
          " /* before, */   // after,\n" +
          (order === "first" ? neighbor : "") +
          "]}}",
      );
    }
  });

  test(
    harness +
      " SessionEnd only imports owned native transcripts into local storage when enabled",
    async (t) => {
      const { home } = fixture(t);
      const id = "session-123";
      const file = join(
        home,
        harness === "claude"
          ? ".claude/projects/demo/session-123.jsonl"
          : ".codex/sessions/2026/12/29/rollout-2026-12-29-session-123.jsonl",
      );
      const db = join(home, "test.sqlite");
      mkdirSync(dirname(file), { recursive: true });
      const text = JSON.stringify({
        role: "user",
        content: "private-text",
        origin: "human",
      });
      writeFileSync(file, text + "\n");
      const outside = join(home, basename(file));
      const homeAlias = join(home, "alias");
      symlinkSync(home, homeAlias, "dir");
      const viaLink = join(dirname(dirname(file)), "linked");
      symlinkSync(dirname(file), viaLink, "dir");
      writeFileSync(outside, text);
      const invoke = (
        overrides: Record<string, string> = {},
        env: Record<string, string> = {},
      ) => {
        const result = spawnSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--import",
            "tsx",
            "src/cli.ts",
            "hook",
            harness,
          ],
          {
            encoding: "utf8",
            input: JSON.stringify({
              session_id: id,
              transcript_path: file,
              hook_event_name: "SessionEnd",
              ...overrides,
            }),
            env: {
              PATH: process.env.PATH,
              HOME: home,
              PHILOTIC_DB: db,
              PHILOTIC_PROJECT: "demo",
              PHILOTIC_CAPTURE: "1",
              ...env,
            },
          },
        );
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout + result.stderr, "");
      };
      invoke({}, { PHILOTIC_CAPTURE: "0" });
      invoke({}, { PHILOTIC_URL: "https://example.invalid" });
      invoke({}, { PHILOTIC_URL: "" });
      invoke({ hook_event_name: "Stop" });
      invoke({ session_id: "wrong" });
      invoke({ transcript_path: outside });
      invoke(
        {
          transcript_path: join(
            homeAlias,
            relative(home, viaLink),
            basename(file),
          ),
        },
        { HOME: homeAlias },
      );
      assert.equal(existsSync(db), false);
      invoke({ transcript_path: realpathSync(file) }, { HOME: homeAlias });
      assert.equal(existsSync(db), true);
      invoke();
      assert.equal(
        readdirSync(join(home, ".philotic", "checkpoints")).length,
        1,
      );
      const store = openDb(db);
      try {
        const rows = await store.all(
          "SELECT sessionId,project,body,origin,visibility FROM docs",
        );
        assert.deepEqual(
          rows.map((row) => ({ ...row })),
          [
            {
              sessionId: id,
              project: "demo",
              body: "private-text",
              origin: "unknown",
              visibility: "private",
            },
          ],
        );
      } finally {
        store.close();
      }
    },
  );
}

test("unmanaged, ambiguous and symlinked config files remain untouched", (t) => {
  const opts = fixture(t);
  const config = join(opts.home, ".claude", "settings.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, '{"hooks":{},"hooks":{}}');
  assert.throws(() => hooks("claude", opts), /Ambiguous/);
  rmSync(config);
  symlinkSync(join(opts.home, "missing"), config);
  assert.throws(() => hooks("claude", opts), /regular file/);
});
