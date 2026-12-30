const $ = (id) => document.getElementById(id);
const runs = JSON.parse($("runs").textContent);
const pad = (n) => String(n).padStart(2, "0");
const modal = document.querySelector("dialog");
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
let run,
  index,
  end,
  timer,
  playing,
  speed = 1;

const cards = runs[0].roles.map(([name, harness], i) => {
  const card = document.createElement("button");
  card.className = "card";
  card.innerHTML =
    '<span class="bar"><small></small><strong></strong><span class="harness"></span><b></b></span><span class="line"></span><span class="output"></span>';
  const [seat, title, host, vote, command, output] = card.querySelectorAll(
    "small,strong,.harness,b,.line,.output",
  );
  seat.textContent = pad(i + 1);
  title.textContent = name;
  host.textContent = harness;
  card.onclick = () => inspect(i + 1);
  $("wall").append(card);
  const tick = document.createElement("i");
  $("meter").append(tick);
  return { card, vote, command, output, tick };
});

function history() {
  return run.frames.slice(0, run.opening + index);
}
function render(animate = false) {
  const events = history();
  const current = events.at(-1);
  const active = index ? current.seat : 8;
  const votes = events.filter((e) => e.vote);
  let yes = 0;
  cards.forEach(({ card, command, output, vote, tick }, i) => {
    const seat = i + 1;
    const latest = events.findLast((e) => e.seat === seat);
    const choice = votes.findLast((e) => e.seat === seat).vote;
    yes += Number(choice === "ship");
    card.classList.toggle("active", seat === active);
    tick.className = vote.className = choice;
    vote.textContent = choice;
    command.textContent = latest.command;
    output.textContent = latest.text.replace(/^(HOLD|SHIP) \/ /, "");
    if (animate && !reduced && seat === active) {
      command.animate(
        [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0)" }],
        { duration: 320 / speed, easing: "steps(22,end)" },
      );
      output.animate([{ opacity: 0 }, { opacity: 1 }], {
        delay: 270 / speed,
        fill: "backwards",
        duration: 145 / speed,
      });
    }
  });
  $("yes").textContent = pad(yes);
  $("no").textContent = pad(cards.length - yes);
  $("phase").textContent =
    events.findLast((e) => e.phase)?.phase ?? "First vote";
  $("event").textContent =
    index === 0
      ? "08 / Reliability is the only holdout. What survives a restart?"
      : current.verdict
        ? current.verdict + " · Saved to shared memory."
        : pad(active) +
          " / " +
          {
            mail: "Direct message",
            trace: "Test lab",
            scope: "Access denied",
            memory: "Memory",
            board: "Board",
            vote: "Ballot",
          }[current.kind] +
          " — " +
          current.text;
  $("nextRun").hidden = index !== end || run.durable;
  $("progress").value = index;
  $("count").textContent = pad(index) + " / " + end;
  $("back").disabled = index === 0;
  $("step").disabled = index === end;
  $("play").textContent = playing
    ? "Ⅱ Pause"
    : index === end
      ? "↺ Replay"
      : "▶ Play";
}
function seek(n, autoplay = false, animate = false) {
  clearTimeout(timer);
  index = Math.min(Math.max(0, n), end);
  playing = autoplay && index < end;
  render(animate);
  if (playing) {
    const delay =
      index === 0 ? 3200 : history().at(-1).kind === "vote" ? 1050 : 2600;
    timer = setTimeout(() => seek(index + 1, true, true), delay / speed);
  }
}
function start(second, auto = !reduced) {
  run = runs[Number(second)];
  end = run.frames.length - run.opening;
  $("question").textContent = second
    ? "RFC 012-B   /   Write a durable receipt before sending?"
    : "RFC 012   /   Can we drop the offline queue?";
  $("original").setAttribute("aria-pressed", String(!second));
  $("amended").setAttribute("aria-pressed", String(second));
  $("progress").max = end;
  seek(0, auto);
}
function display(title, lines) {
  seek(index);
  $("title").textContent = title;
  const article = document.querySelector("article");
  article.replaceChildren();
  for (const [cmd, body] of lines) {
    const row = document.createElement("p");
    const prompt = document.createElement("b");
    prompt.textContent = "❯ " + cmd;
    row.append(prompt, document.createTextNode(body));
    article.append(row);
  }
  modal.showModal();
  article.scrollTop = 0;
}
function inspect(seat) {
  const [name, harness] = run.roles[seat - 1];
  display(
    pad(seat) + " / " + name + " · " + harness,
    history()
      .filter((e) => e.seat === seat)
      .map((e) => [e.command, e.text]),
  );
}
function trace() {
  display("Event trace · " + (run.durable ? "Amendment" : "Proposal"), [
    [
      "jury / replay",
      "Scripted terminals, not live models. This observer sees all simulated seats, including private messages. The seats themselves have separate permissions.",
    ],
    [
      "test / setup",
      run.durable
        ? "Restart SQLite with pending delivery on disk. Replay the batch twice, expecting one copy."
        : "Keep the turn in SQLite but track its delivery in RAM. Clear RAM, reopen the database, then reconnect.",
    ],
    ...history()
      .slice(run.opening)
      .map((e) => [pad(e.seat) + " / " + e.command, e.text]),
    ...(index === end
      ? [["philotic / " + run.calls + " API calls", run.tools.join(" · ")]]
      : []),
  ]);
}
function help() {
  display("Jury console", [
    [
      "play · pause · reset",
      "Space toggles playback. Use the slider to scrub.",
    ],
    ["step · back", "Move one event with → or ←."],
    ["focus 08", "Inspect juror 01–12, or click their terminal."],
    ["trace", "Inspect events up to the current step."],
    ["amend · original", "Compare two runs of the restart test."],
    [
      "about",
      "This simulator runs only these commands. No shell, live agents or network access.",
    ],
  ]);
}
$("step").onclick = () => seek(index + 1, false, true);
$("back").onclick = () => seek(index - 1);
$("play").onclick = () => seek(index === end ? 0 : index, !playing);
$("reset").onclick = () => seek(0);
$("speed").onclick = () => {
  speed = speed === 1 ? 2 : speed === 2 ? 4 : 1;
  $("speed").textContent = speed + "×";
  seek(index, playing);
};
$("progress").oninput = (e) => seek(Number(e.target.value));
$("original").onclick = () => start(false);
$("amended").onclick = $("nextRun").onclick = () => start(true);
$("log").onclick = trace;
$("close").onclick = () => modal.close();
$("shell").onsubmit = (e) => {
  e.preventDefault();
  const cmd = $("command").value.trim().toLowerCase();
  $("command").value = "";
  const match = /^focus (0?[1-9]|1[0-2])$/.exec(cmd);
  if (match) return inspect(Number(match[1]));
  switch (cmd) {
    case "play":
      return seek(index === end ? 0 : index, true);
    case "pause":
      return seek(index);
    case "step":
      return $("step").click();
    case "back":
      return $("back").click();
    case "trace":
      return trace();
    case "reset":
      return seek(0);
    case "amend":
      return start(true);
    case "original":
      return start(false);
    default:
      return help();
  }
};
document.addEventListener("keydown", (e) => {
  if (
    modal.open ||
    e.target.matches("input") ||
    e.altKey ||
    e.metaKey ||
    e.ctrlKey
  )
    return;
  if (e.key === "ArrowRight") $("step").click();
  else if (e.key === "ArrowLeft") $("back").click();
  else if (e.key === " " && !e.target.matches("button")) $("play").click();
  else if (e.key === "/") $("command").focus();
  else return;
  e.preventDefault();
});
start(false);
