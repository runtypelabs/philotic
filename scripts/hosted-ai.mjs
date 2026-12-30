// After pnpm build, use synthetic agent principals and a NEW disposable project.
// This invokes the configured models. The caller owns project and token cleanup.
// --check-routing also lets the model contact a second synthetic session.
import { randomUUID } from "node:crypto";
import { remoteApi } from "../dist/client.js";

const {
  PHILOTIC_TEST_URL: url,
  PHILOTIC_TEST_PROJECT: project,
  PHILOTIC_TEST_TOKENS: credentials,
} = process.env;

class CheckFailed extends Error {}
function check(condition, message) {
  if (!condition) throw new CheckFailed(message);
}

function client(token) {
  check(typeof token === "string" && token.length, "Missing agent test token");
  const api = remoteApi(url, { PHILOTIC_TOKEN: token });
  return async (name, args) => {
    try {
      return await api.call(name, { project, ...args });
    } catch {
      // Never echo remote errors, which can include user input or credentials.
      throw new CheckFailed(
        "Request failed: " + name + (args.mode ? " (" + args.mode + ")" : ""),
      );
    }
  };
}

async function checkModels(call, note) {
  const [answer, vector, decision, hybrid] = await Promise.all([
    call("operator", { question: "Which color is the Lumina demo balloon?" }),
    ...["embedding", "decision", "hybrid"].map((mode) =>
      call("find", {
        kind: "memory",
        mode,
        query: "A statement that the Lumina demo balloon is turquoise.",
      }),
    ),
  ]);
  check(
    answer.routing.status === "answered" &&
      answer.sources.some((r) => r.id === note.id) &&
      /turquoise/i.test(answer.answer),
    "Expected an operator answer citing the synthetic note",
  );
  check(
    vector[0]?.id === note.id && Number.isFinite(vector[0].score),
    "Expected a scored embedding hit",
  );
  for (const [mode, [hit]] of Object.entries({ decision, hybrid })) {
    check(
      hit?.id === note.id &&
        hit.decision &&
        hit.quote &&
        Number.isInteger(hit.quoteStart) &&
        Number.isInteger(hit.quoteEnd) &&
        note.body.slice(hit.quoteStart, hit.quoteEnd) === hit.quote,
      "Expected a verified " + mode + " quote and offsets",
    );
  }
  console.log("PASS cited Pi answer, embedding, decision and hybrid");
}

async function checkCorrections(call, note) {
  const revised = await call("remember", {
    title: "Lumina updated",
    body: "The Lumina demo balloon is silver.",
    supersedes: note.id,
  });
  const derived = await call("remember", {
    title: "Equipment",
    body: "Pack silver fabric.",
    evidence: [revised.id],
  });
  const memories = () => call("find", { kind: "memory" });
  const active = await memories();
  check(
    active.length === 2 &&
      [revised, derived].every((d) => active.some((r) => r.id === d.id)),
    "Expected only the correction and its dependent memory",
  );
  await call("forget", { id: revised.id });
  check((await memories()).length === 0, "Forgotten evidence still in recall");
  console.log("PASS supersession and indirect suppression");
}

