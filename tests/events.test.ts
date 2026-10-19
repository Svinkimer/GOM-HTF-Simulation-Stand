import assert from "node:assert/strict";
import test from "node:test";
import { createScenario } from "../src/scenario.js";
import { runSimulation } from "../src/simulation.js";
import { makeEvent } from "../src/world.js";

test("actions and their effects receive distinct, reproducible event IDs", () => {
  const options = { ai: "goap", iterations: 8, agents: 6, locations: 4, seed: "baseline" } as const;
  const { world, actionResults } = runSimulation(options);
  assert.ok(actionResults.some(({ events }) => events.length >= 3));
  const ids = world.events.map((event) => event.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, world.events.map(({ tick }, i) => `event-${tick}-${i + 1}`));
  assert.deepEqual(runSimulation(options).world.events.map((event) => event.id), ids);
});

test("branches inherit the event counter and identify new events independently", () => {
  const { world } = createScenario({ iterations: 1, agentCount: 3, locationCount: 4, seed: "branch" });
  world.events.push(makeEvent(world, "request", "Request received"));
  const help = structuredClone(world);
  const refusal = structuredClone(world);
  help.branchId = "help";
  refusal.branchId = "refusal";

  const accepted = makeEvent(help, "accepted", "Player accepted");
  const declined = makeEvent(refusal, "declined", "Player declined");
  assert.equal(accepted.id, "event-0-2");
  assert.equal(declined.id, accepted.id);
  assert.equal(accepted.branchId, "help");
  assert.equal(declined.branchId, "refusal");
  assert.equal(help.events[0]?.branchId, "main");
  assert.equal(world.counters.eventsCreated, 1);
});
