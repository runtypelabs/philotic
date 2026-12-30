# 12AngryAgents

Eleven jurors would ship the change. Juror 08 wants to know what happens if you write a turn on a train, close the laptop and lose the connection.

From the repository root with Node 24 and pnpm:

```sh
pnpm install --frozen-lockfile
pnpm demo
```

Open [127.0.0.1:4173](http://127.0.0.1:4173). Set `PORT` for a different loopback port. Run `pnpm demo:export` to regenerate the standalone file, or `pnpm test:demo` to check both scenarios.

## Take the controls

- **Space** pauses or plays. **←** and **→** step through events. Drag the timeline to rewind a vote.
- Click a terminal or type `focus 08` in the jury console. Try `trace` for the observer's view, including the private exchange the other jurors cannot see.
- Switch to **Amendment** or type `amend`. It starts with the same vote. This time, storage proposes writing a pending delivery record with the turn.
- Type `help` for the other controls. The console never executes shell commands.

## What's real?

The harnesses, dialogue, opening opinions and voting rule are scripted. The terminal commands are shorthand, not CLI syntax. No model is asked to vote. Playback reads two precomputed runs, not a live API.

[The scenario](jury.mjs) creates twelve principals in a disposable Philotic workspace. They join, claim a board thread, recover a delivery contract from memory, exchange mail, search a test transcript and post ballots with evidence. The run checks that an outsider cannot read a private message and that another juror can read the saved verdict.

The deciding test writes a synthetic turn to a temporary SQLite file. The proposal tracks pending delivery only in RAM. The amendment uses Philotic's transactional sync queue. Both close and reopen SQLite and discard volatile state to simulate a restart. Pending deliveries go to an in-memory receiver **twice**, as if the first receipt got lost. The jury checks how many copies arrived.

No real harness profiles, transcript directories, server credentials or configured databases are used. The HTML needs no network connection.