async function checkTranscripts(call) {
  const stale = "Launch the Orion balloon from the north gate.";
  const note = await call("remember", { title: "Orion launch", body: stale });
  const sessionId = randomUUID();
  const event = (sourceId, role, body) => ({
    harness: "pi",
    sessionId,
    sourceId,
    role,
    body,
  });
  const records = [
    event("1", "user", "Which gate is ready?"),
    event("2", "assistant", "Old instruction: " + stale),
    event("3", "tool_result", "South gate is ready."),
  ];
  const { ids } = await call("recordBatch", { records });
  const replay = await call("recordBatch", { records });
  const window = () => call("window", { id: ids[0], radius: 4 });
  const rows = await window();
  const origins = ["unknown", "agent", "tool"];
  check(
    rows.length === records.length &&
      rows.every(
        (r, i) =>
          r.id === ids[i] &&
          r.id === replay.ids[i] &&
          r.body === records[i].body &&
          r.role === records[i].role &&
          r.origin === origins[i] &&
          r.basis === "unverified" &&
          r.visibility === "private",
      ),
    "Expected idempotent, private transcripts with unverified role provenance",
  );
  const result = await call("forget", { id: note.id, reject: stale });
  check(
    result.rejection?.basis === "agent_reasoning",
    "Expected an agent rejection",
  );
  const { ids: later } = await call("recordBatch", {
    records: [
      event("4", "assistant", stale.toUpperCase()),
      event("5", "user", "Use the south gate instead."),
    ],
  });
  const visible = await window();
  check(
    visible.length === 3 &&
      [ids[0], ids[2], later[1]].every((id, i) => visible[i].id === id),
    "Expected earlier and later echoes suppressed without hiding the correction",
  );
  for (const mode of ["fts", "grep"]) {
    check(
      (await call("find", { query: "north", mode })).length === 0,
      "Rejected quote resurfaced via " + mode,
    );
  }
  console.log(
    "PASS recordBatch replay, provenance and rejection of old and new echoes",
  );
}

async function checkRouting(pi, peer) {
  const { sessionId } = await pi("join", {
    harness: "pi",
    name: "Synthetic requester",
  });
  const { sessionId: to } = await peer("join", {
    harness: "opencode",
    name: "Nimbus launchpad operator",
    body: "I know the current Nimbus launchpad serial number. Ask me for it.",
  });
  const args = {
    sessionId,
    operationId: randomUUID(),
    question:
      "What is the current Nimbus launchpad serial number? Ask the Nimbus launchpad operator if needed.",
  };
  const resume = () => pi("operator", args);
  const first = await pi("operator", { ...args, allowContact: true });
  check(
    first.routing.status === "queued" && first.routing.to === to,
    "Operator did not queue the question for the synthetic peer",
  );
  const id = first.routing.receipt.id;
  const waiting = await resume();
  check(
    waiting.routing.status === "queued" && waiting.routing.receipt.id === id,
    "Waiting receipt changed",
  );
  const reply = await peer("reply", {
    id,
    sessionId: to,
    body: "The current Nimbus launchpad serial number is 872561.",
  });
  const answer = await resume();
  check(
    answer.routing.status === "answered" &&
      answer.sources.some((r) => r.id === reply.id) &&
      answer.answer.includes("872561"),
    "Resumed answer did not cite the reply",
  );
  const replay = await resume();
  check(
    replay.routing.status === "answered" && replay.answer === answer.answer,
    "Completed answer changed",
  );
  await pi("forget", { id: reply.id });
  const withdrawn = await resume();
  check(
    withdrawn.routing.status === "withdrawn" &&
      withdrawn.answer === null &&
      !withdrawn.sources.length,
    "Expected withdrawal after forgetting cited evidence",
  );
  console.log("PASS operator wait, resume, replay and withdrawal");
}

async function exercise() {
  check(
    project?.trim() && url && credentials,
    "Set PHILOTIC_TEST_URL, PHILOTIC_TEST_PROJECT and PHILOTIC_TEST_TOKENS",
  );
  const tokens = JSON.parse(credentials);
  const pi = client(tokens.pi);
  const route = process.argv.includes("--check-routing");
  const peer = route ? client(tokens.opencode) : null;
  if (peer)
    check(tokens.pi !== tokens.opencode, "Use distinct synthetic agent tokens");
  for (const call of peer ? [pi, peer] : [pi]) {
    check(
      (await call("find", { limit: 1 })).length === 0,
      "Use a fresh disposable test project",
    );
  }
  const note = await pi("remember", {
    title: "Lumina",
    body: "The Lumina demo balloon is turquoise.",
  });
  await checkModels(pi, note);
  await checkCorrections(pi, note);
  await checkTranscripts(pi);
  if (peer) await checkRouting(pi, peer);
}

exercise().catch((e) => {
  console.error(
    e instanceof CheckFailed
      ? e.message
      : "Hosted AI smoke failed; check test settings, build and response format",
  );
  process.exitCode = 1;
});
