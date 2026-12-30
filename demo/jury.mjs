// A reproducible demonstration, not autonomous model output. Every juror has
// its own authenticated view. The viewer is an omniscient replay, not a client.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createApi } from "../dist/api.js";
import { memoryBus } from "../dist/bus.js";
import { openDb } from "../dist/storage.js";
import { SyncQueue } from "../dist/sync-queue.js";
import { syncIdentity, receiveSync } from "../dist/sync-receiver.js";

export const roles = [
  ["Foreperson", "Codex", "One fewer table to maintain."],
  ["Interface", "Claude", "No spinner on the happy path."],
  ["Infra", "Pi", "No polling loop to operate."],
  ["Mobile", "OpenCode", "Smaller footprint on disk."],
  ["Systems", "Claude", "One writer instead of two."],
  ["Test lab", "Codex", "The online smoke test passed."],
  ["Storage", "OpenCode", "Fewer index updates."],
  ["Reliability", "Pi", "What survives a restart?"],
  ["Support", "Codex", "No stuck queues to explain."],
  ["Privacy", "OpenCode", "Less metadata retained."],
  ["Backend", "Claude", "The endpoint accepts retries."],
  ["Release", "Pi", "All required checks are green."],
];
const objections = [
  "One accepted turn never arrived.",
  "“Saved” would be a false promise.",
  "An outage is not an empty queue.",
  "A tunnel is a network partition.",
  "An ack needs a durable write.",
  "The offline test is red.",
  "A saved body is not a pending send.",
  "We need a durable receipt.",
  "A missing turn looks like lost work.",
  "Withdrawals must survive reboot too.",
  "Idempotence cannot schedule a retry.",
  "Make reboot recovery a release gate.",
];
const approvals = [
  "We met the delivery contract.",
  "We can show “saved” after the commit.",
  "Restart picked up the pending send.",
  "My train can go through that tunnel.",
  "One transaction covers both writes.",
  "Two deliveries, one remote copy.",
  "We only need to queue the ID.",
  "One copy after replay. I withdraw my objection.",
  "Now there is a receipt to check.",
  "No second copy of the body on disk.",
  "The receiver deduplicated the retry.",
  "Keep the restart test in CI.",
];
const project = "jury-demo";

