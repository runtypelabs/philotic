import { test } from "node:test";
import assert from "node:assert/strict";
import { deliberate } from "./jury.mjs";

for (const durable of [false, true]) {
  test(
    durable
      ? "a durable receipt survives restart and replay"
      : "the volatile alternative loses the pending delivery",
    async () => {
      const run = await deliberate(durable);
      const opening = run.frames.slice(0, run.opening);
      assert.equal(run.opening, 12);
      assert.equal(new Set(opening.map((f) => f.seat)).size, 12);
      assert.deepEqual(
        opening.filter((f) => f.vote === "hold").map((f) => f.seat),
        [8],
      );
      assert.deepEqual(
        run.frames.filter((f) => f.kind === "mail").map((f) => f.seat),
        [6, 8],
      );
      assert.equal(run.frames.find((f) => f.kind === "scope").seat, 4);
      assert.deepEqual(run.result, {
        local: 1,
        scheduled: Number(durable),
        remote: Number(durable),
      });
      assert.match(
        run.frames.find((f) => f.kind === "trace").text,
        new RegExp("remote copies: " + Number(durable)),
      );
      const votes = run.frames.filter((f) => f.kind === "vote");
      assert.equal(votes.length, 12);
      assert.equal(new Set(votes.map((f) => f.seat)).size, 12);
      assert.equal(run.ship, durable ? 12 : 0);
      assert.equal(votes.filter((f) => f.vote === "ship").length, run.ship);
      assert.equal(
        run.frames.at(-1).verdict,
        durable ? "Ship the amendment" : "Keep the offline queue",
      );
      assert.equal(run.frames.at(-1).kind, "memory");
    },
  );
}
