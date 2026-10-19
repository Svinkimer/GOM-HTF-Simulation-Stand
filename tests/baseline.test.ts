import assert from "node:assert/strict";
import test from "node:test";
import { runSimulation } from "../src/simulation.js";

for (const ai of ["goap", "htn", "ghtn", "ma-htn"] as const) {
  test(`baseline: ${ai} repeats world events and action results with a fixed seed`, () => {
    const options = { ai, iterations: 8, agents: 6, locations: 4, seed: "baseline" };
    const first = runSimulation(options);
    const second = runSimulation(options);

    assert.ok(first.world.events.length > 0);
    assert.ok(first.actionResults.length > 0);
    assert.deepEqual(second.world.events, first.world.events);
    assert.deepEqual(second.actionResults, first.actionResults);
  });
}