// The proposed alternative stores the note locally but schedules delivery only
// in RAM. Both variants restart SQLite. Neither ever makes a network request.
async function experiment(durable) {
  const dir = mkdtempSync(join(tmpdir(), "philotic-jury-"));
  const path = join(dir, "offline.sqlite");
  const remote = openDb(":memory:");
  let local = openDb(path);
  try {
    const identity = await syncIdentity(remote, "demo");
    const queue = new SyncQueue(local, project);
    if (durable) await queue.enable("https://demo.invalid", identity, false);
    const stored = await createApi({
      db: local,
      models: {},
      author: "local",
      bus: memoryBus(),
    }).call("record", {
      project,
      sessionId: "train",
      sourceId: "turn-1",
      role: "user",
      harness: "simulator",
      body: "Platform changed to six.",
    });
    const volatile = new Set();
    if (!durable) volatile.add(stored.id);
    local.close();
    local = undefined;
    volatile.clear(); // Process restart: no acknowledgement from the offline server.
    local = openDb(path);
    const reopened = new SyncQueue(local, project);
    const pin = await reopened.route();
    const events = pin ? await reopened.pending(pin, 32) : [];
    if (events.length) {
      const batch = {
        ...identity,
        deviceId: pin.deviceId,
        project,
        batchId: randomUUID(),
        events,
      };
      await reopened.markAttempt(pin, events);
      await receiveSync(remote, "demo", batch);
      await receiveSync(remote, "demo", batch); // Same request after a lost receipt.
      await reopened.acknowledge(pin, events);
    }
    const count = async (db) =>
      (await db.all("SELECT count(*) n FROM docs WHERE kind='transcript'"))[0]
        .n;
    return {
      local: await count(local),
      scheduled: events.length + volatile.size,
      remote: await count(remote),
    };
  } finally {
    local?.close();
    remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function deliberate(durable = false) {
  const db = openDb(":memory:");
  const bus = memoryBus();
  const seats = [];
  const frames = [];
  const calls = [];
  function show(seat, command, text, extra = {}) {
    frames.push({ seat, command, text, ...extra });
  }
  const client = (n) =>
    createApi({ db, bus, author: "juror-" + n, models: {} });
  async function call(n, tool, args = {}) {
    calls.push(tool);
    return seats[n - 1].api.call(tool, { project, ...args });
  }
  const sid = (n) => seats[n - 1].sessionId;
  try {
    for (const [i, [name, harness, opinion]] of roles.entries()) {
      const n = i + 1;
      const api = client(n);
      seats.push({ api });
      const { sessionId } = await call(n, "join", {
        name,
        harness,
        body: "Review offline delivery",
      });
      seats[i].sessionId = sessionId;
      const vote = n === 8 ? "hold" : "ship";
      show(n, "join · " + harness.toLowerCase(), opinion, { vote });
    }
    const thread = await call(1, "post", {
      sessionId: sid(1),
      title: "RFC 012",
      body: "Replace the SQLite outbox with an in-memory retry list.",
    });
    const claim = await call(1, "claim", { sessionId: sid(1), id: thread.id });
    const post = (n, body, evidence = []) =>
      call(n, "post", {
        sessionId: sid(n),
        parentId: thread.id,
        body,
        evidence,
      });
    const decision = await call(12, "remember", {
      sessionId: sid(12),
      visibility: "shared",
      title: "Delivery contract",
      body: "Every accepted turn must reach the second device, even across a restart.",
    });
    const [rule] = await call(8, "find", { kind: "memory", query: "restart" });
    assert.equal(rule.id, decision.id);
    show(8, "find restart", rule.body, { phase: "Dissent", kind: "memory" });
    const dissent = await post(
      8,
      "Reboot offline. Then reconnect. Does the other device see the turn?",
      [rule.id],
    );
    show(8, "post RFC-012", dissent.body, { kind: "board" });
    const cursor = (await seats[5].api.events(project, sid(6), null, 0)).cursor;
    const question = await call(8, "ask", {
      sessionId: sid(8),
      to: sid(6),
      body: "Did the passing test restart the client?",
    });
    const mail = await seats[5].api.events(project, sid(6), cursor, 0);
    assert.equal(mail.items[0].id, question.id);
    const [incoming] = await call(6, "inbox", { sessionId: sid(6) });
    show(6, "inbox · from 08", incoming.body, { kind: "mail" });
    await assert.rejects(call(4, "read", { id: question.id }), /unavailable/);
    const reply = await call(6, "reply", {
      id: incoming.id,
      sessionId: sid(6),
      body: "No. We tested a reconnect without killing the process.",
    });
    const [answer] = await call(8, "inbox", { sessionId: sid(8) });
    assert.equal(answer.id, reply.id);
    show(8, "inbox · from 06", answer.body, { kind: "mail" });
    await call(8, "inbox", { sessionId: sid(8), ack: reply.id });
    show(4, "read DM · 08 → 06", "Private to the two participants.", {
      kind: "scope",
    });
    show(1, "read RFC-012", (await call(1, "read", { id: dissent.id })).body, {
      phase: "Reproduction",
      kind: "board",
    });
    if (durable) {
      const patch = await post(
        7,
        "Amendment: persist the pending ID in the same transaction as the turn.",
      );
      show(7, "amend RFC-012", patch.body, { kind: "board" });
    }
    const result = await experiment(durable);
    const trace = [
      "offline / write turn",
      "restart / local rows: " + result.local,
      "pending after reboot: " + result.scheduled,
      "remote copies: " + result.remote,
    ];
    await call(6, "recordBatch", {
      records: trace.map((body, i) => ({
        harness: "test",
        sessionId: sid(6),
        sourceId: "line-" + i,
        body,
        role: "tool_result",
      })),
    });
    const [hit] = await call(6, "find", {
      kind: "transcript",
      query: "reboot",
      mode: "grep",
    });
    const window = await call(6, "window", { id: hit.id, radius: 3 });
    assert.deepEqual(
      window.map((d) => d.body),
      trace,
    );
    show(6, "window · test trace", window.map((d) => d.body).join(" → "), {
      kind: "trace",
    });
    const evidence = await post(
      6,
      "Restart test: " +
        result.local +
        " local / " +
        result.scheduled +
        " pending / " +
        result.remote +
        " remote. Expected exactly one remote copy.",
    );
    show(6, "post test result", evidence.body, { kind: "board", result });
    const order = [6, 4, 7, 11, 2, 9, 3, 10, 5, 12, 8, 1];
    for (const n of order) {
      const [contract, proof] = await Promise.all([
        call(n, "read", { id: decision.id }),
        call(n, "read", { id: evidence.id }),
      ]);
      const passes =
        proof.body.includes("1 remote.") &&
        result.local === 1 &&
        result.scheduled === 1;
      const vote = passes ? "ship" : "hold";
      const body = passes ? approvals[n - 1] : objections[n - 1];
      const ballot = await post(n, vote.toUpperCase() + " / " + body, [
        contract.id,
        proof.id,
      ]);
      show(n, "read evidence · vote", ballot.body, {
        kind: "vote",
        vote,
        phase: "Roll call",
      });
    }
    const ballots = (
      await call(1, "find", { parentId: thread.id, limit: 50 })
    ).filter(
      (d) =>
        d.evidence.includes(decision.id) && d.evidence.includes(evidence.id),
    );
    assert.equal(new Set(ballots.map((d) => d.author)).size, 12);
    const ship = ballots.filter((d) => d.body.startsWith("SHIP /")).length;
    const verdict =
      ship === 12 ? "Ship the amendment" : "Keep the offline queue";
    const memo = await call(1, "remember", {
      title: "RFC 012 verdict",
      body: verdict,
      sessionId: sid(1),
      visibility: "shared",
      evidence: [evidence.id, decision.id],
    });
    await call(1, "claim", {
      sessionId: sid(1),
      id: thread.id,
      revision: claim.revision,
      action: "finish",
    });
    assert.equal((await call(2, "read", { id: memo.id })).body, verdict);
    show(1, "remember · RFC-012", memo.body, {
      kind: "memory",
      phase: "Verdict",
      verdict,
    });
    return {
      durable,
      roles,
      frames,
      opening: roles.length,
      result,
      ship,
      verdict,
      calls: calls.length,
      tools: [...new Set(calls)],
    };
  } finally {
    db.close();
  }
}
