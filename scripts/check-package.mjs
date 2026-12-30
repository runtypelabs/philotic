// Exercise the actual npm archive, never the checkout's dependency graph or HOME.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const temp = mkdtempSync(join(tmpdir(), "philotic-pkg-"));
const env = {
  HOME: temp,
  PATH: process.env.PATH,
  USERPROFILE: temp,
  npm_config_userconfig: join(temp, ".npmrc"),
  npm_config_registry: "https://registry.npmjs.org/",
  npm_config_update_notifier: "false",
};
const run = (file, args, cwd = temp) =>
  execFileSync(file, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 180000,
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
try {
  const args = process.argv.slice(2);
  assert(
    args.length === 0 || (args.length === 1 && args[0] === "--keep"),
    "Usage: check-package.mjs [--keep]",
  );
  const [packed] = JSON.parse(
    run(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", temp],
      root,
    ),
  );
  assert.equal(packed.name, manifest.name);
  assert.equal(packed.version, manifest.version);
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.publishConfig.access, "public");
  assert.equal(manifest.name, "@runtypelabs/philotic");
  assert.equal(manifest.bin.philotic, "dist/cli.js");
  assert(!manifest.private);
  const expected = [
    "LICENSE",
    "README.md",
    "package.json",
    "skills/philotic/SKILL.md",
    ...readdirSync(join(root, "src"))
      .filter((n) => n.endsWith(".ts"))
      .map((n) => "dist/" + n.replace(/\.ts$/, ".js")),
    ...readdirSync(join(root, "migrations"))
      .filter((n) => /^\d{4}\.sql$/.test(n))
      .map((n) => "migrations/" + n),
  ];
  assert.deepEqual(
    packed.files.map((f) => f.path).sort(),
    expected.sort(),
    "Unexpected or missing file in npm archive",
  );
  const tarball = join(temp, packed.filename);
  writeFileSync(join(temp, "package.json"), '{"private":true}');
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-package-lock",
    "--no-audit",
    "--no-fund",
    tarball,
  ]);
  const cli = (...args) =>
    run(join(temp, "node_modules", ".bin", "philotic"), args);
  assert.equal(cli("--version"), manifest.version);
  const registrations = JSON.parse(cli("install", "all", "--dry-run"));
  assert.deepEqual(registrations.map((r) => r.harness).sort(), [
    "claude",
    "codex",
    "opencode",
    "pi",
  ]);
  assert(!existsSync(join(temp, ".philotic")));
  const db = join(temp, "check.sqlite");
  const call = (tool, input) =>
    JSON.parse(
      cli(
        "call",
        tool,
        JSON.stringify(input),
        "--db",
        db,
        "--project",
        "package-test",
      ),
    );
  const saved = call("remember", { title: "Smoke", body: "oranges" });
  assert.ok(saved.id);
  assert.equal(
    call("find", { kind: "memory", query: "oranges" })[0].id,
    saved.id,
  );
  assert.equal(JSON.parse(cli("install", "codex"))[0].status, "install");
  assert.ok(
    existsSync(join(temp, ".agents", "skills", "philotic", "SKILL.md")),
  );
  cli("install", "codex", "--remove");
  assert(!existsSync(join(temp, ".agents", "skills", "philotic", "SKILL.md")));
  run("npm", [
    "publish",
    tarball,
    "--access",
    "public",
    "--dry-run",
    "--ignore-scripts",
    "--loglevel=error",
  ]);
  console.log(
    packed.id,
    packed.files.length,
    "files,",
    packed.size,
    "bytes",
    packed.integrity,
  );
  if (args.length) {
    mkdirSync(join(root, "release"), { recursive: true });
    const dest = join(root, "release", packed.filename);
    copyFileSync(tarball, dest, constants.COPYFILE_EXCL);
    console.log("Checked tarball:", dest);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
